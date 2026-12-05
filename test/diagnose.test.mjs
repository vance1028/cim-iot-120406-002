import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSite, loadJson, DATA_DIR } from '../src/topology.mjs'
import { DiagnosticService, ServiceError } from '../src/service.mjs'

async function makeService() {
  const topology = await loadSite(DATA_DIR)
  const shift = await loadJson(`${DATA_DIR}/shift.json`)
  return new DiagnosticService({ topology, shift, shiftId: 'test-shift' })
}

test('历史班次诊断：a 定位到支管端点、b 仅区间异常、c 无证据', async () => {
  const svc = await makeService()
  const d = svc.diagnose()
  assert.equal(d.branches.a.status, 'localized-to-branch-point')
  assert.equal(d.branches.b.status, 'interval-anomaly-not-localized')
  assert.equal(d.branches.c.status, 'no-evidence')
  assert.equal(d.branches.a.independentPublicProof, true)
  assert.equal(d.branches.b.independentPublicProof, false)

  const pub2 = d.pressureFindings.find(f => f.key === 'duct-public#2')
  assert.equal(pub2.grade, 'reversal-confirmed')
  assert.deepEqual(pub2.interval, { lo: -12, hi: -6 })
  assert.equal(pub2.alignedTrialId, 'trial-a')

  const pub3 = d.pressureFindings.find(f => f.key === 'duct-public#3')
  assert.equal(pub3.grade, 'anomaly-inconclusive')
  assert.deepEqual(pub3.interval, { lo: -7, hi: 1 })
  assert.equal(pub3.alignedTrialId, 'trial-b')

  const u112 = d.pressureFindings.find(f => f.key === 'u11#2')
  assert.equal(u112.calibratedPa, -8.75)
  assert.equal(u112.grade, 'reversal-confirmed')

  // 实际生效时刻取自风机执行观测而非发送时刻
  const trialA = d.trials.find(t => t.id === 'trial-a')
  assert.equal(trialA.sentAt, 6)
  assert.equal(trialA.apply.at, 11)
  assert.equal(trialA.apply.basis, 'fan-execution-observation')
  assert.deepEqual(trialA.command, { level: 3, valve: 1, baseline: 2, seconds: 18 })
  const trialB = d.trials.find(t => t.id === 'trial-b')
  assert.equal(trialB.apply.at, 25)
  assert.equal(trialB.command.valve, 2)

  // relay 副本去重且保留投递记录
  const canonical = svc.store.byDevice('u11').find(r => r.label === 'u11#1')
  assert.equal(canonical.relayDeliveries.length, 1)
  assert.equal(svc.store.rows.length, 13)

  // 报告结论与下一批目标
  assert.match(d.verdict.maintainableSegment, /公共管段/)
  assert.equal(d.verdict.nextBatch.target, 'b')
})

test('reported-ab 批次按发布时披露核查，公共结论在撤回后仍成立', async () => {
  const svc = await makeService()
  const d = svc.diagnose()
  const audit = d.batchAudits.find(a => a.batchId === 'reported-ab')
  assert.ok(audit)
  assert.deepEqual(audit.survivingPublicClaims, ['reported-ab-D1'])
  const d2 = audit.checks.find(c => c.claimId === 'reported-ab-D2')
  assert.equal(d2.atPublicationDisclosable, true)
  assert.match(d2.currentStatus, /historical-judgment/)
  assert.equal(audit.consentSnapshot.u11[0].activeAtPublication, true)
})

test('u11 原始片段读取受指定技师与轮次授权约束', async () => {
  const svc = await makeService()
  const ok = svc.readRaw({ device: 'u11', trialId: 'trial-a', technician: 'tech-wei' })
  assert.equal(ok.fragments.length, 1)
  assert.equal(ok.fragments[0].key, 'u11/1/2')
  assert.deepEqual(ok.withheld.map(w => w.key).sort(), ['u11/1/1', 'u11/1/3'])

  assert.throws(
    () => svc.readRaw({ device: 'u11', trialId: 'trial-a', technician: 'tech-stranger' }),
    err => err instanceof ServiceError && err.code === 'RAW_ACCESS_DENIED',
  )
  assert.throws(
    () => svc.readRaw({ device: 'u11', trialId: 'trial-next', technician: 'tech-wei' }),
    err => err.code === 'RAW_ACCESS_DENIED',
  )
})

test('汇总查询：a 支 k 不足拒绝，b 支三户放行', async () => {
  const svc = await makeService()
  svc.diagnose()
  assert.throws(
    () => svc.queryAggregate({ queryId: 'qa-a', at: 23, regionBranches: ['a'], trialId: 'trial-a' }),
    err => err.code === 'GROUP_TOO_SMALL',
  )
  const qb = svc.queryAggregate({ queryId: 'qa-b', at: 50, regionBranches: ['b'], trialId: 'trial-b' })
  assert.equal(qb.result.participantCount, 3)
  assert.equal(qb.result.meanDeltaPermille, -11.67)
  // 服务审计记录了查询
  assert.ok(svc.audit.entries.some(e => e.action === 'aggregate.query' && e.decision === 'allow'))
})

test('服务层组合反推：同一新轮次先披露三户再查询加一户的组合被拒', async () => {
  const svc = await makeService()
  svc.clock.set(200)
  await svc.createOrder({ id: 'WO-COMP', targetBranches: ['a', 'b'], at: 200 })
  await svc.issueTrial({ id: 'round-comp', orderId: 'WO-COMP', branches: ['a', 'b'], at: 200, seconds: 18 })
  // 四个 aggregate 户在该轮传播窗内产出摘要并提交新同意
  const members = ['u12', 'u13', 'u14', 'u15']
  for (const [i, device] of members.entries()) {
    svc.submitConsent({ id: `comp-grant-${device}`, participant: device, scope: 'aggregate', trialId: 'round-comp', at: 205, validFrom: 200, validTo: 260 })
    svc.ingestObservation({
      device, sequence: 10 + i, boot: 1, tick: 100 + i, referenceAt: 215 + i, receivedAt: 216 + i,
      channel: 'summary', values: [-12 - i, 2, 4, 77],
    }, { source: 'test' })
  }
  const q1 = svc.queryAggregate({ queryId: 'comp-q1', at: 220, members: ['u12', 'u13', 'u14'], trialId: 'round-comp' })
  assert.equal(q1.decision, 'allow')
  assert.throws(
    () => svc.queryAggregate({ queryId: 'comp-q2', at: 221, members: ['u12', 'u13', 'u14', 'u15'], trialId: 'round-comp' }),
    err => err.code === 'COMPOSITION_INFERENCE',
  )
})

test('撤回事件后同意台账状态与审计记录完整', async () => {
  const svc = await makeService()
  const u11raw = svc.ledger.grants.get('seed-trial-a-u11-raw')
  assert.equal(u11raw.revokedAt, 24)
  const auditActions = svc.audit.entries.filter(e => e.action === 'consent.revoke-participant')
  assert.equal(auditActions.length, 1)
  assert.equal(auditActions[0].target, 'u11')
})

test('单风机单曲线：同一时刻第二条试调被 409 拒绝', async () => {
  const svc = await makeService()
  svc.clock.set(100)
  await svc.createOrder({ id: 'WO-T', targetBranches: ['a'], at: 100 })
  const t1 = await svc.issueTrial({ id: 't1', orderId: 'WO-T', branches: ['a'], at: 100, seconds: 18 })
  assert.equal(t1.command.seconds, 18)
  await assert.rejects(
    svc.issueTrial({ id: 't2', orderId: 'WO-T', branches: ['b'], at: 105, seconds: 18 }),
    err => err instanceof ServiceError && err.code === 'ACTIVE_TRIAL' && err.status === 409,
  )
  // 超过曲线结束（发送+响应上界+秒数）后可下发
  svc.clock.set(130)
  const t2 = await svc.issueTrial({ id: 't2', orderId: 'WO-T', branches: ['b'], at: 130, seconds: 12 })
  assert.equal(t2.id, 't2')
})

test('试调参数约束：秒数上限与档位校验', async () => {
  const svc = await makeService()
  svc.clock.set(200)
  await assert.rejects(svc.issueTrial({ id: 'bad1', branches: ['a'], at: 200, seconds: 99 }), err => err.code === 'TRIAL_SECONDS_EXCEEDED')
  await assert.rejects(svc.issueTrial({ id: 'bad2', branches: ['a'], at: 200, level: 9 }), err => err.code === 'BAD_TRIAL_LEVEL')
  await assert.rejects(svc.issueTrial({ id: 'bad3', branches: ['z'], at: 200 }), err => err.code === 'UNKNOWN_BRANCH')
})

test('PrivacyDecision 经服务层映射为 ServiceError', async () => {
  const svc = await makeService()
  assert.throws(
    () => svc.queryAggregate({ queryId: 'x', regionBranches: ['a'], trialId: 'trial-a' }),
    err => err instanceof ServiceError && err.code === 'GROUP_TOO_SMALL',
  )
})
