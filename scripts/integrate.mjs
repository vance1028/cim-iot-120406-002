// 联调脚本：本地诊断服务 × 住户台架（legacy u11 / modern u13 等）× 风机台架。
//
// 默认在本进程内用 bench/device.mjs 的真实 TCP 台架代码启动全部设备（端口 0 自动分配），
// 也可用 `node scripts/integrate.mjs --external --ports '{"fan":7320,"u11":7320,...}'`
// 或环境变量 BENCH_PORTS 连接手工启动的台架（README 的 npm run device 方式）。
//
// 流程：
//   阶段一：载入 data/shift.json 历史班次，核查 reported-ab 批次、撤回/relay/旧缓存、
//           时钟与传播对齐、隐私查询护栏，给出“可维护到哪一段”；
//   阶段二：新同意 + 新工单 -> 真实帧下发风机试调 -> 两类户内台架实收请求并产出一轮记录
//           （legacy u11 原始片段 + modern u12/u13/u14/u15 端上摘要）->
//           断线重连恢复 -> 护栏汇总 -> 复算诊断，验证新试调/新同意可办下一单。
//
// 产物：reports/联调诊断报告.md、reports/diagnosis.json

import { mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startDevice } from '../bench/device.mjs'
import { Topology, loadJson, DATA_DIR, REPO_ROOT } from '../src/topology.mjs'
import { DiagnosticService, VirtualClock, ServiceError } from '../src/service.mjs'
import { AggregateGuard, PrivacyDecision } from '../src/aggregate-guard.mjs'
import { renderMarkdown } from '../src/diagnose.mjs'
import { connectDevice } from '../src/protocol.mjs'
import { refToTick } from '../src/clock.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const REPORTS_DIR = join(REPO_ROOT, 'reports')
const checks = []
function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition), detail: String(detail) })
  console.log(`${condition ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}
async function expectReject(code, promiseFactory, label) {
  try {
    await promiseFactory()
    check(label, false, '未被拒绝')
  } catch (err) {
    check(label, err.code === code || err.constructor.name === code, `期望 ${code}，实际 ${err.code ?? err.name}`)
    return err
  }
}

async function main() {
  const args = process.argv.slice(2)
  const external = args.includes('--external')
  let externalPorts = {}
  const portsFlag = args.indexOf('--ports')
  if (portsFlag !== -1) externalPorts = JSON.parse(args[portsFlag + 1])
  else if (process.env.BENCH_PORTS) externalPorts = JSON.parse(process.env.BENCH_PORTS)

  const site = await loadJson(join(DATA_DIR, 'site.json'))
  const calibration = await loadJson(join(DATA_DIR, 'calibration.json'))
  const shift = await loadJson(join(DATA_DIR, 'shift.json'))
  const topology = new Topology(site, calibration)
  const clock = new VirtualClock(60)
  const service = new DiagnosticService({ topology, shift, clock, shiftId: 'day-shift' })

  // ---------- 启动/连接真实台架 ----------
  const servers = []
  const ports = {}
  if (!external) {
    for (const device of site.devices) {
      const server = await startDevice(device, 0)
      servers.push(server)
      ports[device.id] = server.address().port
    }
    console.log('已在进程内启动真实 TCP 台架：', JSON.stringify(ports))
  } else {
    Object.assign(ports, externalPorts)
    console.log('连接外部台架：', JSON.stringify(ports))
  }
  await service.attachPorts(ports)
  for (const [id, link] of service.links) {
    try {
      const r = await link.restart()
      console.log(`台架 ${id}（${link.wire}）重启同步：boot=${r.boot} sequence=${r.sequence}`)
    } catch (err) {
      console.warn(`台架 ${id} 重启失败（继续）：${err.message}`)
    }
  }

  // 经过真实协议“注入来件 -> 从台架读回 -> 入服务证据库”。
  async function reportViaBench(deviceId, { tickRef, values, referenceAt, receivedAt, channel, source = 'live' }) {
    const link = service.links.get(deviceId)
    const device = topology.device(deviceId)
    const tick = tickRef ?? refToTick(referenceAt, device.clockOffset)
    const observeAck = await link.observe({ tick, values })
    const readReply = await link.read()
    const ingested = service.ingestObservation({
      device: deviceId,
      channel: channel ?? device.channel,
      sequence: readReply.sequence,
      boot: readReply.boot,
      tick: readReply.tick,
      values: readReply.values,
      referenceAt,
      receivedAt: receivedAt ?? referenceAt + 1,
    }, { source, actor: `bench-${deviceId}` })
    return { observeAck, readReply, ingested }
  }

  // ================= 阶段一：历史班次核查 =================
  console.log('\n========== 阶段一：data/shift.json 班次核查 ==========')
  const d1 = service.diagnose()

  const pub2 = d1.pressureFindings.find(f => f.key === 'duct-public#2')
  const pub3 = d1.pressureFindings.find(f => f.key === 'duct-public#3')
  const u11_2 = d1.pressureFindings.find(f => f.key === 'u11#2')
  check('公共测点 t=15 读数分级为反转确认（-9±3 区间全负）', pub2?.grade === 'reversal-confirmed' && pub2.alignedTrialId === 'trial-a',
    `${pub2?.grade} / ${pub2?.interval.lo}..${pub2?.interval.hi}`)
  check('公共测点 t=34 读数分级为跨零异常（-3±4）', pub3?.grade === 'anomaly-inconclusive' && pub3.alignedTrialId === 'trial-b',
    `${pub3?.grade} / ${pub3?.interval.lo}..${pub3?.interval.hi}`)
  check('u11#2 原码 -14 经 5/8 校准约 -8.75Pa 且对齐 trial-a', Math.abs(u11_2?.calibratedPa - -8.75) < 0.01 && u11_2?.alignedTrialId === 'trial-a',
    `calibrated=${u11_2?.calibratedPa}`)
  const relayCanonical = service.store.byDevice('u11').find(r => r.label === 'u11#1')
  check('relay 重放行与 u11#1 同键去重并记录投递', relayCanonical?.relayDeliveries.length === 1,
    `relayDeliveries=${relayCanonical?.relayDeliveries.length}`)
  check('规范证据行数=13（14 条观察中 1 条 relay 为副本）', service.store.rows.length === 13, `rows=${service.store.rows.length}`)
  check('u11#1（t=4 旧缓存）未被归入任何试调可比窗', !d1.pressureFindings.find(f => f.key === 'u11#1')?.alignedTrialId)

  check('a 支管定位到支管端点级反转', d1.branches.a.status === 'localized-to-branch-point', d1.branches.a.status)
  check('b 支管仅区间异常、未定位反转', d1.branches.b.status === 'interval-anomaly-not-localized', d1.branches.b.status)
  check('c 支管无证据', d1.branches.c.status === 'no-evidence', d1.branches.c.status)
  check('仅 a 有独立公共测点佐证', d1.branches.a.independentPublicProof === true && d1.branches.b.independentPublicProof === false)

  const auditAB = d1.batchAudits.find(a => a.batchId === 'reported-ab')
  check('reported-ab 核查存在 D1 公共证据结论且当前仍成立', auditAB?.survivingPublicClaims.includes('reported-ab-D1'))
  const d2check = auditAB?.checks.find(c => c.claimId === 'reported-ab-D2')
  check('reported-ab D2（u11 原始）发布时可披露、撤回后仅保留原工单历史判断',
    d2check?.atPublicationDisclosable === true && d2check?.currentStatus === 'historical-judgment-raw-still-processable-for-original-order',
    d2check?.currentStatus)

  // 原始片段读取：指定技师按原工单
  const rawA = service.readRaw({ device: 'u11', trialId: 'trial-a', technician: 'tech-wei', at: 60 })
  check('指定技师 tech-wei 可按 trial-a 读取 u11 合法片段（u11#2）', rawA.fragments.length === 1 && rawA.fragments[0].key === 'u11/1/2',
    `returned=${rawA.fragments.map(f => f.key).join(',')} withheld=${rawA.withheld.map(w => `${w.key}:${w.reason}`).join('|')}`)
  check('被隔离片段包含旧缓存 u11#1 与撤回后 u11#3', rawA.withheld.length === 2)
  await expectReject('RAW_ACCESS_DENIED', () => service.readRaw({ device: 'u11', trialId: 'trial-a', technician: 'tech-stranger', at: 60 }), '非指定技师读取原始片段被拒')
  await expectReject('RAW_ACCESS_DENIED', () => service.readRaw({ device: 'u11', trialId: 'trial-next-formal', technician: 'tech-wei', at: 60 }), '未续权的新工单轮次不能复用 u11 原始片段')

  // 汇总查询护栏
  await expectReject('GROUP_TOO_SMALL', () => service.queryAggregate({ queryId: 'q-seed-a', at: 23, regionBranches: ['a'], trialId: 'trial-a' }), 'a 支仅 2 户 aggregate 授权，汇总查询以 k<3 拒绝')
  const qB = service.queryAggregate({ queryId: 'q-seed-b', at: 50, regionBranches: ['b'], trialId: 'trial-b' })
  check('b 支 trial-b 三户 aggregate 汇总放行', qB.decision === 'allow' && qB.result.participantCount === 3,
    `mean=${qB.result.meanDeltaPermille}‰ interval=${JSON.stringify(qB.result.intervalRss)}`)

  // 护栏组合反推自检（相邻组合差）
  const selfGuard = new AggregateGuard({ universe: ['u11', 'u12', 'u13', 'u14', 'u15'], minParticipants: 3, queriesPerShift: 4, shiftId: 'self-check' })
  const contrib = Object.fromEntries(['u12', 'u13', 'u14', 'u15'].map((id, i) => [id, { deltaPermille: -10 - i, errorPermille: 2, validSamples: 4, trialNo: 99 }]))
  const sc1 = selfGuard.evaluate({ queryId: 'sc-q1', at: 1, members: ['u12', 'u13', 'u14'], contributions: contrib })
  check('护栏自检：k=3 组合放行', sc1.decision === 'allow')
  let compositionCode = null
  try {
    selfGuard.evaluate({ queryId: 'sc-q2', at: 2, members: ['u12', 'u13', 'u14', 'u15'], contributions: contrib })
  } catch (err) { compositionCode = err.code }
  check('护栏自检：相邻加一户的差组合可反推 u15，被 COMPOSITION_INFERENCE 拒绝', compositionCode === 'COMPOSITION_INFERENCE', compositionCode)
  let smallCode = null
  try {
    new AggregateGuard({ universe: ['u11', 'u12', 'u13', 'u14', 'u15'] }).evaluate({ queryId: 'sc-q3', members: ['u13', 'u14'], contributions: contrib })
  } catch (err) { smallCode = err.code }
  check('护栏自检：k<3 拒绝', smallCode === 'GROUP_TOO_SMALL', smallCode)

  // 阶段一报告落盘
  await mkdir(REPORTS_DIR, { recursive: true })
  await writeFile(join(REPORTS_DIR, '阶段一-班次核查报告.md'), renderMarkdown(d1), 'utf8')
  console.log(`\n阶段一报告已写入 reports/阶段一-班次核查报告.md`)
  console.log(`阶段一结论：${d1.verdict.maintainableSegment}`)

  // ================= 阶段二：新同意 + 新试调 的真实台架联调 =================
  console.log('\n========== 阶段二：新同意/新试调 -> 下一单台架联调 ==========')
  clock.set(296)
  service.submitConsent({ id: 'consent-live-u11-raw', participant: 'u11', scope: 'raw', trialId: 'live-a', technician: 'tech-wei', at: 296, validFrom: 296, validTo: 345, source: 'resident', note: 'u11 住户在撤回 trial-a 后新提交的一轮短时原始片段同意' })
  service.submitConsent({ id: 'consent-live-u12-agg-a', participant: 'u12', scope: 'aggregate', trialId: 'live-a', at: 298, validFrom: 298, validTo: 345, source: 'resident' })
  service.submitConsent({ id: 'consent-live-u13-agg-a', participant: 'u13', scope: 'aggregate', trialId: 'live-a', at: 298, validFrom: 298, validTo: 345, source: 'resident' })
  for (const id of ['u13', 'u14', 'u15']) {
    service.submitConsent({ id: `consent-live-${id}-agg-b`, participant: id, scope: 'aggregate', trialId: 'live-b', at: 318, validFrom: 318, validTo: 400, source: 'resident', note: '不开门的同管段偏差汇总授权' })
  }
  const order = service.createOrder({
    id: 'WO-VISIT-09', title: '物业到访窗口管段级复测：a 新同意复核 + b 不开门参与',
    targetBranches: ['a', 'b'], reason: 'reported-ab 核查后下一批改测 b，并用 u11 新 raw 同意复核 a',
    promisedWindow: [300, 400], actor: 'admin', at: 300,
  })
  console.log(`已办理下一单 ${order.id}（目标 ${order.targetBranches.join('+')}）`)

  // ---- 新试调 live-a（阀向1，a 支；legacy 风机帧真实下发）----
  clock.set(300)
  const ta = await service.issueTrial({ id: 'live-a', orderId: order.id, branches: ['a'], level: 3, valve: 1, seconds: 12, deviceTrialNo: 33, at: 300, actor: 'admin' })
  check('live-a 风机写命令经 legacy 帧被台架受理（writeAck.sequence>=1）', ta.writeAck?.ok === true && ta.writeAck.sequence >= 1,
    `fan seq=${ta.writeAck?.sequence} tick=${ta.writeAck?.tick}`)

  // 风机实际执行回报（独立工程时钟 t=304，发送后 4s，落在 [2,5]）
  const fanExecA = await reportViaBench('fan', { values: [3, 1, 2, 12], referenceAt: 304, receivedAt: 305, channel: 'setting' })
  console.log(`fan 执行回报已回读：boot=${fanExecA.readReply.boot} seq=${fanExecA.readReply.sequence} values=${JSON.stringify(fanExecA.readReply.values)}`)

  // u11 旧款盒：同意后保存/注入两轮原始片段（前/后），服务经 legacy read 实读
  const u11Pre = await reportViaBench('u11', { values: [235, 650, 1, 12], referenceAt: 297, receivedAt: 298, channel: 'capture' })
  console.log(`u11(legacy) 前片段实读：seq=${u11Pre.readReply.sequence} values=${JSON.stringify(u11Pre.readReply.values)}`)
  const u11Post = await reportViaBench('u11', { values: [233, 630, 1, -16], referenceAt: 310, receivedAt: 311, channel: 'capture' })
  console.log(`u11(legacy) 后片段实读：seq=${u11Post.readReply.sequence} values=${JSON.stringify(u11Post.readReply.values)}`)

  // 公共测点在 a 传播窗内回采到显著反向压力
  const pubA = await reportViaBench('duct-public', { values: [-11, 2, 3, 1], referenceAt: 308, receivedAt: 309, channel: 'pressure' })
  console.log(`duct-public  a 向新压力回采：seq=${pubA.readReply.sequence} values=${JSON.stringify(pubA.readReply.values)}`)

  // 新款盒 u12/u13 端上合成第 33 号摘要（真实 JSON 行收发）
  const u12a = await reportViaBench('u12', { values: [-14, 3, 5, 33], referenceAt: 312, receivedAt: 313, channel: 'summary' })
  const u13a = await reportViaBench('u13', { values: [-15, 5, 6, 33], referenceAt: 314, receivedAt: 315, channel: 'summary' })
  console.log(`modern 摘要轮 #33 实收：u12 seq=${u12a.readReply.sequence}；u13 seq=${u13a.readReply.sequence}`)

  // a 支 aggregate 仅 u12/u13 两户 -> 护栏拒绝出汇总（u11 是 raw  scope，不混入）
  await expectReject('GROUP_TOO_SMALL', () => service.queryAggregate({ queryId: 'q-live-a', at: 316, regionBranches: ['a'], trialId: 'live-a' }), 'live-a 的 a 支汇总仍不足 3 户，拒绝（结论走公共+raw）')

  // 断线重连：关闭 u11 连接后重新连接同一台架（连接关闭不复位），恢复设备保存的片段
  service.links.get('u11').close()
  const u11Device = topology.device('u11')
  const u11Reconnected = await connectDevice(u11Device, ports.u11)
  await service.attachLink('u11', u11Reconnected)
  const u11Recovered = await reportViaBench('u11', { values: [233, 628, 1, -15], referenceAt: 318, receivedAt: 330, channel: 'capture', source: 'recover' })
  check('断线重连后恢复 u11 本地片段（boot=2 seq=3，source=recover）',
    u11Recovered.ingested.row.boot === 2 && u11Recovered.ingested.row.sequence === 3 && u11Recovered.ingested.row.source === 'recover',
    `key=${u11Recovered.ingested.row.key}`)

  const rawLiveA = service.readRaw({ device: 'u11', trialId: 'live-a', technician: 'tech-wei', at: 331 })
  check('新同意下 tech-wei 可读取 live-a 的 u11 原始片段（含前/后/恢复共 3 条）', rawLiveA.fragments.length === 3,
    `returned=${rawLiveA.fragments.length} keys=${rawLiveA.fragments.map(f => f.key).join(',')}`)

  // ---- 新试调 live-b（阀向2，b 支；必须等 live-a 曲线结束）----
  clock.set(320)
  const activeAt320 = service.activeCurve(320)
  check('t=320 时 live-a 曲线已结束，单风机规则允许下发 live-b', !activeAt320 || activeAt320.trial.id !== 'live-a',
    activeAt320 ? `active=${activeAt320.trial.id} end=${activeAt320.end}` : 'no active curve')
  const tb = await service.issueTrial({ id: 'live-b', orderId: order.id, branches: ['b'], level: 3, valve: 2, seconds: 12, deviceTrialNo: 34, at: 320, actor: 'admin' })
  check('live-b 风机写命令被台架受理（阀向2）', tb.writeAck?.ok === true && tb.command.valve === 2, `fan seq=${tb.writeAck?.sequence}`)

  const fanExecB = await reportViaBench('fan', { values: [3, 2, 2, 12], referenceAt: 325, receivedAt: 326, channel: 'setting' })
  console.log(`fan 执行回报 b：seq=${fanExecB.readReply.sequence} values=${JSON.stringify(fanExecB.readReply.values)}`)
  const pubB = await reportViaBench('duct-public', { values: [-10, 2, 3, 2], referenceAt: 334, receivedAt: 335, channel: 'pressure' })
  console.log(`duct-public  b 向新压力回采：seq=${pubB.readReply.sequence} values=${JSON.stringify(pubB.readReply.values)}`)
  const u13b = await reportViaBench('u13', { values: [-15, 5, 6, 34], referenceAt: 340, receivedAt: 341, channel: 'summary' })
  const u14b = await reportViaBench('u14', { values: [-13, 3, 5, 34], referenceAt: 342, receivedAt: 343, channel: 'summary' })
  const u15b = await reportViaBench('u15', { values: [-10, 2, 5, 34], referenceAt: 344, receivedAt: 345, channel: 'summary' })
  console.log(`modern 摘要轮 #34 实收：u13 seq=${u13b.readReply.sequence}、u14 seq=${u14b.readReply.sequence}、u15 seq=${u15b.readReply.sequence}`)

  const qLiveB = service.queryAggregate({ queryId: 'q-live-b', at: 346, regionBranches: ['b'], trialId: 'live-b' })
  check('live-b 三户新同意汇总放行且只返回组级统计', qLiveB.decision === 'allow' && qLiveB.result.participantCount === 3 &&
    JSON.stringify(qLiveB.result).includes('meanDeltaPermille'), `mean=${qLiveB.result.meanDeltaPermille}‰`)
  check('汇总响应不含单户原始字段', !('deltaPermille' in qLiveB.result))

  // 执行区域/时段查询（管理员视角，不打开户内记录）
  const execA = service.execution('live-a')
  const execB = service.execution('live-b')
  check('管理员可查 live-a 实际生效（t=304，执行观测依据）与区域 a', execA.actualApply?.at === 304 && execA.region[0].branch === 'a',
    JSON.stringify(execA.actualApply))
  check('管理员可查 live-b 实际生效（t=325）与区域 b/阀向2', execB.actualApply?.at === 325 && execB.command.valve === 2)

  // ---------- 复算完整诊断并出报告 ----------
  const d2 = service.diagnose()
  const livePubA = d2.pressureFindings.filter(f => f.kind === 'public-pressure' && f.alignedTrialId === 'live-a')[0]
  const livePubB = d2.pressureFindings.filter(f => f.kind === 'public-pressure' && f.alignedTrialId === 'live-b')[0]
  check('联调 live-a 公共新证据显著反转并对齐（-11±2）', livePubA?.grade === 'reversal-confirmed' && livePubA.pa === -11 && livePubA.interval.hi < 0,
    `${livePubA?.key} ${livePubA?.pa}±${livePubA?.error} ${livePubA?.grade}`)
  check('联调 live-b 公共新证据显著反转并对齐（-10±2，补齐 b 的独立公共佐证）', livePubB?.grade === 'reversal-confirmed' && livePubB.pa === -10 && livePubB.interval.hi < 0,
    `${livePubB?.key} ${livePubB?.pa}±${livePubB?.error} ${livePubB?.grade}`)
  check('复算后 a、b 均有 live 公共佐证，维护范围收敛到共用公共段+分叉阀组',
    d2.verdict.liveRecheck.liveConfirmedA === true && d2.verdict.liveRecheck.liveConfirmedB === true)

  const md = renderMarkdown(d2)
  await writeFile(join(REPORTS_DIR, '联调诊断报告.md'), md, 'utf8')
  await writeFile(join(REPORTS_DIR, 'diagnosis.json'), JSON.stringify(d2, null, 2), 'utf8')
  console.log(`\n完整报告已写入 reports/联调诊断报告.md 与 reports/diagnosis.json`)

  // ---------- 清理台架 ----------
  service.closeLinks()
  for (const server of servers) await new Promise(resolve => server.close(resolve))

  const failed = checks.filter(c => !c.ok)
  console.log(`\n========== 联调自检：${checks.length - failed.length}/${checks.length} 通过 ==========`)
  if (failed.length) {
    console.error('失败项：', failed.map(f => f.name).join('；'))
    process.exitCode = 1
  } else {
    console.log('全部 invariant 通过。报告如下：\n')
    console.log(md)
  }
}

main().catch(err => {
  console.error('联调脚本异常：', err)
  process.exit(1)
})
