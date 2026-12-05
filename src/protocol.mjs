import { connect } from 'node:net'

// 台架协议客户端：
// - legacy：固定 20 字节小端帧（见《协议.md》），带校验和与流水号匹配；
// - modern：每行一项 UTF-8 JSON（id/operation/...），按 id 匹配回包。
// 只使用 Node 内置库，连接的是 bench/device.mjs 启动的本地回环台架。

export const FRAME_SIZE = 20
const MAGIC = 0x54
const OP_CODES = { read: 1, write: 2, observe: 3, restart: 4 }
const RESP_ACCEPT = 0x81
const RESP_REJECT = 0xff

function frameChecksum(frame) {
  let total = 0
  for (let i = 0; i < FRAME_SIZE - 2; i += 1) total = (total + frame[i]) & 0xffff
  return total
}

export function encodeLegacyRequest({ id, operation, tick = 0, values = [0, 0, 0, 0] }) {
  if (!OP_CODES[operation]) throw new Error(`未知 legacy 操作 ${operation}`)
  const frame = Buffer.alloc(FRAME_SIZE)
  frame[0] = MAGIC
  frame[1] = OP_CODES[operation]
  frame.writeUInt16LE(id & 0xffff, 2)
  frame.writeUInt16LE(tick & 0xffff, 4)
  // 偏移 6 重启号、偏移 16 设备序号：请求中留零（协议约定）。
  for (let i = 0; i < 4; i += 1) frame.writeInt16LE(values[i] | 0, 8 + i * 2)
  frame.writeUInt16LE(frameChecksum(frame), 18)
  return frame
}

export function decodeLegacyReply(frame) {
  if (frame.length < FRAME_SIZE || frame[0] !== MAGIC) return null
  if (frame.readUInt16LE(18) !== frameChecksum(frame)) return { badChecksum: true }
  const code = frame[1]
  return {
    ok: code === RESP_ACCEPT,
    rejected: code === RESP_REJECT,
    id: frame.readUInt16LE(2),
    tick: frame.readUInt16LE(4),
    boot: frame.readUInt16LE(6),
    sequence: frame.readUInt16LE(16),
    values: Array.from({ length: 4 }, (_, i) => frame.readInt16LE(8 + i * 2)),
    rawCode: code,
  }
}

class BaseLink {
  constructor({ host = '127.0.0.1', port, timeoutMs = 4000 }) {
    this.host = host
    this.port = port
    this.timeoutMs = timeoutMs
    this.socket = null
    this.nextId = 1
    this.waiters = new Map()
    this.closed = false
  }

  allocId() {
    const id = this.nextId
    this.nextId = (this.nextId + 1) & 0xffff || 1
    return id
  }

  _waitFor(id, match) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id)
        reject(new Error(`台架 ${this.port} 对请求 ${id} 超时`))
      }, this.timeoutMs)
      timer.unref?.()
      this.waiters.set(id, { resolve, reject, timer, match })
    })
  }

  _deliver(reply) {
    const waiter = this.waiters.get(reply.id)
    if (!waiter) return
    clearTimeout(waiter.timer)
    this.waiters.delete(reply.id)
    waiter.resolve(reply)
  }

  async connect() {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port })
      this.socket = socket
      const onError = err => {
        if (!this.connected) reject(err)
        this._failAll(err)
      }
      socket.once('connect', () => {
        this.connected = true
        socket.on('error', () => socket.destroy())
        this._attach(socket)
        resolve(this)
      })
      socket.once('error', onError)
    })
  }

  _failAll(err) {
    for (const [id, waiter] of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
      this.waiters.delete(id)
    }
  }

  close() {
    this.closed = true
    this._failAll(new Error('连接已关闭'))
    this.socket?.destroy()
    this.socket = null
  }
}

export class LegacyLink extends BaseLink {
  constructor(options) {
    super(options)
    this.pending = Buffer.alloc(0)
  }

  _attach(socket) {
    socket.on('data', chunk => {
      this.pending = Buffer.concat([this.pending, chunk])
      while (this.pending.length >= FRAME_SIZE) {
        const frame = this.pending.subarray(0, FRAME_SIZE)
        this.pending = this.pending.subarray(FRAME_SIZE)
        const reply = decodeLegacyReply(frame)
        if (!reply) continue
        if (reply.badChecksum) {
          this._failAll(new Error('legacy 回包校验和错误'))
          continue
        }
        this._deliver(reply)
      }
    })
  }

  async request(operation, { tick = 0, values = [0, 0, 0, 0], id = this.allocId() } = {}) {
    const frame = encodeLegacyRequest({ id, operation, tick, values })
    const replyPromise = this._waitFor(id)
    this.socket.write(frame)
    const reply = await replyPromise
    if (!reply.ok) {
      const error = new Error(`legacy 设备拒绝 ${operation}（回码 0x${reply.rawCode.toString(16)}）`)
      error.reply = reply
      throw error
    }
    return reply
  }

  read() {
    return this.request('read')
  }

  write({ tick, values }) {
    return this.request('write', { tick, values })
  }

  observe({ tick, values }) {
    return this.request('observe', { tick, values })
  }

  restart() {
    return this.request('restart', { tick: 0, values: [0, 0, 0, 0] })
  }
}

export class ModernLink extends BaseLink {
  constructor(options) {
    super(options)
    this.buffer = ''
  }

  _attach(socket) {
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      this.buffer += chunk
      let newline = this.buffer.indexOf('\n')
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        newline = this.buffer.indexOf('\n')
        if (!line) continue
        let reply
        try {
          reply = JSON.parse(line)
        } catch {
          continue
        }
        this._deliver(reply)
      }
    })
  }

  async request(operation, payload = {}) {
    const id = payload.id ?? this.allocId()
    const body = JSON.stringify({ id, operation, ...payload }) + '\n'
    const replyPromise = this._waitFor(id)
    this.socket.write(body)
    const reply = await replyPromise
    if (reply.ok === false) {
      const error = new Error(`modern 设备拒绝 ${operation}: ${JSON.stringify(reply)}`)
      error.reply = reply
      throw error
    }
    return reply
  }

  read() {
    return this.request('read')
  }

  write({ tick, values }) {
    return this.request('write', { tick, values })
  }

  observe({ tick, values }) {
    return this.request('observe', { tick, values })
  }

  restart() {
    return this.request('restart')
  }
}

export async function connectDevice(device, port, options = {}) {
  const Link = device.wire === 'legacy' ? LegacyLink : ModernLink
  const link = new Link({ port, host: options.host ?? '127.0.0.1', timeoutMs: options.timeoutMs })
  await link.connect()
  link.deviceId = device.id
  link.wire = device.wire
  return link
}
