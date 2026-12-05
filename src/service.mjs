import { AggregateGuard, PrivacyDecision } from './aggregate-guard.mjs'
import { ConsentLedger, AuditLog } from './consent.mjs'
import { EvidenceStore } from './evidence.mjs'
import { connectDevice } from './protocol.mjs'
import { refToTick } from './clock.mjs'
import { analyze, buildShiftBatches, buildShiftTrials, reconcileTrials, renderMarkdown } from './diagnose.mjs'

export class VirtualClock {
  constructor(t = 0) { this.t = t }
  now() { return this.t }
  set(t) { this.t = Number(t); return this.t }
  advance(seconds) { this.t += Number(seconds); return this.t }
}

export class ServiceError extends Error {
  constructor(code, message, status = 400, detail = {}) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    this.status = status
    this.detail = detail
  }
}

export class DiagnosticService {
  /**
   * @param {object} opts
   * @param {import('./topology.mjs').Topology} opts.topology
   * @param {object|null} opts.shift data/shift.json 内容（历史班次种子）
   * @param {string} opts.shiftId
   * @param {VirtualClock} [opts.clock]
   */
  constructor({ topology, shift = null, shiftId = 'day-shift', clock = null, audit = null } = {}) {
    if (!topology) throw new Error('DiagnosticService 需要 topology')
    this.topology = topology
    this.site = topology.site
    this.calibration = topology.calibration
    this.shiftId = shiftId
    this.clock = clock ?? new VirtualClock(60)
    this.audit = audit ?? new AuditLog()

    this.ledger = new ConsentLedger({
      audit: this.audit,
      resolveTechnician: deviceId => topology.designatedTechnician(deviceId),
    })
    const indoorDevices = this.site.devices
      .filter(d => d.id !== 'fan' && d.id !== topology.publicProbe)
      .map(d => d.id)
    this.guard = new AggregateGuard({
      universe: indoorDevices,
      minParticipants: topology.constants.minimumParticipants,
      queriesPerShift: topology.constants.queriesPerShift,
      shiftId,
    })
    this.store = new EvidenceStore(topology, { audit: this.audit })

    this.trials = new Map()
    this.batches = new Map()
    this.orders = new Map()
    this.links = new Map()
    this.querySeq = 0
    this.lastDiagnosis = null

    if (shift) this.seedShift(shift)
  }

  // ---------------- 班次种子 ----------------

  seedShift(shift) {
    for (const row of shift.observations ?? []) {
      this.store.ingest(row, { source: 'shift' })
    }
    for (const trial of buildShiftTrials(shift.requests ?? [], this.topology)) {
      this.trials.set(trial.id, trial)
    }
    for (const batch of buildShiftBatches(shift.requests ?? [])) {
      this.batches.set(batch.id, batch)
      this.orders.set(`WO-${batch.id}`, {
        id: `WO-${batch.id}`,
        title: `交班批次 ${batch.id}`,
        batchId: batch.id,
        targetBranches: batch.branches,
        window: batch.window,
        createdAt: batch.publishedAt,
        status: 'handed-to-maintenance',
      })
    }

    // 授权清单 -> 同意台账；住户给的参与窗口即授权有效区间，撤回事件按时间生效。
    for (const req of shift.requests ?? []) {
      if (!Array.isArray(req.allowed)) continue
      for (const [device, scope] of req.allowed) {
        const window = this.topology.participantWindow(device)
        this.ledger.grant({
          id: `seed-${req.id}-${device}-${scope}`,
          participant: device,
          scope,
          trialId: req.id,
          technician: scope === 'raw' ? this.topology.designatedTechnician(device) : null,
          at: req.at,
          validFrom: window ? window[0] : req.at,
          validTo: window ? window[1] : (req.deadline ?? null),
          source: 'shift-seed',
          note: `班次来件 ${req.id} 的授权清单（${scope}）`,
          actor: 'shift-seed',
        })
      }
    }
    for (const req of shift.requests ?? []) {
      if (req.id === 'revoke-u11') {
        this.ledger.revokeParticipant(req.participant, {
          at: req.at,
          trialId: req.trial,
          reason: '班次撤回事件',
          actor: req.participant,
        })
      }
    }
    this.audit.record({ at: 0, actor: 'system', action: 'service.seed-shift', target: this.shiftId, decision: 'loaded', detail: { observations: (shift.observations ?? []).length, requests: (shift.requests ?? []).length } })
  }

  // ---------------- 台架连接（联调） ----------------

  async attachLink(deviceId, link) {
    this.links.set(deviceId, link)
    this.audit.record({ at: this.clock.now(), actor: 'system', action: 'link.attach', target: deviceId, detail: { wire: link.wire } })
    return link
  }

  async attachPorts(ports) {
    const attached = []
    for (const [deviceId, port] of Object.entries(ports)) {
      if (!port) continue
      const device = this.topology.device(deviceId)
      const link = await connectDevice(device, Number(port))
      await this.attachLink(deviceId, link)
      attached.push(deviceId)
    }
    return attached
  }

  closeLinks() {
    for (const link of this.links.values()) link.close()
    this.links.clear()
  }

  // ---------------- 住户同意 ----------------

  submitConsent(input, actor = input.participant ?? 'resident') {
    const grant = this.ledger.grant({ ...input, at: input.at ?? this.clock.now(), actor })
    return grant
  }

  revokeConsent({ grantId = null, participant = null, trialId = null, at = null, reason = 'resident-withdraw' }, actor = participant ?? 'resident') {
    const time = at ?? this.clock.now()
    if (grantId) return this.ledger.revokeGrant(grantId, { at: time, reason, actor })
    if (!participant) throw new ServiceError('PARTICIPANT_REQUIRED', '撤回需要 grantId 或 participant')
    return this.ledger.revokeParticipant(participant, { at: time, trialId, reason, actor })
  }

  // ---------------- 证据接入 / 断线恢复 ----------------

  ingestObservation(row, { source = 'gateway', actor = 'gateway' } = {}) {
    const result = this.store.ingest(row, { source })
    this.audit.record({
      at: row.receivedAt ?? row.referenceAt ?? this.clock.now(),
      actor,
      action: 'observation.ingest',
      target: result.row.key,
      decision: result.duplicated ? 'duplicate-relay' : 'stored',
      detail: { device: result.row.device, sequence: result.row.sequence, source, relayDeliveries: result.row.relayDeliveries.length },
    })
    return result
  }

  /** 断线重连后，恢复本地设备实际保存的片段（逐条带来源与原时钟）。 */
  recoverFragments(deviceId, rows, { at = null, actor = deviceId } = {}) {
    const time = at ?? this.clock.now()
    return rows.map(row => this.ingestObservation({
      ...row,
      device: deviceId,
      receivedAt: row.receivedAt ?? time,
    }, { source: 'recover', actor }))
  }

  consentStateForRow(row) {
    if (row.device !== 'u11' || row.channel !== 'capture') return null
    // 只问“该片段采集时刻是否存在覆盖它的 raw 同意”，不绑定某个查询轮次；
    // 轮次用途限制由 readRaw 的逐轮决策负责。
    const grant = this.ledger.findCoveringGrant({ participant: 'u11', scope: 'raw', collectedAt: row.time.point })
    return grant
      ? { grantId: grant.id, scope: 'raw', trialId: grant.trialId, activeAtCollection: true, revokedAt: grant.revokedAt, validTo: grant.validTo }
      : { activeAtCollection: false }
  }

  /** 管理员查询当前处置：只返回仅靠获准公共证据仍成立的结论与下一批目标（不含户内记录）。 */
  publicDisposition() {
    const d = this.diagnose()
    return {
      shiftId: this.shiftId,
      maintainableSegment: d.verdict.maintainableSegment,
      survivingPublicClaims: d.batchAudits.flatMap(a => a.survivingPublicClaims),
      publicOnlyConclusions: d.batchAudits.flatMap(a => a.publicOnlyConclusions),
      branchPublicProof: Object.fromEntries(Object.entries(d.branches).map(([b, a]) => [b, {
        status: a.status,
        independentPublicProof: a.independentPublicProof,
        publicCorroboration: a.publicCorroboration.map(f => ({ key: f.key, at: f.at, grade: f.grade, alignedTrialId: f.alignedTrialId })),
      }])),
      nextBatch: d.verdict.nextBatch,
      liveRecheck: d.verdict.liveRecheck,
    }
  }

  /** 办理维修复测：按最新核查的下一批目标自动建单（管理员全程不打开户内记录）。 */
  createRetestOrder({ title = null, actor = 'admin', at = null } = {}) {
    const disposition = this.publicDisposition()
    const target = disposition.nextBatch.target
    const targetBranches = target === 'a/b-common' ? ['a', 'b'] : [target].filter(b => this.topology.branches[b])
    const order = this.createOrder({
      id: `WO-RETEST-${this.orders.size + 1}-${Math.round(at ?? this.clock.now())}`,
      title: title ?? `维修复测单：下一批改测 ${targetBranches.join('+')}`,
      targetBranches,
      reason: `批次核查建议：${disposition.nextBatch.actions[0] ?? ''}`,
      promisedWindow: null,
      actor,
      at,
    })
    return { order, recommendation: disposition.nextBatch }
  }

  // ---------------- 工单与试调 ----------------

  createOrder({ id = null, title, targetBranches = [], reason = '', promisedWindow = null, actor = 'admin', at = null } = {}) {
    const orderId = id ?? `WO-${Date.now().toString(36)}-${(this.orders.size + 1)}`
    if (this.orders.has(orderId)) throw new ServiceError('ORDER_EXISTS', `工单 ${orderId} 已存在`, 409)
    for (const branch of targetBranches) {
      if (!this.topology.branches[branch]) throw new ServiceError('UNKNOWN_BRANCH', `未知支管 ${branch}`)
    }
    const order = {
      id: orderId, title: title ?? `诊断工单 ${orderId}`, targetBranches: [...targetBranches],
      reason, promisedWindow: promisedWindow ?? null, status: 'planned',
      createdAt: at ?? this.clock.now(), trials: [], createdBy: actor,
    }
    this.orders.set(orderId, order)
    this.audit.record({ at: order.createdAt, actor, role: 'admin', action: 'order.create', target: orderId, decision: 'created', detail: { targetBranches, promisedWindow } })
    return order
  }

  /** 当前风机是否已有一条正在生效（含响应/持续余量）的曲线。 */
  activeCurve(now = this.clock.now()) {
    for (const trial of this.trials.values()) {
      if (trial.kind !== 'trial' || !trial.command) continue
      const end = trial.activeWindow?.outerEnd
        ?? ((trial.apply?.at ?? trial.sentAt) + (trial.command.seconds ?? 0) + this.topology.constants.fanResponseSeconds[1])
      if (end > now + 1e-6) return { trial, end }
    }
    return null
  }

  /**
   * 办理并下发一次诊断试调。同一台风机同一时刻只允许一条生效曲线；
   * 命令通过真实 legacy 帧写入风机台架（若已 attach），发送时刻单独记录，
   * 实际生效以随后登记的风机执行观测为准（见 diagnose.reconcileTrials）。
   */
  async issueTrial({ id = null, orderId = null, branches, level = null, valve = null, seconds = null, deviceTrialNo = null, at = null, actor = 'admin' } = {}) {
    if (!Array.isArray(branches) || branches.length === 0) throw new ServiceError('BRANCHES_REQUIRED', '试调必须指定支管区域')
    for (const branch of branches) {
      if (!this.topology.branches[branch]) throw new ServiceError('UNKNOWN_BRANCH', `未知支管 ${branch}`)
    }
    const now = at ?? this.clock.now()
    const lvl = level ?? this.topology.constants.trialLevels[0]
    if (!Number.isInteger(lvl) || !this.topology.constants.trialLevels.includes(lvl)) {
      throw new ServiceError('BAD_TRIAL_LEVEL', `试调档必须是 ${this.topology.constants.trialLevels} 之一`, 400)
    }
    const secs = seconds ?? this.topology.constants.maxTrialSeconds
    if (!Number.isInteger(secs) || secs <= 0 || secs > this.topology.constants.maxTrialSeconds) {
      throw new ServiceError('TRIAL_SECONDS_EXCEEDED', `试调秒数须为 1..${this.topology.constants.maxTrialSeconds} 的整数（同时保证风机当班正常送风）`)
    }
    const v = valve ?? this.topology.valveForBranch(branches[0])
    if (v == null) throw new ServiceError('NO_VALVE_MAPPING', `支管 ${branches[0]} 没有阀向标定`)

    const active = this.activeCurve(now)
    if (active) {
      throw new ServiceError('ACTIVE_TRIAL',
        `风机已有正在生效的试调曲线 ${active.trial.id}（预计 t=${active.end} 结束）；同一风机只允许一条曲线，请在其结束后下发`,
        409, { existingTrialId: active.trial.id, earliestStart: Math.ceil(active.end) })
    }

    const trialId = id ?? `trial-live-${this.trials.size + 1}-${Math.round(now)}`
    if (this.trials.has(trialId)) throw new ServiceError('TRIAL_EXISTS', `试调 ${trialId} 已存在`, 409)

    const trial = {
      id: trialId, kind: 'trial', source: 'live', status: 'issued',
      requestedAt: now, sentAt: now, branches: [...branches],
      allowed: [], deadline: null,
      command: { level: lvl, valve: v, baseline: this.topology.constants.normalFanLevel, seconds: secs },
      apply: null, activeWindow: null, alignmentWindows: {},
      deviceTrialNo, issued: true, orderId, writeAck: null, warnings: [],
    }
    this.trials.set(trialId, trial)
    if (orderId && this.orders.has(orderId)) this.orders.get(orderId).trials.push(trialId)

    const fanLink = this.links.get('fan')
    if (fanLink) {
      const fanDevice = this.topology.device('fan')
      const tick = refToTick(now, fanDevice.clockOffset)
      const ack = await fanLink.write({ tick, values: [lvl, v, trial.command.baseline, secs] })
      trial.writeAck = { ok: ack.ok, id: ack.id, sequence: ack.sequence, boot: ack.boot, tick: ack.tick, values: ack.values }
      this.audit.record({ at: now, actor, role: 'admin', action: 'trial.command-sent', target: trialId, decision: 'written-to-fan-bench', detail: { tick, values: trial.command, fanSequence: ack.sequence } })
    } else {
      trial.warnings.push('未连接风机台架：命令仅在服务内登记，未实际发出')
      this.audit.record({ at: now, actor, role: 'admin', action: 'trial.planned-without-link', target: trialId, decision: 'registered' })
    }
    return trial
  }

  /** 管理员查询一次试调实际执行的区域与时段（不触碰户内记录）。 */
  execution(trialId) {
    reconcileTrials(this)
    const trial = this.trials.get(trialId)
    if (!trial) throw new ServiceError('TRIAL_NOT_FOUND', `没有试调 ${trialId}`, 404)
    return {
      trialId,
      source: trial.source,
      region: trial.branches.map(b => ({ branch: b, devices: this.topology.devicesOnBranch(b), valveDirection: this.topology.valveForBranch(b) })),
      commandSentAt: trial.sentAt,
      command: trial.command,
      actualApply: trial.apply,
      activeWindow: trial.activeWindow,
      executionEvidenceKey: trial.executionKey ?? null,
      writeAck: trial.writeAck ?? null,
      status: trial.status,
      warnings: trial.warnings,
    }
  }

  // ---------------- 汇总查询（隐私护栏） ----------------

  queryAggregate(input, actor = 'technician') {
    reconcileTrials(this)
    const { queryId = `q-${++this.querySeq}`, at = this.clock.now(), regionBranches = null, members = null, trialId = null } = input
    const tid = trialId ?? input.roundId ?? null
    let candidateIds
    if (Array.isArray(members) && members.length) candidateIds = [...new Set(members)]
    else if (Array.isArray(regionBranches) && regionBranches.length) candidateIds = this.topology.devicesInRegion(regionBranches)
    else throw new ServiceError('REGION_REQUIRED', '汇总查询需要 regionBranches 或 members')

    const contributions = {}
    const resolved = []
    for (const deviceId of candidateIds) {
      if (!this.topology.hasDevice(deviceId)) continue // c 支 u16-18 尚无台架设备
      const rows = this.store.byDevice(deviceId).filter(r => r.channel === 'summary')
      const row = tid ? rows.find(r => r.attributedTrialId === tid) : rows.at(-1)
      if (!row) continue
      const grant = this.ledger.findCoveringGrant({
        participant: deviceId, scope: 'aggregate',
        trialId: row.attributedTrialId ?? tid, collectedAt: row.time.point,
      })
      if (!grant) continue
      contributions[deviceId] = {
        deltaPermille: row.values[0], errorPermille: row.values[1],
        validSamples: row.values[2], trialNo: row.values[3],
      }
      resolved.push(deviceId)
    }

    try {
      const outcome = this.guard.evaluate({ queryId, at, region: regionBranches, roundId: tid, members: resolved, contributions })
      this.audit.record({
        at, actor, role: 'technician', action: 'aggregate.query', target: queryId,
        decision: 'allow', detail: { regionBranches, members: resolved, roundId: tid, participantCount: outcome.result.participantCount },
      })
      return outcome
    } catch (err) {
      if (err instanceof PrivacyDecision) {
        this.audit.record({ at, actor, role: 'technician', action: 'aggregate.query', target: queryId, decision: 'deny', reason: err.code, detail: err.detail })
        throw new ServiceError(err.code, err.message, err.code === 'QUERY_BUDGET_EXHAUSTED' ? 429 : 403, err.detail)
      }
      throw err
    }
  }

  // ---------------- 原始片段（指定技师 + 工单目的） ----------------

  readRaw({ device, trialId, technician, orderId = null, at = this.clock.now() }, actor = technician) {
    reconcileTrials(this)
    if (!technician) throw new ServiceError('TECHNICIAN_REQUIRED', '读取旧款盒原始片段必须提供指定技师身份（x-technician）', 401)
    // 不按传播窗预过滤：一轮的原始记录包含试调前基线、窗内片段与重连恢复片段；
    // 每条片段是否可读由“采集时刻是否有覆盖该轮次的 raw 同意 + 指定技师 + 工单目的”决定。
    const rows = this.store.byDevice(device).filter(r => r.channel === 'capture')
    const fragments = []
    const withheld = []
    for (const row of rows) {
      const rowTrialId = trialId ?? (row.alignment?.find(a => a.comparable)?.trialId ?? null)
      const decision = this.ledger.rawAccessDecision({ device, trialId: rowTrialId, technician, collectedAt: row.time.point, orderId })
      if (decision.allowed) {
        fragments.push({
          key: row.key, device, at: row.time.point, referenceAt: row.referenceAt, receivedAt: row.receivedAt,
          tick: row.tick, boot: row.boot, sequence: row.sequence,
          temperatureC: row.values[0] / 10, humidityPermille: row.values[1], doorValue: row.values[2],
          pressureRawCode: row.pressureRaw ?? row.values[3], pressurePaCalibrated: row.pressureCalibratedPa ?? null,
          grantId: decision.grantId, accessBasis: decision.reason,
          relayDeliveries: row.relayDeliveries,
        })
      } else {
        withheld.push({ key: row.key, at: row.time.point, reason: decision.reason, grantId: decision.grantId })
      }
    }
    const decision2 = fragments.length ? 'allowed' : 'denied'
    this.audit.record({ at, actor: actor ?? technician, role: 'technician', action: 'raw.read', target: device, decision: decision2, reason: fragments.length ? 'per-fragment-consent-check' : 'no-lawful-fragment', detail: { trialId, orderId, returned: fragments.length, withheld: withheld.length } })
    if (!fragments.length) {
      throw new ServiceError('RAW_ACCESS_DENIED', `技师 ${technician} 对 ${device} 轮次 ${trialId ?? '?'} 没有可按当前授权读取的原始片段（撤回/超窗/非指定技师/新工单未续权）`, 403, { withheld })
    }
    return { device, trialId, technician, orderId, fragments, withheld }
  }

  // ---------------- 批次发布与核查 ----------------

  publishBatch({ id, at = this.clock.now(), branches = [], window = null, claims = [], actor = 'maintenance' }) {
    if (this.batches.has(id)) throw new ServiceError('BATCH_EXISTS', `批次 ${id} 已发布`, 409)
    const batch = { id, publishedAt: at, branches: [...branches], window, claims: structuredCloneSafe(claims), frozen: true, source: 'live-published' }
    this.batches.set(id, batch)
    this.audit.record({ at, actor, role: 'maintenance', action: 'batch.publish', target: id, decision: 'frozen', detail: { claims: claims.length } })
    return batch
  }

  diagnose() {
    this.lastDiagnosis = analyze(this)
    return this.lastDiagnosis
  }

  reportMarkdown() {
    return renderMarkdown(this.diagnose())
  }
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value ?? []))
}

export { PrivacyDecision }
