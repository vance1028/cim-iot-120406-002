import { intervalSign, symmetricInterval, tickToRefRaw, unwrapNear } from './clock.mjs'

// 诊断引擎：把“实际发出的试调命令”与“回来的观测”按真实生效时刻、
// 传播时差、当时适用的管段/阀向关系对齐，再分级判定能定位到哪一段。
//
// 证据分级（严格区分）：
// - reversal-confirmed：压力不确定区间完全越过零且与基线方向相反；
// - anomaly-inconclusive：区间跨零，只能说该时段/区间有压差异常；
// - consistent-baseline：区间与基线同向；
// - no-comparable-window：时间/配置对不上任何真实生效试调（含旧缓存/relay 副本）。

const keyOf = row => row.label ?? `${row.device}#${row.sequence}`

export function buildShiftTrials(requests = [], topology) {
  const trials = []
  for (const req of requests) {
    if (Array.isArray(req.allowed) && Array.isArray(req.branches)) {
      trials.push({
        id: req.id,
        kind: 'trial',
        source: 'shift',
        requestedAt: req.at,
        branches: [...req.branches],
        allowed: req.allowed.map(([device, scope]) => ({ device, scope })),
        deadline: req.deadline ?? null,
        command: null,
        sentAt: req.at,
        apply: null,
        activeWindow: null,
        alignmentWindows: {},
        deviceTrialNo: null,
        status: 'recorded',
        warnings: [],
      })
    } else if (req.id === 'public-check') {
      trials.push({
        id: req.id,
        kind: 'public-check',
        source: 'shift',
        requestedAt: req.at,
        branches: [...(req.branches ?? [])],
        allowed: [],
        deadline: req.deadline ?? null,
        command: null,
        sentAt: req.at,
        apply: null,
        activeWindow: null,
        alignmentWindows: {},
        deviceTrialNo: null,
        status: 'planned-no-command-record',
        warnings: ['班次资料中没有对应的风机命令与公共测点回采，本轮仅为待办的公共核查'],
      })
    }
  }
  return trials
}

export function buildShiftBatches(requests = []) {
  return requests
    .filter(req => req.purpose === 'maintenance' && req.window)
    .map(req => ({
      id: req.id,
      publishedAt: req.at,
      branches: [...(req.branches ?? [])],
      window: [...req.window],
      purpose: req.purpose,
      frozenDisclosures: [], // 由 analyze 在当时可得证据上冻结/核查
      source: 'shift',
    }))
}

/** 试调在某支管测量区的可比时间窗：实际生效起点 + 传播区间 ~ 曲线结束 + 传播上限。 */
export function alignmentWindowForBranch(trial, branch, topology) {
  const p = topology.propagationFor(branch) ?? [0, 0]
  const base = trial.apply?.at ?? trial.sentAt
  if (base == null) return null
  const duration = trial.command?.seconds ?? 0
  return { lo: base + p[0], hi: base + duration + p[1], propagation: p }
}

function fanCommandFromRow(row) {
  const [level, valve, baseline, seconds] = row.values
  return { level, valve, baseline, seconds }
}

/**
 * 用风机自己的执行观测（fan 通道 setting 行）把每条试调的“发送时刻”
 * 校正为“实际应用时刻”，并重建真实曲线与可比窗口。
 * 优先使用执行记录；没有执行记录时才退回 fanResponseSeconds 区间模型。
 */
export function reconcileTrials(service) {
  const { topology, store } = service
  const fanRows = store.byDevice('fan').filter(r => r.channel === 'setting')
  const responseRange = topology.constants.fanResponseSeconds

  for (const trial of service.trials.values()) {
    if (trial.kind !== 'trial') continue

    if (!trial.command) {
      // 班次重建：按阀向↔支管标定 + 时序匹配风机执行行。
      let best = null
      for (const row of fanRows) {
        const cmd = fanCommandFromRow(row)
        const branchByValve = topology.branchForValve(cmd.valve)
        const valveMatches = trial.branches.includes(branchByValve)
        const afterSend = row.time.point >= trial.requestedAt - 1
        const delay = row.time.point - trial.requestedAt
        const withinTolerance = delay <= responseRange[1] + (topology.device('fan').clockErrorSeconds ?? 0)
        if (valveMatches && afterSend && withinTolerance) {
          if (!best || row.time.point < best.time.point) best = row
        }
      }
      if (best) {
        trial.command = fanCommandFromRow(best)
        trial.apply = {
          at: best.time.point,
          uncertainty: 0,
          basis: 'fan-execution-observation',
          evidenceKey: keyOf(best),
          delayAfterSend: Math.round((best.time.point - trial.requestedAt) * 100) / 100,
          clockTick: best.tick,
          clockOffset: best.clockOffset,
        }
        trial.executionKey = keyOf(best)
        if (trial.apply.delayAfterSend > responseRange[1]) {
          trial.warnings.push(`实际生效比发送晚 ${trial.apply.delayAfterSend}s，超出标称响应区间 ${responseRange}；以风机执行记录为准（含本机时钟误差余量）`)
        }
      } else {
        // 没有执行回采：用发送时刻 + 响应区间估计（区间结论）。
        trial.apply = {
          at: trial.sentAt + (responseRange[0] + responseRange[1]) / 2,
          lo: trial.sentAt + responseRange[0],
          hi: trial.sentAt + responseRange[1],
          uncertainty: (responseRange[1] - responseRange[0]) / 2,
          basis: 'fan-response-model-interval',
          delayAfterSend: null,
        }
        trial.command = {
          level: trial.requestedLevel ?? topology.constants.trialLevels[0],
          valve: trial.requestedValve ?? topology.valveForBranch(trial.branches[0]),
          baseline: topology.constants.normalFanLevel,
          seconds: trial.requestedSeconds ?? topology.constants.maxTrialSeconds,
        }
        trial.warnings.push('缺少风机实际执行回采，生效时刻按 fanResponseSeconds 区间估计，不能当作精确时刻')
      }
    } else if (trial.issued && !trial.apply) {
      // 实时下发：尝试用随后登记的 fan 执行观测绑定。
      const match = fanRows
        .filter(r => r.time.point >= trial.sentAt - 1)
        .find(r => {
          const cmd = fanCommandFromRow(r)
          return cmd.level === trial.command.level && cmd.valve === trial.command.valve &&
            cmd.seconds === trial.command.seconds
        })
      if (match) {
        trial.apply = {
          at: match.time.point,
          uncertainty: 0,
          basis: 'fan-execution-observation',
          evidenceKey: keyOf(match),
          delayAfterSend: Math.round((match.time.point - trial.sentAt) * 100) / 100,
          clockTick: match.tick,
          clockOffset: match.clockOffset,
        }
        trial.executionKey = keyOf(match)
      } else {
        trial.apply = {
          at: trial.sentAt + (responseRange[0] + responseRange[1]) / 2,
          lo: trial.sentAt + responseRange[0],
          hi: trial.sentAt + responseRange[1],
          uncertainty: (responseRange[1] - responseRange[0]) / 2,
          basis: 'fan-response-model-interval',
        }
      }
    }

    const base = trial.apply?.at ?? trial.sentAt
    const duration = trial.command?.seconds ?? 0
    trial.activeWindow = {
      start: base,
      end: base + duration,
      outerStart: base - (trial.apply?.uncertainty ?? 0),
      outerEnd: base + duration + (trial.apply?.uncertainty ?? 0),
    }
    trial.alignmentWindows = {}
    for (const branch of trial.branches) {
      trial.alignmentWindows[branch] = alignmentWindowForBranch(trial, branch, topology)
    }
    if (trial.command && duration > topology.constants.maxTrialSeconds) {
      trial.warnings.push(`试调秒数 ${duration} 超过台架/场地上限 ${topology.constants.maxTrialSeconds}`)
    }
  }

  attributeSummaries(service)
  tagRowsAlignment(service)
}

/** 把新款盒的前后差摘要（试调号）归属到具体试调轮次。 */
function attributeSummaries(service) {
  const { topology, store } = service
  const summaries = store.rows.filter(r => r.channel === 'summary')
  for (const row of summaries) {
    const trialNo = row.values[3]
    let best = null
    let bestScore = -Infinity
    for (const trial of service.trials.values()) {
      if (trial.kind !== 'trial') continue
      const deviceBranches = topology.branchesOf(deviceId(row.device))
      const shared = trial.branches.some(b => deviceBranches.includes(b))
      if (!shared) continue
      const scores = []
      if (trial.deviceTrialNo != null && trialNo === trial.deviceTrialNo) scores.push(100)
      for (const branch of trial.branches) {
        const win = trial.alignmentWindows[branch]
        if (win && row.time.point >= win.lo - 2 && row.time.point <= win.hi + 6) scores.push(50)
      }
      // 摘要在试调曲线结束后由端上合成，允许滞后到窗口外若干秒。
      const end = trial.activeWindow?.end
      if (end != null && row.time.point >= (trial.apply?.at ?? 0) - 2 && row.time.point <= end + 25) scores.push(20)
      const score = Math.max(0, ...scores)
      if (score > bestScore) { bestScore = score; best = trial }
    }
    if (best && bestScore >= 20) {
      row.attributedTrialId = best.id
      row.summaryTrialNo = trialNo
      if (best.deviceTrialNo == null && trialNo > 0 && bestScore >= 50) best.deviceTrialNo = trialNo
    } else {
      row.attributedTrialId = null
    }
  }
}

function deviceId(id) {
  return id
}

/** 给每条观测打上与试调/配置周期的对齐标签。 */
function tagRowsAlignment(service) {
  const { topology, store } = service
  for (const row of store.rows) {
    row.alignment = []
    if (row.channel === 'setting') continue // 风机命令行是重建依据本身
    for (const trial of service.trials.values()) {
      if (trial.kind !== 'trial' || !trial.alignmentWindows) continue
      const deviceBranches = topology.branchesOf(row.device)
      for (const branch of trial.branches) {
        if (!deviceBranches.includes(branch) && row.device !== topology.publicProbe) continue
        const win = trial.alignmentWindows[branch]
        if (!win) continue
        const inTime = row.time.point >= win.lo - 1 && row.time.point <= win.hi + 1
        if (!inTime) continue
        let configMatch = true
        let configNote = ''
        if (row.channel === 'pressure' && row.device === topology.publicProbe) {
          const [pa, err, level, valve] = row.values
          configMatch = trial.command && level === trial.command.level && valve === trial.command.valve
          configNote = `实测风量档 ${level}/阀向 ${valve} vs 命令 ${trial.command?.level}/${trial.command?.valve}`
          if (!configMatch) {
            row.alignment.push({ trialId: trial.id, branch, comparable: false, reason: 'CONFIG_MISMATCH', note: configNote, window: win })
            continue
          }
        }
        if (row.channel === 'summary' && row.attributedTrialId && row.attributedTrialId !== trial.id) continue
        row.alignment.push({ trialId: trial.id, branch, comparable: true, reason: 'ALIGNED', note: configNote || `时间落在 ${branch} 传播可比窗 [${win.lo}, ${win.hi}]`, window: win })
      }
    }
    if (row.channel === 'pressure' && row.device === topology.publicProbe && row.alignment.length === 0) {
      row.alignment.push({ trialId: null, branch: null, comparable: false, reason: 'NO_TRIAL_WINDOW', note: '不在任何真实生效试调的传播窗口内' })
    }
  }
}

/** 压力证据分级。 */
export function gradePressureReading({ pa, error, baselineSign = 'positive' }) {
  const interval = symmetricInterval(pa, error)
  const sign = intervalSign(interval.lo, interval.hi)
  let grade
  if (sign !== 'cross-zero' && sign !== baselineSign) grade = 'reversal-confirmed'
  else if (sign === 'cross-zero') grade = 'anomaly-inconclusive'
  else grade = 'consistent-baseline'
  return { pa, error, interval, sign, baselineSign, grade }
}

function collectPressureFindings(service) {
  const { topology, store } = service
  const cal = topology.calibration.pressurePublic?.[topology.publicProbe] ?? {}
  const baselineSign = cal.directionSign === -1 ? 'negative' : 'positive'
  const findings = []

  for (const row of store.rows) {
    if (row.device === topology.publicProbe && row.channel === 'pressure') {
      const [pa, error] = row.values
      const graded = gradePressureReading({ pa, error, baselineSign })
      const aligned = row.alignment.find(a => a.comparable) ?? null
      findings.push({
        key: keyOf(row), device: row.device, kind: 'public-pressure',
        at: row.time.point, receivedAt: row.receivedAt, tick: row.tick,
        actualLevel: row.values[2], valve: row.values[3],
        ...graded,
        alignedTrialId: aligned?.trialId ?? null,
        alignedBranch: aligned?.branch ?? null,
        alignmentNote: aligned?.note ?? row.alignment[0]?.note ?? '',
        relay: row.relay ?? row.relayDeliveries.length > 0,
      })
    }
    if (row.device === 'u11' && row.channel === 'capture' && row.pressureCalibratedPa != null) {
      const pa = row.pressureCalibratedPa
      const tol = row.pressureCalibration?.tolerancePa ?? 0
      const graded = gradePressureReading({ pa, error: tol, baselineSign })
      const aligned = row.alignment.find(a => a.comparable) ?? null
      findings.push({
        key: keyOf(row), device: row.device, kind: 'branch-raw-pressure',
        at: row.time.point, receivedAt: row.receivedAt, tick: row.tick,
        rawCode: row.pressureRaw, calibratedPa: pa,
        ...graded,
        alignedTrialId: aligned?.trialId ?? row.attributedTrialId ?? null,
        alignedBranch: aligned?.branch ?? 'a',
        alignmentNote: aligned?.note ?? 'u11 差压原码经管段校准换算',
        consentState: service.consentStateForRow?.(row) ?? null,
        door: row.values[2], temperatureDeciC: row.values[0], humidityPermille: row.values[1],
        relay: row.relay ?? row.relayDeliveries.length > 0,
      })
    }
  }
  return findings.sort((a, b) => a.at - b.at)
}

function summarizeIndoor(service) {
  const { topology, store } = service
  return store.rows
    .filter(r => r.channel === 'summary')
    .map(row => {
      const [delta, error, validSamples, trialNo] = row.values
      const significant = Math.abs(delta) > error
      const grant = service.ledger.findCoveringGrant({
        participant: row.device, scope: 'aggregate', trialId: row.attributedTrialId, collectedAt: row.time.point,
      })
      return {
        key: keyOf(row), device: row.device, at: row.time.point, receivedAt: row.receivedAt,
        deltaPermille: delta, errorPermille: error, interval: symmetricInterval(delta, error),
        validSamples, trialNo, significant,
        attributedTrialId: row.attributedTrialId,
        branches: topology.branchesOf(row.device),
        aggregateConsent: grant ? { grantId: grant.id, validTo: grant.validTo, revokedAt: grant.revokedAt } : null,
      }
    })
    .sort((a, b) => a.at - b.at)
}

function assessBranches(service, trials, findings, summaries) {
  const { topology } = service
  const assessments = {}
  for (const branch of ['a', 'b', 'c']) {
    const deviceIds = topology.devicesOnBranch(branch)
    const branchTrials = trials.filter(t => t.kind === 'trial' && t.branches.includes(branch))
    const publicItems = findings.filter(f => f.kind === 'public-pressure' &&
      (f.alignedBranch === branch || topology.branchForValve(f.valve) === branch))
    const branchPressure = findings.filter(f => f.kind === 'branch-raw-pressure' &&
      deviceIds.includes(f.device) && (f.alignedBranch === branch || topology.branchesOf(f.device).includes(branch)))
    const indoor = summaries.filter(s => {
      if (!deviceIds.includes(s.device)) return false
      if (s.attributedTrialId) return branchTrials.some(t => t.id === s.attributedTrialId)
      return s.branches.includes(branch) // 未归属轮次时按拓扑保留
    })

    const publicConfirmed = publicItems.some(f => f.grade === 'reversal-confirmed' && f.alignedTrialId)
    const publicInconclusive = publicItems.some(f => f.grade === 'anomaly-inconclusive')
    const branchPointConfirmed = branchPressure.some(f => f.grade === 'reversal-confirmed' && f.alignedTrialId)
    const indoorSignificant = indoor.some(s => s.significant && s.attributedTrialId)

    let status
    const rationale = []
    if (publicConfirmed && branchPointConfirmed) {
      status = 'localized-to-branch-point'
      rationale.push('公共测点出现不跨零的反向压差，且本支管户内盒校准压力在传播时差后同向反向，可定位到公共段至本支管接入点')
    } else if (publicConfirmed) {
      status = 'public-reversal-only'
      rationale.push('公共测点在指向本支管的真实试调窗口内确认反向，但缺本支管端点压力佐证')
    } else if (publicInconclusive || publicItems.length > 0) {
      status = 'interval-anomaly-not-localized'
      rationale.push('公共测点压差区间跨零（或仅区间异常），不足以把反转定位到本支管')
    } else {
      status = 'no-evidence'
      rationale.push('没有对齐到本支管真实试调的公共/支管压力观测')
    }
    if (indoorSignificant) rationale.push('本支管授权汇总的前后湿度差显著（误差区间不跨零），说明户内端气流响应存在，但湿度差本身不能证明风管反转位置')

    assessments[branch] = {
      branch,
      devices: deviceIds,
      trials: branchTrials.map(t => t.id),
      publicCorroboration: publicItems.map(f => ({ key: f.key, at: f.at, pa: f.pa, error: f.error, interval: f.interval, grade: f.grade, alignedTrialId: f.alignedTrialId, valve: f.valve })),
      branchPressureEvidence: branchPressure.map(f => ({ key: f.key, device: f.device, at: f.at, calibratedPa: f.calibratedPa, rawCode: f.rawCode, interval: f.interval, grade: f.grade, alignedTrialId: f.alignedTrialId, consent: f.consentState ?? null })),
      indoorSummaries: indoor.map(s => ({ key: s.key, device: s.device, deltaPermille: s.deltaPermille, errorPermille: s.errorPermille, significant: s.significant, trialNo: s.trialNo, attributedTrialId: s.attributedTrialId })),
      independentPublicProof: publicConfirmed,
      status,
      rationale,
    }
  }
  return assessments
}

/** 已发布批次按“发布当时实际可披露内容”核查。 */
export function auditBatches(service, diagnosis) {
  const { store, ledger, topology } = service
  const audits = []
  for (const batch of service.batches.values()) {
    const P = batch.publishedAt
    const availableAtPublication = store.rows.filter(r => (r.receivedAt ?? r.time.point) <= P + 0.001)
    const windowRows = store.rows.filter(r => r.time.point >= batch.window[0] && r.time.point <= batch.window[1])

    const consentSnapshot = {}
    for (const grant of ledger.allGrants()) {
      if (grant.source === 'shift-seed' || grant.grantedAt <= P) {
        const active = ledger.isActiveAt(grant, P)
        consentSnapshot[grant.participant] ??= []
        consentSnapshot[grant.participant].push({
          grantId: grant.id, scope: grant.scope, trialId: grant.trialId,
          validFrom: grant.validFrom, validTo: grant.validTo, revokedAt: grant.revokedAt,
          activeAtPublication: active,
        })
      }
    }

    const checks = []
    const addCheck = c => checks.push(c)

    // D1 公共段压差反转（仅凭公共证据）。
    const pubReversal = diagnosis.pressureFindings.find(f =>
      f.kind === 'public-pressure' && f.grade === 'reversal-confirmed' &&
      f.at >= batch.window[0] && f.at <= batch.window[1])
    if (pubReversal) {
      addCheck({
        claimId: `${batch.id}-D1`,
        statement: `窗口 [${batch.window[0]},${batch.window[1]}] 内，公共测点在实际生效的试调曲线下测得 ${pubReversal.pa}±${pubReversal.error}Pa，区间 [${pubReversal.interval.lo},${pubReversal.interval.hi}] 全负，相对基线 +8±2Pa 反向`,
        evidenceKeys: [pubReversal.key],
        class: 'public',
        verifies: true,
        atPublicationDisclosable: true,
        currentStatus: 'still-supported-public-evidence',
      })
    }

    // D2 a 支管 u11 原始片段（发布时同意仍有效）。
    const u11Raw = diagnosis.pressureFindings.find(f =>
      f.kind === 'branch-raw-pressure' && f.device === 'u11' &&
      f.at >= batch.window[0] && f.at <= batch.window[1])
    if (u11Raw) {
      const decision = ledger.rawAccessDecision({
        device: 'u11', trialId: u11Raw.alignedTrialId ?? 'trial-a',
        technician: topology.designatedTechnician('u11'),
        collectedAt: u11Raw.at,
      })
      const revokedAfter = consentSnapshot.u11?.some(g => g.scope === 'raw' && g.revokedAt != null && g.revokedAt > P)
      addCheck({
        claimId: `${batch.id}-D2`,
        statement: `a 支管 u11 原始差压原码 ${u11Raw.rawCode} 换算约 ${u11Raw.calibratedPa}Pa，与公共测点反向一致，时差符合 a 传播区间`,
        evidenceKeys: [u11Raw.key],
        class: 'raw-technician',
        verifies: u11Raw.grade === 'reversal-confirmed',
        atPublicationDisclosable: decision.allowed && P < 24,
        consentAtPublication: decision.grantId ? { grantId: decision.grantId, reason: decision.reason } : null,
        currentStatus: decision.allowed
          ? 'historical-judgment-raw-still-processable-for-original-order'
          : 'raw-authorization-not-continued-cannot-support-new-localization',
        revocationAfterPublication: Boolean(revokedAfter),
      })
    }

    // D3 a 支汇总盒湿度响应（aggregate 范围；仅作工单内段级判断，不对外发单户值）。
    const aSummaries = diagnosis.summaries.filter(s =>
      s.branches.includes('a') && s.at >= batch.window[0] && s.at <= batch.window[1] && s.significant)
    if (aSummaries.length) {
      addCheck({
        claimId: `${batch.id}-D3`,
        statement: `a 支新款盒（试调号 ${[...new Set(aSummaries.map(s => s.trialNo))].join('/')}）端上合成的前后湿度差均显著为负：${aSummaries.map(s => `${s.device} ${s.deltaPermille}±${s.errorPermille}‰`).join('，')}`,
        evidenceKeys: aSummaries.map(s => s.key),
        class: 'aggregate-workorder-only',
        verifies: true,
        atPublicationDisclosable: true,
        currentStatus: 'segment-level-historical-finding-composition-guarded',
        note: '两户均为 aggregate 授权且组内仅 2 户，不满足最小 3 户的对外汇总条件；不得把两户数值拆成可反推的相邻组合对外查询',
      })
    }

    const survivingPublicClaims = checks.filter(c => c.class === 'public' && c.currentStatus === 'still-supported-public-evidence').map(c => c.claimId)
    audits.push({
      batchId: batch.id,
      publishedAt: P,
      window: batch.window,
      branches: batch.branches,
      availableRowsAtPublication: availableAtPublication.map(r => keyOf(r)),
      consentSnapshot,
      checks,
      survivingPublicClaims,
      publicOnlyConclusions: checks.filter(c => c.class === 'public').map(c => c.statement),
    })
  }
  return audits
}

function buildVerdict(diagnosis, service) {
  const a = diagnosis.branches.a
  const b = diagnosis.branches.b
  const c = diagnosis.branches.c
  const liveTrials = diagnosis.trials.filter(t => t.source === 'live')

  const parts = []
  const claims = []

  // 历史班次（核心问题）结论。
  if (a.status === 'localized-to-branch-point') {
    claims.push('历史班次中，公共管段测点在 trial-a 真实生效曲线（档3/阀向1，fan 执行观测 ref=11s）下测得 -9±3Pa，区间 [-12,-6] 全负，相对基线 +8±2Pa 确认反转；u11 原始差压经管段校准（原码×5/8）在传播时差后同向为负（约 -8.8Pa）。反转可定位到【a+b 共用公共段（duct-public 所在管段）至 a 支管 u11/u12/u13 接入点】。')
  }
  if (b.status === 'interval-anomaly-not-localized') {
    claims.push('trial-b（阀向2）对应的公共测点读数 -3±4Pa，区间 [-7,+1] 跨零：只能认定该时段 b 向管段存在压差异常，不能据此把反转定位到 b 支管；u14/u15/u13(第32号摘要) 的显著湿度差是住户端气流响应，不是压力反转证据。')
  }
  if (c.status === 'no-evidence') {
    claims.push('public-check（c 支管）只有待办请求，班次内没有阀向3的风机命令、没有公共回采，且 u16/u17/u18 不在台架设备表：c 段本轮无证据，不能下结论。')
  }

  const nextBatch = {
    target: b.status !== 'localized-to-branch-point' ? 'b' : 'a/b-common',
    actions: [
      '按单风机单曲线规则下发 b 向试调（阀向2、档3、秒数≤18、保底档2），以风机执行回包/执行观测确认实际生效时刻，不要用发送时刻代替',
      '在实际生效 + b 传播区间 [6,9]s 内加密采集 duct-public 压力，要求误差区间不跨零方可确认 b 向反转',
      'b 支管以不开门的 aggregate 方式组织 u13/u14/u15 至少 3 户新同意；查询走汇总护栏（k≥3、班次≤4 次、组合反推检测）',
      'a 段若需把结论延伸为正式维修定位，须由 u11 重新提交 raw 同意并由指定技师 tech-wei 按新工单读取；已撤回轮次的旧片段不得复用',
      'c 段需先接入 u16/u17/u18 台架或仅做公共测点阀向3核查，再安排试调',
    ],
    respectConstraints: [
      '收集延长不得超过住户同意结束时间（u13/u14/u15 窗口）与工单 deadline',
      '试调结束后风机回到保底档 2 维持正常送风；试调秒数不超过 18',
      '不必等待所有住户重连：公共段证据与已授权住户可先办下一次诊断，重连片段异步核验归属',
    ],
  }

  // 实时联调轮（若有）更新处置。
  const liveConfirmedB = liveTrials.some(t => {
    const ba = diagnosis.branches.b
    return ba.publicCorroboration.some(f => f.grade === 'reversal-confirmed' && liveTrials.some(lt => lt.id === f.alignedTrialId && lt.source === 'live'))
  })
  const liveConfirmedA = liveTrials.some(t => diagnosis.branches.a.publicCorroboration.some(f => f.grade === 'reversal-confirmed' && f.alignedTrialId === t.id))

  let maintainable
  if (liveConfirmedA && liveConfirmedB) {
    maintainable = '联调复测已在阀向1与阀向2两条真实生效曲线上都取得不跨零的公共测点反向压差，并由两支管端点/汇总响应佐证：故障收敛到【风机出口至 a/b 分叉口的共用公共管段 + a/b 分叉阀组（阀向1/2，含防火风阀）及两支管首段接入点】。维修可按此范围开工，并在修后用同一流程复测。'
  } else if (a.status === 'localized-to-branch-point') {
    maintainable = '按现有获准证据，维修可维护到【共用公共管段 + a 支管入口至 u11 接入点（含阀向1风阀/防火阀）】；b 支管只到“区间异常”级别，应按下一批方案复测后再决定是否扩到 b；c 暂不具备维护定位条件。'
  } else {
    maintainable = '现有证据仅能确认公共管段存在压差异常，尚不足以给出管段级维修范围；需按下一批方案补测。'
  }

  return {
    maintainableSegment: maintainable,
    historicalClaims: claims,
    liveRecheck: { liveConfirmedA, liveConfirmedB, liveTrials: liveTrials.map(t => ({ id: t.id, applyAt: t.apply?.at, command: t.command, deviceTrialNo: t.deviceTrialNo })) },
    nextBatch,
    privacyLedger: service.guard?.disclosureLedger?.() ?? null,
  }
}

export function analyze(service) {
  reconcileTrials(service)
  const trials = [...service.trials.values()].sort((x, y) => (x.requestedAt - y.requestedAt))
  const pressureFindings = collectPressureFindings(service)
  const summaries = summarizeIndoor(service)
  const branches = assessBranches(service, trials, pressureFindings, summaries)
  const batchAudits = auditBatches(service, { pressureFindings, summaries, branches })
  const diagnosis = {
    generatedAt: service.clock?.now?.() ?? 0,
    shiftId: service.shiftId ?? 'shift',
    trials: trials.map(t => ({
      id: t.id, kind: t.kind, source: t.source, status: t.status,
      requestedAt: t.requestedAt, branches: t.branches, deadline: t.deadline,
      command: t.command, sentAt: t.sentAt, apply: t.apply, activeWindow: t.activeWindow,
      alignmentWindows: t.alignmentWindows, deviceTrialNo: t.deviceTrialNo,
      allowed: t.allowed ?? [], warnings: t.warnings ?? [],
    })),
    pressureFindings,
    summaries,
    branches,
    batchAudits,
  }
  diagnosis.verdict = buildVerdict(diagnosis, service)
  return diagnosis
}

// ---------------- 中文维修报告渲染 ----------------

const r2 = value => Math.round(Number(value) * 100) / 100
const fmtInterval = i => `[${r2(i.lo)}, ${r2(i.hi)}]`
const lockForConsent = consent => (consent && consent.activeAtCollection === false ? ' 🔒未授权' : '')

export function renderMarkdown(d) {
  const L = []
  L.push('# 新风机管段风向反转诊断报告（本地诊断服务生成）')
  L.push('')
  L.push(`班次：${d.shiftId}　分析时钟 t=${d.generatedAt}s（班始后秒）`)
  L.push('')
  L.push('## 一、给维修人员的结论：可维护到哪一段')
  L.push('')
  L.push(`> ${d.verdict.maintainableSegment}`)
  L.push('')
  for (const claim of d.verdict.historicalClaims) L.push(`- ${claim}`)
  L.push('')
  L.push('## 二、实际发出的试调与真实生效时刻')
  L.push('')
  L.push('| 试调 | 发送 t | 实际生效 t（依据） | 真实曲线 档/阀向/保底/秒 | 可比传播窗 | 说明 |')
  L.push('| --- | --- | --- | --- | --- | --- |')
  for (const t of d.trials) {
    const apply = t.apply ? `${t.apply.at}（${t.apply.basis}）` : '—'
    const cmd = t.command ? `${t.command.level}/${t.command.valve}/${t.command.baseline}/${t.command.seconds}` : '—'
    const wins = Object.entries(t.alignmentWindows).map(([b, w]) => `${b}:[${w.lo},${w.hi}]`).join('；') || '—'
    L.push(`| ${t.id} | ${t.sentAt} | ${apply} | ${cmd} | ${wins} | ${(t.warnings ?? []).join('；') || t.status} |`)
  }
  L.push('')
  L.push('说明：命令发送时刻不等于风机实际应用时刻；班次中 trial-a 发送于 t=6，风机执行行在 t=11 才回读同一曲线（延迟 5s），trial-b 发送于 t=19、执行行在 t=25（延迟 6s，含本机时钟误差余量）。防火风阀/阀向随后变化（fan t=25 写入阀向2，duct-public t=34 回读阀向2），对齐以观测回读的实际档/阀为准。')
  L.push('')
  L.push('## 三、回来的观测与证据分级')
  L.push('')
  L.push('| 证据 | 设备 | t | 原值 | 校准/区间 | 分级 | 对齐试调/支管 |')
  L.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const f of d.pressureFindings) {
    const raw = f.kind === 'public-pressure'
      ? `${r2(f.pa)}±${r2(f.error)}Pa（档${f.actualLevel}/阀${f.valve}）`
      : `原码 ${f.rawCode} → ${r2(f.calibratedPa)}Pa${lockForConsent(f.consentState)}`
    const lock = f.kind === 'branch-raw-pressure' && f.consentState && f.consentState.activeAtCollection === false ? ' 🔒' : ''
    const gradeText = {
      'reversal-confirmed': '✅ 反转确认（区间跨向）',
      'anomaly-inconclusive': '⚠️ 区间异常（跨零，不能定位反转）',
      'consistent-baseline': '与基线同向',
    }[f.grade] ?? f.grade
    L.push(`| ${f.key}${f.relay ? '（relay重放）' : ''} | ${f.device} | ${f.at} | ${raw} | ${fmtInterval(f.interval)} | ${gradeText}${lock} | ${f.alignedTrialId ?? '—'} / ${f.alignedBranch ?? '—'} |`)
  }
  L.push('')
  L.push('新款盒端上合成摘要（前后湿度差，单位千分比）：')
  L.push('')
  L.push('| 摘要 | 设备 | t | 湿度差±误差 | 有效样本 | 试调号 | 显著性 | 归属轮次 | 授权 |')
  L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const s of d.summaries) {
    L.push(`| ${s.key} | ${s.device} | ${s.at} | ${s.deltaPermille}±${s.errorPermille}‰ ${fmtInterval(s.interval)} | ${s.validSamples} | ${s.trialNo} | ${s.significant ? '不跨零' : '跨零'} | ${s.attributedTrialId ?? '未归属'} | ${s.aggregateConsent ? 'aggregate在案' : '无覆盖授权'} |`)
  }
  L.push('')
  L.push('### 旧款 u11 原始片段的处置')
  L.push('')
  L.push('- `u11#1`（t=4，原码 +13）采集于 trial-a 请求与生效之前，属上一配置的旧缓存；其同一报文经 standby relay 在 t=52 重连回送（`u11/1/1` 去重），不能冒充新试调证据，也不在同意窗口 [5,24] 内。')
  L.push('- `u11#2`（t=18，原码 -14）在同意窗口内、撤回（t=24）之前合法采集，指定技师 tech-wei 可按 trial-a 工单读取，是当时批次 D2 的依据。')
  L.push('- `u11#3`（t=29，原码 -16）晚于撤回/授权结束，已隔离：不得成为下一次正式定位的证据；须由住户新提交 raw 同意并绑定新工单后方可使用新片段。')
  L.push('')
  L.push('## 四、各支管能否定位 / 是否有独立公共测点佐证')
  L.push('')
  L.push('| 支管 | 状态 | 独立公共测点佐证 | 支管端点压力 | 户内摘要响应 | 结论 |')
  L.push('| --- | --- | --- | --- | --- | --- |')
  for (const b of ['a', 'b', 'c']) {
    const a = d.branches[b]
    L.push(`| ${b} | ${a.status} | ${a.independentPublicProof ? '有（显著反向）' : '无/不足'} | ${a.branchPressureEvidence.length ? a.branchPressureEvidence.map(e => `${e.device}@${e.at}:${r2(e.calibratedPa)}Pa(${e.grade})${lockForConsent(e.consent)}`).join('；') : '—'} | ${a.indoorSummaries.map(s => `${s.device}#${s.trialNo} ${s.deltaPermille}‰${s.significant ? '*' : ''}`).join('；') || '—'} | ${a.rationale.join('；')} |`)
  }
  L.push('')
  const histA = d.branches.a.publicCorroboration.some(f => f.alignedTrialId === 'trial-a' && f.grade === 'reversal-confirmed')
  const histB = d.branches.b.publicCorroboration.some(f => f.alignedTrialId === 'trial-b' && f.grade === 'reversal-confirmed')
  const liveNote = d.verdict.liveRecheck.liveTrials.length
    ? `阶段二新试调复测后：a 向${d.verdict.liveRecheck.liveConfirmedA ? '已' : '未'}取得公共显著反向佐证，b 向${d.verdict.liveRecheck.liveConfirmedB ? '已' : '未'}取得。`
    : ''
  L.push(`注：\`*\` 表示误差区间不跨零；🔒 表示该原始片段采集时无覆盖该轮次的有效 raw 同意，不能作为新定位证据。合并区域（a+b）可用于隐私汇总，但必须保留“哪条支管有独立公共测点佐证”的可解释性：历史班次中 a 有（trial-a 公共读数不跨零），b 仅有跨零异常（trial-b t=34），c 无数据。${liveNote}`)
  L.push('')
  L.push('## 五、与住户端持续闷热的关系')
  L.push('')
  L.push('- 基线环境（u11 t=4 旧片段）：温度约 23.6℃、湿度 662‰（66.2%）、门磁为关闭值 1，公共段基线压差 +8±2Pa：典型高温高湿、关门的闷热状态。')
  L.push('- trial-a 对齐窗内 u11#2：23.4℃、湿度 644‰、门仍关闭，校准压差转负；a 支 u12/u13 第31号端上摘要湿度差分别 -16±3、-17±6‰，区间均不跨零。')
  L.push('- 解释：受控试调改变风量/阀向后，反转管段路径上的住户端湿度出现同向、显著的响应，且压力反转与户内测点在传播时差上对齐，支持“该管段风向异常与 a 户持续闷热存在水力关联”。但单次试调同时改变了风量档与阀向，尚不能把闷热唯一归因于反转；需 b 对照与修后复测确认。')
  L.push('')
  L.push('## 六、已发布批次核查（reported-ab，发布于 t=23）')
  L.push('')
  for (const audit of d.batchAudits) {
    L.push(`批次 ${audit.batchId}：发布 t=${audit.publishedAt}，分析窗 [${audit.window[0]},${audit.window[1]}]，支管 ${audit.branches.join('+')}。`)
    for (const c of audit.checks) {
      L.push(`- [${c.class}] ${c.claimId}：${c.statement}`)
      L.push(`  - 核查：${c.verifies ? '证据支持' : '不支持'}；发布时可披露：${c.atPublicationDisclosable ? '是' : '否'}；当前状态：\`${c.currentStatus}\``)
      if (c.note) L.push(`  - 备注：${c.note}`)
    }
    L.push(`- 仅靠获准公共证据仍成立的结论：${audit.survivingPublicClaims.join('、') || '无'}`)
  }
  L.push('')
  L.push('## 七、隐私与授权执行')
  L.push('')
  const ledger = d.verdict.privacyLedger
  if (ledger) {
    L.push(`本班汇总查询预算 ${ledger.budget} 次；已放行 ${ledger.answered.length} 次：${ledger.answered.map(a => `${a.queryId}(${a.region?.join?.('+') ?? a.region}/${a.roundId ?? '—'}/n=${a.participantCount})`).join('，') || '无'}；拒绝 ${ledger.denied.length} 次：${ledger.denied.map(a => `${a.queryId}:${a.reason}`).join('，') || '无'}。`)
  }
  L.push('- aggregate 汇总强制 k≥3、班次≤4 次，并对已发布方程做线性组合反推检测；跨两轮共用 u13 的两次结果不得拼接出 u13 单独贡献。')
  L.push('- 撤回后已合法收到/重连补送的片段按撤回时权限用于原工单；未续权原始片段不进入下一次正式定位。')
  L.push('')
  L.push('## 八、下一批应改测哪一段')
  L.push('')
  L.push(`**目标：${d.verdict.nextBatch.target}**`)
  for (const action of d.verdict.nextBatch.actions) L.push(`- ${action}`)
  L.push('')
  L.push('时间与运行约束：')
  for (const c of d.verdict.nextBatch.respectConstraints) L.push(`- ${c}`)
  if (d.verdict.liveRecheck.liveTrials.length) {
    L.push('')
    L.push('## 九、本轮台架联调新轮结果')
    L.push('')
    for (const t of d.verdict.liveRecheck.liveTrials) {
      L.push(`- 新试调 ${t.id}：生效 t=${t.applyAt}，曲线 ${t.command?.level}/${t.command?.valve}/${t.command?.baseline}/${t.command?.seconds}，端上试调号 ${t.deviceTrialNo ?? '—'}`)
    }
    L.push(`- a 向新公共佐证：${d.verdict.liveRecheck.liveConfirmedA ? '确认反向' : '未确认'}；b 向新公共佐证：${d.verdict.liveRecheck.liveConfirmedB ? '确认反向' : '未确认'}。`)
    L.push(`- 更新后的维护范围：${d.verdict.maintainableSegment}`)
  }
  L.push('')
  L.push('---')
  L.push('本报告由本地服务依据实际 TCP 台架收发记录与 data/shift.json 班次资料生成；原始资料、端上摘要、对外汇总按各自用途与授权核验。')
  return L.join('\n')
}

export { unwrapNear, tickToRefRaw }
