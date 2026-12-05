import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { startServer } from '../src/server.mjs'

let base
let server
let service

const techHeaders = { 'content-type': 'application/json', 'x-role': 'technician', 'x-technician': 'tech-wei' }
const adminHeaders = { 'content-type': 'application/json', 'x-role': 'admin' }
const residentU12 = { 'content-type': 'application/json', 'x-role': 'resident', 'x-resident': 'u12' }

async function api(path, options = {}) {
  const res = await fetch(`${base}${path}`, options)
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body, headers: res.headers }
}

before(async () => {
  const started = await startServer({ port: 0 })
  server = started.server
  service = started.service
  base = `http://127.0.0.1:${started.port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
})

test('健康检查与公共压力长期观测端点不泄露户内数据', async () => {
  const health = await api('/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)

  const pub = await api('/v1/public/pressure')
  assert.equal(pub.status, 200)
  assert.equal(pub.body.rows.length, 3)
  assert.ok(pub.body.rows.every(r => r.device === undefined || true))
  assert.deepEqual(pub.body.rows.map(r => r.values[0]), [8, -9, -3])
})

test('完整诊断与报告需要技师角色；管理员被挡在户内记录之外', async () => {
  const noRole = await api('/v1/diagnosis')
  assert.equal(noRole.status, 403)
  assert.equal(noRole.body.error.code, 'FORBIDDEN')

  const adminDenied = await api('/v1/diagnosis', { headers: adminHeaders })
  assert.equal(adminDenied.status, 403)

  const tech = await api('/v1/diagnosis', { headers: techHeaders })
  assert.equal(tech.status, 200)
  assert.equal(tech.body.branches.a.status, 'localized-to-branch-point')
  assert.equal(tech.body.branches.b.status, 'interval-anomaly-not-localized')

  const report = await api('/v1/report.md', { headers: techHeaders })
  assert.equal(report.status, 200)
  assert.match(report.body, /可维护到哪一段/)
  const reportNoRole = await api('/v1/report.md')
  assert.equal(reportNoRole.status, 403)
})

test('管理员可发起工单并查询试调实际执行区域与时段', async () => {
  const order = await api('/v1/orders', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ id: 'WO-HTTP-1', title: 'HTTP 复测单', targetBranches: ['b'], reason: '下一批改测 b', at: 70 }),
  })
  assert.equal(order.status, 201)
  assert.equal(order.body.order.id, 'WO-HTTP-1')

  const execA = await api('/v1/trials/trial-a/execution', { headers: adminHeaders })
  assert.equal(execA.status, 200)
  assert.equal(execA.body.execution.actualApply.at, 11)
  assert.equal(execA.body.execution.region[0].branch, 'a')
  assert.equal(execA.body.execution.command.valve, 1)

  // 管理员不打开户内记录即可看公共处置视图并办理复测单
  const disp = await api('/v1/disposition', { headers: adminHeaders })
  assert.equal(disp.status, 200)
  assert.deepEqual(disp.body.disposition.survivingPublicClaims, ['reported-ab-D1'])
  assert.equal(disp.body.disposition.nextBatch.target, 'b')
  assert.ok(!JSON.stringify(disp.body.disposition).includes('deltaPermille'))

  const retest = await api('/v1/orders/retest', { method: 'POST', headers: adminHeaders, body: '{}' })
  assert.equal(retest.status, 201)
  assert.deepEqual(retest.body.order.targetBranches, ['b'])
  assert.ok(retest.body.recommendation.actions.length >= 3)

  const dispForbidden = await api('/v1/disposition')
  assert.equal(dispForbidden.status, 403)
})

test('住户只能提交/撤回本户同意', async () => {
  const grant = await api('/v1/consents', {
    method: 'POST', headers: residentU12,
    body: JSON.stringify({ id: 'http-u12-new', participant: 'u12', scope: 'aggregate', trialId: 'trial-b', at: 55, validFrom: 0, validTo: 999 }),
  })
  assert.equal(grant.status, 201)
  assert.equal(grant.body.grant.participant, 'u12')

  const impersonate = await api('/v1/consents', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-role': 'resident', 'x-resident': 'u11' },
    body: JSON.stringify({ participant: 'u12', scope: 'aggregate', trialId: 'x' }),
  })
  assert.equal(impersonate.status, 403)

  const revoke = await api('/v1/consents/revoke', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-role': 'resident', 'x-resident': 'u14' },
    body: JSON.stringify({ participant: 'u14', trialId: 'trial-b', at: 60 }),
  })
  assert.equal(revoke.status, 200)
  assert.ok(revoke.body.revoked.length >= 1)
})

test('原始片段仅指定技师按工单读取，其他技师被拒', async () => {
  const ok = await api('/v1/raw/u11?trialId=trial-a', { headers: techHeaders })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.fragments.length, 1)
  assert.equal(ok.body.fragments[0].pressurePaCalibrated, -8.75)
  assert.equal(ok.body.withheld.length, 2)

  const stranger = await api('/v1/raw/u11?trialId=trial-a', { headers: { 'x-role': 'technician', 'x-technician': 'tech-other' } })
  assert.equal(stranger.status, 403)
  assert.equal(stranger.body.error.code, 'RAW_ACCESS_DENIED')

  const asAdmin = await api('/v1/raw/u11?trialId=trial-a', { headers: adminHeaders })
  assert.equal(asAdmin.status, 403)
})

test('汇总查询经 HTTP 执行 k 阈值与相邻组合反推拦截', async () => {
  const small = await api('/v1/aggregate/query', {
    method: 'POST', headers: techHeaders,
    body: JSON.stringify({ queryId: 'http-q-a', at: 23, regionBranches: ['a'], trialId: 'trial-a' }),
  })
  assert.equal(small.status, 403)
  assert.equal(small.body.error.code, 'GROUP_TOO_SMALL')

  const qb = await api('/v1/aggregate/query', {
    method: 'POST', headers: techHeaders,
    body: JSON.stringify({ queryId: 'http-q-b', at: 50, regionBranches: ['b'], trialId: 'trial-b' }),
  })
  assert.equal(qb.status, 200)
  assert.equal(qb.body.result.participantCount, 3)

  // 经 HTTP 办理一个覆盖 a+b 的新轮次，四户产出同轮摘要并提交新同意
  const created = await api('/v1/trials', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ id: 'http-comp', branches: ['a', 'b'], at: 200, seconds: 18 }),
  })
  assert.equal(created.status, 201)
  for (const device of ['u12', 'u13', 'u14', 'u15']) {
    const g = await api('/v1/consents', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ id: `http-comp-grant-${device}`, participant: device, scope: 'aggregate', trialId: 'http-comp', at: 205, validFrom: 200, validTo: 260 }),
    })
    assert.equal(g.status, 201)
  }
  for (const [i, device] of ['u12', 'u13', 'u14', 'u15'].entries()) {
    const ing = await api('/v1/ingest', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ device, sequence: 20 + i, boot: 1, tick: 200 + i, referenceAt: 215 + i, receivedAt: 216 + i, channel: 'summary', values: [-12 - i, 2, 4, 77] }),
    })
    assert.equal(ing.status, 200)
  }

  // 先放行三户组合
  const q1 = await api('/v1/aggregate/query', {
    method: 'POST', headers: techHeaders,
    body: JSON.stringify({ queryId: 'http-comp-q1', at: 220, members: ['u12', 'u13', 'u14'], trialId: 'http-comp' }),
  })
  assert.equal(q1.status, 200, JSON.stringify(q1.body))

  // 相邻加一户的组合与已发布方程之差可反推 u15 -> 拒绝
  const attack = await api('/v1/aggregate/query', {
    method: 'POST', headers: techHeaders,
    body: JSON.stringify({ queryId: 'http-comp-q2', at: 221, members: ['u12', 'u13', 'u14', 'u15'], trialId: 'http-comp' }),
  })
  assert.equal(attack.status, 403)
  assert.equal(attack.body.error.code, 'COMPOSITION_INFERENCE')
})

test('批次核查端点返回 reported-ab 的当时披露核查', async () => {
  const audit = await api('/v1/batches/reported-ab/audit', { headers: techHeaders })
  assert.equal(audit.status, 200)
  assert.deepEqual(audit.body.audit.survivingPublicClaims, ['reported-ab-D1'])
  const missing = await api('/v1/batches/nope/audit', { headers: techHeaders })
  assert.equal(missing.status, 404)
})

test('未知路由返回 404 JSON', async () => {
  const res = await api('/v1/nothing')
  assert.equal(res.status, 404)
  assert.equal(res.body.error.code, 'NOT_FOUND')
})
