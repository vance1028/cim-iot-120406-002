import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { Topology, DATA_DIR, loadJson } from './topology.mjs'
import { DiagnosticService, ServiceError } from './service.mjs'

// 本地诊断 HTTP 服务（仅 Node 内置库）。
// 角色通过本地请求头声明（合成联调环境，无外部鉴权）：
//   x-role: admin | technician | resident
//   x-technician: tech-wei   （读取 u11 原始片段必须与同意中的指定技师一致）
//   x-resident: u11           （住户只能操作自己的同意）
// 管理员接口不返回任何户内记录；原始片段仅指定技师按工单读取。

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) {
      const err = new Error('请求体过大')
      err.status = 413
      throw err
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const err = new Error('请求体不是合法 JSON')
    err.status = 400
    throw err
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

function actorOf(req) {
  return {
    role: req.headers['x-role'] ?? null,
    technician: req.headers['x-technician'] ?? null,
    resident: req.headers['x-resident'] ?? null,
  }
}

export function createHttpService(service) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const actor = actorOf(req)
    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, service: 'duct-diagnostic', shiftId: service.shiftId, trials: service.trials.size, orders: service.orders.size })
      }

      if (req.method === 'GET' && path === '/v1/topology') {
        return sendJson(res, 200, {
          devices: service.site.devices.map(d => ({ id: d.id, wire: d.wire, channel: d.channel, writable: d.writable, clockErrorSeconds: d.clockErrorSeconds })),
          branches: service.topology.branches,
          propagationSeconds: service.topology.propagation,
          participantWindows: service.topology.participantWindows,
          constants: service.topology.constants,
          valveDirectionByBranch: service.topology.valveByBranch,
          publicProbe: service.topology.publicProbe,
        })
      }

      // 公共管道压力允许长期观测：只返回公共测点，不含任何户内记录。
      if (req.method === 'GET' && path === '/v1/public/pressure') {
        const rows = service.store.byDevice(service.topology.publicProbe).map(r => ({
          key: r.key, label: r.label, at: r.time.point, referenceAt: r.referenceAt, receivedAt: r.receivedAt,
          tick: r.tick, boot: r.boot, sequence: r.sequence, values: r.values, relayDeliveries: r.relayDeliveries.length,
        }))
        return sendJson(res, 200, { publicProbe: service.topology.publicProbe, rows })
      }

      if (req.method === 'GET' && path === '/v1/audit') {
        if (actor.role !== 'admin' && actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '审计日志仅管理员/技师可查', 403)
        return sendJson(res, 200, { entries: service.audit.entries })
      }

      // ---------- 住户同意 ----------
      if (req.method === 'POST' && path === '/v1/consents') {
        const body = await readJsonBody(req)
        if (actor.role === 'resident' && actor.resident && body.participant && actor.resident !== body.participant) {
          throw new ServiceError('FORBIDDEN', '住户只能提交本户同意', 403)
        }
        const grant = service.submitConsent(body, body.actor ?? actor.resident ?? body.participant)
        return sendJson(res, 201, { grant })
      }

      if (req.method === 'POST' && path === '/v1/consents/revoke') {
        const body = await readJsonBody(req)
        if (actor.role === 'resident' && actor.resident && body.participant && actor.resident !== body.participant) {
          throw new ServiceError('FORBIDDEN', '住户只能撤回本户同意', 403)
        }
        const affected = service.revokeConsent(body, body.actor ?? actor.resident ?? body.participant ?? 'resident')
        return sendJson(res, 200, { revoked: affected })
      }

      if (req.method === 'GET' && path === '/v1/consents') {
        const participant = url.searchParams.get('participant')
        let grants = service.ledger.allGrants()
        if (participant) grants = grants.filter(g => g.participant === participant)
        if (actor.role === 'resident' && actor.resident) grants = grants.filter(g => g.participant === actor.resident)
        return sendJson(res, 200, { grants: grants.map(g => ({ ...g })) })
      }

      // ---------- 证据接入与断线恢复 ----------
      if (req.method === 'POST' && path === '/v1/ingest') {
        const body = await readJsonBody(req)
        const rows = Array.isArray(body.rows) ? body.rows : [body]
        const results = rows.map(row => service.ingestObservation(row, { source: body.source ?? 'gateway', actor: body.actor ?? 'gateway' }))
        return sendJson(res, 200, { ingested: results.map(r => ({ key: r.row.key, duplicated: r.duplicated, device: r.row.device, sequence: r.row.sequence })) })
      }

      if (req.method === 'POST' && path === '/v1/recover') {
        const body = await readJsonBody(req)
        if (!body.device || !Array.isArray(body.rows)) throw new ServiceError('BAD_REQUEST', '需要 {device, rows[]}')
        const results = service.recoverFragments(body.device, body.rows, { at: body.at, actor: body.actor ?? body.device })
        return sendJson(res, 200, { recovered: results.map(r => ({ key: r.row.key, duplicated: r.duplicated })) })
      }

      // ---------- 台架连接 ----------
      if (req.method === 'POST' && path === '/v1/links/attach') {
        if (actor.role !== 'admin') throw new ServiceError('FORBIDDEN', '仅管理员可附加台架连接', 403)
        const body = await readJsonBody(req)
        const attached = await service.attachPorts(body.ports ?? {})
        return sendJson(res, 200, { attached, connected: [...service.links.keys()] })
      }

      // ---------- 工单与试调（管理员） ----------
      if (req.method === 'POST' && path === '/v1/orders') {
        if (actor.role !== 'admin') throw new ServiceError('FORBIDDEN', '发起/办理工单需要 admin 角色', 403)
        const body = await readJsonBody(req)
        const order = service.createOrder(body)
        return sendJson(res, 201, { order })
      }

      if (req.method === 'GET' && path === '/v1/orders') {
        return sendJson(res, 200, { orders: [...service.orders.values()] })
      }

      // 管理员办理维修复测：按核查给出的下一批目标建单，返回段级建议（不含户内明细）。
      if (req.method === 'POST' && path === '/v1/orders/retest') {
        if (actor.role !== 'admin') throw new ServiceError('FORBIDDEN', '办理维修复测需要 admin 角色', 403)
        const body = await readJsonBody(req).catch(() => ({}))
        const result = service.createRetestOrder(body)
        return sendJson(res, 201, result)
      }

      // 不打开户内记录即可查看：哪些结论仅靠获准公共证据仍成立、下一批改测哪段。
      if (req.method === 'GET' && path === '/v1/disposition') {
        if (actor.role !== 'admin' && actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '处置视图需要 admin/technician 角色', 403)
        return sendJson(res, 200, { disposition: service.publicDisposition() })
      }

      if (req.method === 'POST' && path === '/v1/trials') {
        if (actor.role !== 'admin') throw new ServiceError('FORBIDDEN', '发起诊断试调需要 admin 角色', 403)
        const body = await readJsonBody(req)
        const trial = await service.issueTrial(body)
        return sendJson(res, 201, { trial: service.execution(trial.id) })
      }

      if (req.method === 'GET' && path === '/v1/trials') {
        return sendJson(res, 200, { trials: [...service.trials.values()].map(t => ({ id: t.id, source: t.source, status: t.status, branches: t.branches, sentAt: t.sentAt, command: t.command, apply: t.apply })) })
      }

      const executionMatch = path.match(/^\/v1\/trials\/([^/]+)\/execution$/)
      if (req.method === 'GET' && executionMatch) {
        if (actor.role !== 'admin' && actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '查询试调执行情况需要 admin/technician', 403)
        return sendJson(res, 200, { execution: service.execution(decodeURIComponent(executionMatch[1])) })
      }

      // ---------- 汇总查询（隐私护栏） ----------
      if (req.method === 'POST' && path === '/v1/aggregate/query') {
        if (actor.role !== 'technician' && actor.role !== 'admin') throw new ServiceError('FORBIDDEN', '汇总查询需要 technician/admin 角色', 403)
        const body = await readJsonBody(req)
        const outcome = service.queryAggregate(body, actor.technician ?? actor.role)
        return sendJson(res, 200, outcome)
      }

      // ---------- 原始片段（指定技师） ----------
      const rawMatch = path.match(/^\/v1\/raw\/([^/]+)$/)
      if (req.method === 'GET' && rawMatch) {
        if (actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '原始片段仅维修技师可读取（需 x-role: technician 与 x-technician 身份）', 403)
        const device = decodeURIComponent(rawMatch[1])
        const trialId = url.searchParams.get('trialId')
        const orderId = url.searchParams.get('orderId')
        const technician = actor.technician ?? url.searchParams.get('technician')
        const result = service.readRaw({ device, trialId, orderId, technician })
        return sendJson(res, 200, result)
      }

      // ---------- 诊断与报告（维修工作台：技师角色；管理员不开户内记录） ----------
      if (req.method === 'GET' && path === '/v1/diagnosis') {
        if (actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '完整诊断含户内证据，仅维修技师可查（x-role: technician）', 403)
        const diagnosis = service.diagnose()
        return sendJson(res, 200, diagnosis)
      }

      if (req.method === 'GET' && path === '/v1/report.md') {
        if (actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '报告含户内证据，仅维修技师可获取（x-role: technician）', 403)
        const markdown = service.reportMarkdown()
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
        return res.end(markdown)
      }

      if (req.method === 'GET' && path === '/v1/batches') {
        if (actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '批次核查含户内披露内容，仅维修技师可查', 403)
        const diagnosis = service.diagnose()
        return sendJson(res, 200, { batches: diagnosis.batchAudits })
      }

      const batchMatch = path.match(/^\/v1\/batches\/([^/]+)\/audit$/)
      if (req.method === 'GET' && batchMatch) {
        if (actor.role !== 'technician') throw new ServiceError('FORBIDDEN', '批次核查仅维修技师可查', 403)
        const diagnosis = service.diagnose()
        const audit = diagnosis.batchAudits.find(a => a.batchId === decodeURIComponent(batchMatch[1]))
        if (!audit) throw new ServiceError('BATCH_NOT_FOUND', `没有批次 ${batchMatch[1]}`, 404)
        return sendJson(res, 200, { audit })
      }

      if (req.method === 'POST' && path === '/v1/batches') {
        if (actor.role !== 'admin' && actor.role !== 'maintenance' && actor.role !== 'technician') {
          throw new ServiceError('FORBIDDEN', '发布批次需要 admin/technician 角色', 403)
        }
        const body = await readJsonBody(req)
        const batch = service.publishBatch(body)
        return sendJson(res, 201, { batch })
      }

      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `没有路由 ${req.method} ${path}` } })
    } catch (err) {
      if (err instanceof ServiceError) {
        return sendJson(res, err.status, { error: { code: err.code, message: err.message, detail: err.detail } })
      }
      const status = err.status ?? 500
      if (status >= 500) console.error('[server]', err)
      return sendJson(res, status, { error: { code: 'INTERNAL', message: err.message } })
    }
  })
  return server
}

export async function startServer({ port = Number(process.env.PORT ?? 7390), host = '127.0.0.1', dataDir = DATA_DIR, benchPorts = null } = {}) {
  const site = await loadJson(join(dataDir, 'site.json'))
  const calibration = await loadJson(join(dataDir, 'calibration.json')).catch(() => ({}))
  const topology = new Topology(site, calibration)
  const shift = await loadJson(join(dataDir, 'shift.json'))
  const service = new DiagnosticService({ topology, shift })
  const server = createHttpService(service)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
  const ports = benchPorts ?? (process.env.BENCH_PORTS ? JSON.parse(process.env.BENCH_PORTS) : null)
  if (ports) {
    try {
      const attached = await service.attachPorts(ports)
      console.log(`[server] 已附加台架连接: ${attached.join(', ')}`)
    } catch (err) {
      console.warn(`[server] 台架连接附加失败（服务仍可使用历史班次）: ${err.message}`)
    }
  }
  return { server, service, port: server.address().port }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  startServer().then(({ port }) => {
    console.log(JSON.stringify({ service: 'duct-diagnostic', url: `http://127.0.0.1:${port}`, endpoints: ['/health', '/v1/diagnosis', '/v1/report.md'] }))
  }).catch(err => {
    console.error(err.message)
    process.exitCode = 1
  })
}
