// 住户同意台账与审计日志。
//
// 关键语义（对应任务约束）：
// 1. 授权按“轮次/工单 + 范围”发放：raw（旧款盒原始片段，仅指定技师按工单读取）
//    或 aggregate（只把本房间偏差混进同管段汇总）。
// 2. 住户可随时提交新同意或撤回；撤回事件按时间生效，事件溯源保留全部历史。
// 3. 片段是否合法，按其【采样/所属运行周期时刻】当时的同意状态判定：
//    撤回前已合法采集的片段仍可用于原工单的处理与已发布判断；
//    撤回后未续权的原始片段不得成为下一次正式定位的证据。
// 4. relay/重连重发的同一 (device,boot,sequence) 片段继承原片段的归属，
//    不因为到达时间晚而被当成新配置下的新采样。

export class AuditLog {
  constructor() {
    this.entries = []
  }

  record({ at = 0, actor = 'system', role = null, action, target = null, decision = null, reason = null, detail = null }) {
    const entry = { seq: this.entries.length + 1, at, actor, role, action, target, decision, reason, detail }
    this.entries.push(entry)
    return entry
  }

  forTarget(target) {
    return this.entries.filter(e => e.target === target)
  }
}

let grantSeq = 0

export class ConsentLedger {
  constructor({ audit = null, resolveTechnician = null } = {}) {
    this.grants = new Map()
    this.events = []
    this.audit = audit ?? new AuditLog()
    this.resolveTechnician = resolveTechnician
  }

  /** 提交一份同意（新同意或对新一轮的同意）。 */
  grant(input) {
    const at = Number(input.at ?? 0)
    const id = input.id ?? `grant-${++grantSeq}-${input.participant}`
    if (this.grants.has(id)) throw new Error(`同意 ${id} 已存在`)
    const grant = {
      id,
      participant: input.participant,
      scope: input.scope, // 'raw' | 'aggregate'
      trialId: input.trialId ?? null,
      orderId: input.orderId ?? null,
      branches: input.branches ?? null,
      technician: input.technician ?? null,
      grantedAt: at,
      validFrom: Number(input.validFrom ?? at),
      validTo: input.validTo == null ? null : Number(input.validTo),
      source: input.source ?? 'resident',
      note: input.note ?? null,
      revokedAt: null,
      revokeReason: null,
    }
    if (grant.validTo != null && grant.validTo < grant.validFrom) {
      throw new Error(`同意 ${id} 的结束时间早于开始时间`)
    }
    this.grants.set(id, grant)
    this.events.push({ type: 'grant', at, grantId: id })
    this.audit.record({ at, actor: input.actor ?? input.participant, role: 'resident', action: 'consent.grant', target: id, decision: 'granted', detail: { participant: grant.participant, scope: grant.scope, trialId: grant.trialId, validFrom: grant.validFrom, validTo: grant.validTo } })
    return grant
  }

  revokeGrant(grantId, { at = 0, reason = 'resident-withdraw', actor = null } = {}) {
    const grant = this.grants.get(grantId)
    if (!grant) throw new Error(`同意 ${grantId} 不存在`)
    if (grant.revokedAt == null) {
      grant.revokedAt = Number(at)
      grant.revokeReason = reason
      this.events.push({ type: 'revoke', at: Number(at), grantId })
      this.audit.record({ at: Number(at), actor: actor ?? grant.participant, role: 'resident', action: 'consent.revoke', target: grantId, decision: 'revoked', reason })
    }
    return grant
  }

  /** 住户撤回某轮（或全部）授权；对应班次资料里的 revoke-u11 事件。 */
  revokeParticipant(participant, { at = 0, trialId = null, reason = 'resident-withdraw', actor = null } = {}) {
    const affected = []
    for (const grant of this.grants.values()) {
      if (grant.participant !== participant) continue
      if (trialId && grant.trialId !== trialId) continue
      if (grant.revokedAt == null) {
        grant.revokedAt = Number(at)
        grant.revokeReason = reason
        affected.push(grant.id)
      }
    }
    this.events.push({ type: 'revoke-participant', at: Number(at), participant, trialId, affected })
    this.audit.record({ at: Number(at), actor: actor ?? participant, role: 'resident', action: 'consent.revoke-participant', target: participant, decision: 'revoked', reason, detail: { trialId, affected } })
    return affected.map(id => this.grants.get(id))
  }

  /** 某份授权在时刻 t 是否仍然有效（按撤回生效时间）。 */
  isActiveAt(grant, t) {
    const time = Number(t)
    if (time < grant.validFrom) return false
    if (grant.validTo != null && time > grant.validTo) return false
    if (grant.revokedAt != null && time > grant.revokedAt) return false
    return true
  }

  /**
   * 判定一个片段在其采集时刻是否有覆盖它的授权。
   * collectedAt：采样/所属运行周期的对照秒；trialId：片段归属轮次（可为 null）。
   */
  findCoveringGrant({ participant, scope, trialId = null, collectedAt }) {
    const time = Number(collectedAt)
    const matches = [...this.grants.values()]
      .filter(g => g.participant === participant && g.scope === scope)
      .filter(g => (trialId == null || g.trialId === trialId || g.trialId == null))
      .filter(g => time >= g.validFrom - 1e-9)
      .filter(g => g.validTo == null || time <= g.validTo + 1e-9)
      .filter(g => g.revokedAt == null || time <= g.revokedAt + 1e-9)
      .sort((a, b) => b.grantedAt - a.grantedAt)
    return matches[0] ?? null
  }

  /**
   * 原始片段读取决策（旧款盒 + 指定技师 + 工单目的绑定）。
   * 即使授权后来撤回，只要片段采集时授权有效且读取用于【原工单/原轮次】，
   * 仍允许指定技师按当时权限处理；用于新工单则必须有覆盖新轮次的新授权。
   */
  rawAccessDecision({ device, trialId, technician, collectedAt, orderId = null }) {
    const designated = this.resolveTechnician?.(device) ?? null
    const grant = this.findCoveringGrant({ participant: device, scope: 'raw', trialId, collectedAt })
    if (!grant) {
      return { allowed: false, decision: 'denied', reason: 'NO_RAW_CONSENT_AT_COLLECTION', grantId: null }
    }
    const requiredTech = grant.technician ?? designated
    if (requiredTech && technician && technician !== requiredTech) {
      return { allowed: false, decision: 'denied', reason: 'NOT_DESIGNATED_TECHNICIAN', grantId: grant.id }
    }
    // 读取目的必须与授权轮次/工单一致；新工单不能沿用已撤回轮次的原始片段。
    if (orderId && grant.orderId && orderId !== grant.orderId) {
      return { allowed: false, decision: 'denied', reason: 'PURPOSE_MISMATCH_NEW_ORDER', grantId: grant.id }
    }
    return {
      allowed: true,
      decision: 'allowed',
      reason: grant.revokedAt != null ? 'LAWFULLY_COLLECTED_BEFORE_WITHDRAWAL_ORIGINAL_ORDER' : 'ACTIVE_RAW_CONSENT',
      grantId: grant.id,
      grant,
    }
  }

  grantsForTrial(trialId) {
    return [...this.grants.values()].filter(g => g.trialId === trialId)
  }

  allGrants() {
    return [...this.grants.values()]
  }
}
