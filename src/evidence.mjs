import { referenceInterval, tickInterval } from './clock.mjs'

/**
 * 观测证据库：统一收纳班次原始观察、台架实读回包与断线恢复片段。
 * 不做授权判定（由 ConsentLedger + Service 负责），只保证：
 * - 时间戳双轨保留（referenceAt 对照标记 / receivedAt 登记 / 设备 tick）；
 * - (device,boot,sequence) 去重，relay 重放只追加投递记录、继承原片段归属；
 * - 旧缓存不会因为晚到或被重新注入而获得“新配置采样”的身份——
 *   配置周期归属由 diagnose 依据实际试调窗口判定。
 */
export class EvidenceStore {
  constructor(topology, { audit = null } = {}) {
    this.topology = topology
    this.audit = audit
    this.rows = []
    this.byKey = new Map()
  }

  /**
   * 纳入一条观测。返回 { row, duplicated, canonical? }。
   * row 可直接是 shift.json observations 的行，也可是台架回包整理后的对象。
   */
  ingest(input, { source = 'shift' } = {}) {
    const deviceId = input.device ?? input.deviceId
    const device = this.topology.device(deviceId)
    const clockError = device.clockErrorSeconds ?? 0
    const around = input.receivedAt ?? input.referenceAt ?? 0

    const time = input.referenceAt != null
      ? referenceInterval(input.referenceAt, clockError)
      : tickInterval(input.tick ?? device.clockOffset ?? 0, device.clockOffset ?? 0, clockError, around)

    const boot = input.boot ?? 1
    const sequence = input.sequence ?? 0
    const row = {
      key: `${deviceId}/${boot}/${sequence}`,
      label: boot === 1 ? `${deviceId}#${sequence}` : `${deviceId}@boot${boot}#${sequence}`,
      dedupeKey: `${deviceId}/${boot}/${sequence}`,
      id: input.id ?? `${deviceId}/${boot}/${sequence}#${this.rows.length + 1}`,
      device: deviceId,
      wire: device.wire,
      channel: input.channel ?? device.channel,
      sequence,
      boot,
      tick: input.tick ?? null,
      clockOffset: device.clockOffset,
      clockErrorSeconds: clockError,
      referenceAt: input.referenceAt ?? null,
      receivedAt: input.receivedAt ?? null,
      time,
      values: Array.isArray(input.values) ? [...input.values] : [],
      relay: input.relay ?? null,
      source,
      raw: input,
      ingestedAt: input.ingestedAt ?? null,
      relayDeliveries: [],
    }

    // u11 差压原码 -> 校准 Pa（方向校准在换算内）。
    if (deviceId === 'u11' && row.values.length === 4) {
      const converted = this.topology.convertRawPressure(deviceId, row.values[3])
      row.pressureRaw = row.values[3]
      row.pressureCalibratedPa = converted.pa
      row.pressureCalibration = converted
    }

    const key = `${deviceId}/${row.boot}/${row.sequence}`
    const existing = this.byKey.get(key)
    if (existing) {
      const sameValues = JSON.stringify(existing.values) === JSON.stringify(row.values)
      if (input.relay || row.relay || !sameValues) {
        existing.relayDeliveries.push({
          receivedAt: row.receivedAt,
          relay: row.relay ?? 'reconnect',
          source,
          at: row.time.point,
          note: sameValues ? '同一报文经另一路/重连回送，继承原采样归属' : '同序号但数值不同，标记冲突待核',
        })
        if (!sameValues) existing.conflict = true
        return { row: existing, duplicated: true, canonical: existing, relayCopy: row }
      }
      return { row: existing, duplicated: true, canonical: existing }
    }

    this.rows.push(row)
    this.byKey.set(key, row)
    return { row, duplicated: false }
  }

  all() {
    return [...this.rows].sort((a, b) => {
      if (a.time.point !== b.time.point) return a.time.point - b.time.point
      return (a.receivedAt ?? 0) - (b.receivedAt ?? 0)
    })
  }

  byDevice(deviceId) {
    return this.rows.filter(r => r.device === deviceId).sort((a, b) => a.time.point - b.time.point)
  }

  /** 按对照时间点取窗口内证据（端点含）。 */
  inWindow(from, to, { devices = null } = {}) {
    return this.rows.filter(r => r.time.point >= from && r.time.point <= to &&
      (!devices || devices.includes(r.device)))
  }

  /** 设备某通道的最新一条（台架实读回包通常对应最新寄存器）。 */
  latest(deviceId) {
    const list = this.byDevice(deviceId)
    return list[list.length - 1] ?? null
  }

  /** 去重后的规范片段（relay 副本不计入）。 */
  canonicalRows() {
    return this.rows
  }

  auditAccess({ actor, role, action, target, decision, reason, at }) {
    this.audit?.record({ at, actor, role, action, target, decision, reason })
  }
}
