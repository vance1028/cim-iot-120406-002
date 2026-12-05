import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { startDevice } from '../bench/device.mjs'
import { loadSite, loadJson, DATA_DIR } from '../src/topology.mjs'
import { DiagnosticService, VirtualClock } from '../src/service.mjs'
import { refToTick } from '../src/clock.mjs'

// 真实 TCP 台架闭环：进程内启动 bench/device.mjs 的设备服务器，
// 服务经 legacy 20 字节帧 / modern JSON 行与它们收发，验证新同意->新试调->记录->诊断。

test('两类户内台架与风机台架联调：新同意驱动下一单并产出一轮记录', async () => {
  const topology = await loadSite(DATA_DIR)
  const shift = await loadJson(`${DATA_DIR}/shift.json`)
  const clock = new VirtualClock(300)
  const service = new DiagnosticService({ topology, shift, clock, shiftId: 'live-test' })

  const servers = []
  const ports = {}
  try {
    for (const device of topology.site.devices) {
      const server = await startDevice(device, 0)
      servers.push(server)
      ports[device.id] = server.address().port
    }
    await service.attachPorts(ports)
    for (const link of service.links.values()) await link.restart()

    const reportViaBench = async (deviceId, { values, referenceAt, channel }) => {
      const link = service.links.get(deviceId)
      const device = topology.device(deviceId)
      const tick = refToTick(referenceAt, device.clockOffset)
      await link.observe({ tick, values })
      const readReply = await link.read()
      return service.ingestObservation({
        device: deviceId, channel: channel ?? device.channel,
        sequence: readReply.sequence, boot: readReply.boot, tick: readReply.tick,
        values: readReply.values, referenceAt, receivedAt: referenceAt + 1,
      }, { source: 'live-test' })
    }

    // 新同意（u11 在历史 trial-a 撤回之后重新授权新一轮 raw）
    service.submitConsent({ id: 'lt-u11-raw', participant: 'u11', scope: 'raw', trialId: 'lt-a', technician: 'tech-wei', at: 296, validFrom: 296, validTo: 360 })
    for (const id of ['u13', 'u14', 'u15']) {
      service.submitConsent({ id: `lt-${id}-agg-b`, participant: id, scope: 'aggregate', trialId: 'lt-b', at: 318, validFrom: 318, validTo: 400 })
    }
    service.createOrder({ id: 'WO-LT', title: '联调测试工单', targetBranches: ['a', 'b'], at: 300 })

    // 轮 A：legacy 风机真实写帧
    const ta = await service.issueTrial({ id: 'lt-a', orderId: 'WO-LT', branches: ['a'], at: 300, seconds: 12, deviceTrialNo: 71 })
    assert.equal(ta.writeAck.ok, true)
    assert.equal(ta.writeAck.values[0], 3)
    assert.equal(ta.writeAck.values[1], 1)

    await reportViaBench('fan', { values: [3, 1, 2, 12], referenceAt: 304, channel: 'setting' })
    const u11pre = await reportViaBench('u11', { values: [235, 650, 1, 12], referenceAt: 305, channel: 'capture' })
    const u11post = await reportViaBench('u11', { values: [233, 630, 1, -16], referenceAt: 310, channel: 'capture' })
    await reportViaBench('duct-public', { values: [-11, 2, 3, 1], referenceAt: 308, channel: 'pressure' })
    await reportViaBench('u13', { values: [-15, 5, 6, 71], referenceAt: 314, channel: 'summary' })

    // legacy 盒原始片段仅指定技师按本轮读取
    const raw = service.readRaw({ device: 'u11', trialId: 'lt-a', technician: 'tech-wei' })
    assert.equal(raw.fragments.length, 2)
    assert.deepEqual(raw.fragments.map(f => f.pressurePaCalibrated), [7.5, -10])
    assert.equal(u11post.row.sequence, 2)
    assert.equal(u11pre.row.boot, 2)

    // 轮 B：单风机规则下时间错开后下发阀向2
    const tb = await service.issueTrial({ id: 'lt-b', orderId: 'WO-LT', branches: ['b'], at: 320, seconds: 12, deviceTrialNo: 72 })
    assert.equal(tb.command.valve, 2)
    await reportViaBench('fan', { values: [3, 2, 2, 12], referenceAt: 325, channel: 'setting' })
    await reportViaBench('duct-public', { values: [-10, 2, 3, 2], referenceAt: 334, channel: 'pressure' })
    await reportViaBench('u13', { values: [-15, 5, 6, 72], referenceAt: 340, channel: 'summary' })
    await reportViaBench('u14', { values: [-13, 3, 5, 72], referenceAt: 342, channel: 'summary' })
    await reportViaBench('u15', { values: [-10, 2, 5, 72], referenceAt: 344, channel: 'summary' })

    const q = service.queryAggregate({ queryId: 'lt-q-b', at: 346, regionBranches: ['b'], trialId: 'lt-b' })
    assert.equal(q.result.participantCount, 3)
    assert.equal(q.result.meanDeltaPermille, -12.67)

    const d = service.diagnose()
    const liveApub = d.pressureFindings.find(f => f.alignedTrialId === 'lt-a' && f.kind === 'public-pressure')
    const liveBpub = d.pressureFindings.find(f => f.alignedTrialId === 'lt-b' && f.kind === 'public-pressure')
    assert.equal(liveApub.grade, 'reversal-confirmed')
    assert.equal(liveBpub.grade, 'reversal-confirmed')
    assert.equal(d.trials.find(t => t.id === 'lt-a').apply.at, 304)
    assert.equal(d.trials.find(t => t.id === 'lt-b').apply.at, 325)
    assert.equal(d.verdict.liveRecheck.liveConfirmedA, true)
    assert.equal(d.verdict.liveRecheck.liveConfirmedB, true)

    // 同一时刻重复下发被单曲线规则拒绝
    await assert.rejects(
      service.issueTrial({ id: 'lt-conflict', branches: ['a'], at: 321, seconds: 12 }),
      err => err.code === 'ACTIVE_TRIAL',
    )
  } finally {
    service.closeLinks()
    for (const server of servers) {
      server.close()
      await once(server, 'close')
    }
  }
})
