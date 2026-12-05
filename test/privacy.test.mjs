import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConsentLedger, AuditLog } from '../src/consent.mjs'
import { AggregateGuard, PrivacyDecision } from '../src/aggregate-guard.mjs'

const universe = ['u11', 'u12', 'u13', 'u14', 'u15']
const contributions = (ids, base = -12) => Object.fromEntries(
  ids.map((id, i) => [id, { deltaPermille: base - i, errorPermille: 2, validSamples: 4, trialNo: 1 }]),
)

test('汇总组少于 3 户时拒绝并建议合并区域', () => {
  const guard = new AggregateGuard({ universe, minParticipants: 3, queriesPerShift: 4 })
  assert.throws(
    () => guard.evaluate({ queryId: 'q1', members: ['u13', 'u14'], contributions: contributions(['u13', 'u14']) }),
    err => err instanceof PrivacyDecision && err.code === 'GROUP_TOO_SMALL',
  )
  assert.equal(guard.answered.length, 0)
})

test('k=3 合法组合放行且只输出组级统计', () => {
  const guard = new AggregateGuard({ universe })
  const out = guard.evaluate({ queryId: 'q1', at: 10, region: ['b'], roundId: 't-b', members: ['u13', 'u14', 'u15'], contributions: contributions(['u13', 'u14', 'u15']) })
  assert.equal(out.decision, 'allow')
  assert.equal(out.result.participantCount, 3)
  assert.match(JSON.stringify(out.result), /meanDeltaPermille/)
  assert.ok(!('u14' in out.result) && !('deltaPermille' in out.result))
})

test('相邻组合差（先 3 户再 4 户）会反推新增户，第二次查询被拒绝', () => {
  const guard = new AggregateGuard({ universe })
  guard.evaluate({ queryId: 'q-a', members: ['u12', 'u13', 'u14'], contributions: contributions(['u12', 'u13', 'u14']) })
  assert.throws(
    () => guard.evaluate({ queryId: 'q-merge', members: ['u12', 'u13', 'u14', 'u15'], contributions: contributions(['u12', 'u13', 'u14', 'u15']) }),
    err => err.code === 'COMPOSITION_INFERENCE',
  )
  assert.equal(guard.answered.length, 1)
  assert.equal(guard.attempts.at(-1).reason, 'COMPOSITION_INFERENCE')
})

test('两个共享两户的三支组不能线性隔离单户（各自合规但拼接安全）', () => {
  const guard = new AggregateGuard({ universe })
  // {u12,u13,u14} 与 {u13,u14,u15}：两方程四未知数，行空间不含任何单位向量
  assert.doesNotThrow(() => guard.evaluate({ queryId: 'q1', members: ['u12', 'u13', 'u14'], contributions: contributions(['u12', 'u13', 'u14']) }))
  assert.doesNotThrow(() => guard.evaluate({ queryId: 'q2', members: ['u13', 'u14', 'u15'], contributions: contributions(['u13', 'u14', 'u15']) }))
  assert.equal(guard.answered.length, 2)
})

test('跨两轮共用 u13 且集合为包含关系时，班次内统一记账仍拦截', () => {
  const guard = new AggregateGuard({ universe, queriesPerShift: 4 })
  // 第一轮披露 {u11,u12,u13}（假设都有 aggregate 授权），第二轮候选 {u11,u12,u13,u14}
  guard.evaluate({ queryId: 'round-a', roundId: 'trial-a', members: ['u11', 'u12', 'u13'], contributions: contributions(['u11', 'u12', 'u13']) })
  assert.throws(
    () => guard.evaluate({ queryId: 'round-b-merge', roundId: 'trial-b', members: ['u11', 'u12', 'u13', 'u14'], contributions: contributions(['u11', 'u12', 'u13', 'u14']) }),
    err => err.code === 'COMPOSITION_INFERENCE',
  )
})

test('班次查询预算 4 次，第 5 次放行查询被拒', () => {
  const guard = new AggregateGuard({ universe, queriesPerShift: 4 })
  for (let i = 0; i < 4; i += 1) {
    // 用互不构成包含攻击的不同三元组（循环平移）
    const sets = [['u11', 'u12', 'u13'], ['u12', 'u13', 'u14'], ['u13', 'u14', 'u15'], ['u11', 'u14', 'u15']]
    guard.evaluate({ queryId: `q${i}`, members: sets[i], contributions: contributions(sets[i]) })
  }
  assert.throws(
    () => guard.evaluate({ queryId: 'q5', members: ['u11', 'u12', 'u15'], contributions: contributions(['u11', 'u12', 'u15']) }),
    err => err.code === 'QUERY_BUDGET_EXHAUSTED',
  )
})

test('相同 queryId 重复查询幂等返回缓存，不重复计数', () => {
  const guard = new AggregateGuard({ universe })
  const first = guard.evaluate({ queryId: 'same', members: ['u13', 'u14', 'u15'], contributions: contributions(['u13', 'u14', 'u15']) })
  const second = guard.evaluate({ queryId: 'same', members: ['u13', 'u14', 'u15'], contributions: contributions(['u13', 'u14', 'u15']) })
  assert.equal(second.cached, true)
  assert.equal(guard.answered.length, 1)
  assert.equal(second.result.meanDeltaPermille, first.result.meanDeltaPermille)
})

test('同意台账：撤回按采集时刻判定，撤回前合法片段可用于原工单，新轮次需新同意', () => {
  const audit = new AuditLog()
  const ledger = new ConsentLedger({ audit, resolveTechnician: id => (id === 'u11' ? 'tech-wei' : null) })
  const g = ledger.grant({ id: 'g1', participant: 'u11', scope: 'raw', trialId: 'trial-a', technician: 'tech-wei', at: 6, validFrom: 5, validTo: 24 })
  ledger.revokeGrant(g.id, { at: 24 })

  const before = ledger.rawAccessDecision({ device: 'u11', trialId: 'trial-a', technician: 'tech-wei', collectedAt: 18 })
  assert.equal(before.allowed, true)
  assert.match(before.reason, /BEFORE_WITHDRAWAL|ACTIVE/)

  const after = ledger.rawAccessDecision({ device: 'u11', trialId: 'trial-a', technician: 'tech-wei', collectedAt: 29 })
  assert.equal(after.allowed, false)
  assert.equal(after.reason, 'NO_RAW_CONSENT_AT_COLLECTION')

  const wrongTech = ledger.rawAccessDecision({ device: 'u11', trialId: 'trial-a', technician: 'tech-other', collectedAt: 18 })
  assert.equal(wrongTech.allowed, false)
  assert.equal(wrongTech.reason, 'NOT_DESIGNATED_TECHNICIAN')

  const newRound = ledger.rawAccessDecision({ device: 'u11', trialId: 'trial-next', technician: 'tech-wei', collectedAt: 100 })
  assert.equal(newRound.allowed, false)

  // 住户对新一轮提交新同意后即可读新片段
  ledger.grant({ id: 'g2', participant: 'u11', scope: 'raw', trialId: 'trial-next', technician: 'tech-wei', at: 90, validFrom: 90, validTo: 200 })
  const renewed = ledger.rawAccessDecision({ device: 'u11', trialId: 'trial-next', technician: 'tech-wei', collectedAt: 120 })
  assert.equal(renewed.allowed, true)
})
