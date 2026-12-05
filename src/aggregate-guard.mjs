// 只读汇总的隐私护栏。
//
// 规则（任务明确要求）：
// - 汇总组至少 minParticipants（场地表 publicProof.minimumParticipants=3）个
//   有效授权住户，否则只能使用更粗的合并区域；
// - 同一班次的汇总查询次数受 queriesPerShift=4 限制；
// - 同一次查询本身只返回组级统计；
// - 同班次连续查询不得借助“相邻组合之差”反推某户单独贡献：
//   每次已发布汇总等价于一个线性方程  Σ_{i∈G} x_i = n·mean(G)；
//   若把候选查询也发布后，已发布方程的行空间能表示任一住户的单位向量 e_i
//   （例如先发布 {u12,u13,u14} 再发布 {u12,u13,u14,u15}，两式相减即得 u15），
//   则拒绝候选查询。跨轮次（如 u13 同时出现在 trial-a/trial-b）同样在班次内
//   统一记账，两次“各自合规”的结果合起来也不能定位到该户。

// ---- 精确有理数（BigInt）行运算，避免浮点误判秩 ----
function gcdBig(a, b) {
  a = a < 0n ? -a : a
  b = b < 0n ? -b : b
  while (b) [a, b] = [b, a % b]
  return a || 1n
}

const frac = (n, d = 1n) => {
  let num = BigInt(n)
  let den = BigInt(d)
  if (den < 0n) { num = -num; den = -den }
  const g = gcdBig(num, den)
  return { n: num / g, d: den / g }
}
const fSub = (a, b) => frac(a.n * b.d - b.n * a.d, a.d * b.d)
const fMul = (a, b) => frac(a.n * b.n, a.d * b.d)
const fDiv = (a, b) => frac(a.n * b.d, a.d * b.n)
const fIsZero = a => a.n === 0n

/** 0/1 行向量矩阵的秩（有理数高斯消元）。 */
function rankOf(rows) {
  const matrix = rows.map(row => row.map(v => frac(v)))
  const m = matrix.length
  const n = matrix[0]?.length ?? 0
  let rank = 0
  for (let col = 0; col < n && rank < m; col += 1) {
    let pivot = -1
    for (let r = rank; r < m; r += 1) {
      if (!fIsZero(matrix[r][col])) { pivot = r; break }
    }
    if (pivot === -1) continue
    ;[matrix[rank], matrix[pivot]] = [matrix[pivot], matrix[rank]]
    const pivotValue = matrix[rank][col]
    for (let c = col; c < n; c += 1) matrix[rank][c] = fDiv(matrix[rank][c], pivotValue)
    for (let r = 0; r < m; r += 1) {
      if (r === rank) continue
      const factor = matrix[r][col]
      if (fIsZero(factor)) continue
      for (let c = col; c < n; c += 1) {
        matrix[r][c] = fSub(matrix[r][c], fMul(factor, matrix[rank][c]))
      }
    }
    rank += 1
  }
  return rank
}

/** target 向量是否在 rows 的行空间内（秩不变即属于）。 */
function inRowSpace(rows, target) {
  return rankOf(rows) === rankOf([...rows, target])
}

export class PrivacyDecision extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'PrivacyDecision'
    this.code = code
    this.detail = detail
  }
}

export class AggregateGuard {
  /**
   * @param {object} opts
   * @param {string[]} opts.universe 班次内可能出现的全部户内设备坐标（顺序固定）
   * @param {number} opts.minParticipants
   * @param {number} opts.queriesPerShift
   */
  constructor({ universe = [], minParticipants = 3, queriesPerShift = 4, shiftId = 'shift' } = {}) {
    this.shiftId = shiftId
    this.universe = [...new Set(universe)]
    this.index = new Map(this.universe.map((id, i) => [id, i]))
    this.minParticipants = minParticipants
    this.queriesPerShift = queriesPerShift
    this.answered = []
    this.attempts = []
  }

  vectorOf(members) {
    const vector = new Array(this.universe.length).fill(0)
    for (const id of members) {
      if (!this.index.has(id)) throw new Error(`护栏坐标中没有设备 ${id}`)
      vector[this.index.get(id)] = 1
    }
    return vector
  }

  /**
   * 评估并（在允许时）登记一次汇总查询。
   * @param {object} q {queryId,at,region,roundId,members,contributions}
   *   contributions: Map|Object<deviceId,{deltaPermille,errorPermille,validSamples,trialNo}>
   */
  evaluate(q) {
    const { queryId, at = 0, region = null, roundId = null, members = [], contributions = {} } = q
    const contribMap = contributions instanceof Map ? Object.fromEntries(contributions) : contributions

    const cached = this.answered.find(a => a.queryId === queryId)
    if (cached) {
      return { decision: 'allow', cached: true, result: cached.result, record: cached }
    }

    const uniqueMembers = [...new Set(members)]
    const usable = uniqueMembers.filter(id => contribMap[id] && Number.isFinite(Number(contribMap[id].deltaPermille)))
    const attempt = { queryId, at, region, roundId, members: uniqueMembers, usable: usable.length, decision: null, reason: null }
    this.attempts.push(attempt)

    if (usable.length < this.minParticipants) {
      attempt.decision = 'deny'
      attempt.reason = 'GROUP_TOO_SMALL'
      throw new PrivacyDecision('GROUP_TOO_SMALL',
        `汇总组只有 ${usable.length} 个有效授权住户，低于最小 ${this.minParticipants}；请改用更粗的合并区域或等待授权/重连`,
        { usable: usable.length, minParticipants: this.minParticipants, suggestion: 'merge-region' })
    }

    if (this.answered.length >= this.queriesPerShift) {
      attempt.decision = 'deny'
      attempt.reason = 'QUERY_BUDGET_EXHAUSTED'
      throw new PrivacyDecision('QUERY_BUDGET_EXHAUSTED',
        `本班次汇总查询已达上限 ${this.queriesPerShift} 次`, { budget: this.queriesPerShift })
    }

    const candidateVector = this.vectorOf(usable)
    const priorVectors = this.answered.map(a => a.vector)

    // 组合反推检测：发布候选方程后，任一受保护住户的单位向量不得落在行空间。
    const augmentedRows = [...priorVectors, candidateVector]
    for (let i = 0; i < this.universe.length; i += 1) {
      const appears = augmentedRows.some(row => row[i] === 1)
      if (!appears) continue
      const unit = new Array(this.universe.length).fill(0)
      unit[i] = 1
      if (inRowSpace(augmentedRows, unit)) {
        attempt.decision = 'deny'
        attempt.reason = 'COMPOSITION_INFERENCE'
        throw new PrivacyDecision('COMPOSITION_INFERENCE',
          '该查询与同班次已发布的相邻组合汇总可经差/线性组合反推出某一户的单独贡献，按披露规则拒绝',
          { priorQueries: this.answered.map(a => a.queryId), blockedCoordinateClass: 'household-contribution' })
      }
    }

    // 组级统计：只输出合并值与误差，不输出任何单户数值。
    const rows = usable.map(id => contribMap[id])
    const deltas = rows.map(r => Number(r.deltaPermille))
    const errors = rows.map(r => Math.abs(Number(r.errorPermille ?? 0)))
    const mean = deltas.reduce((s, v) => s + v, 0) / deltas.length
    const rss = Math.sqrt(errors.reduce((s, e) => s + e * e, 0)) / deltas.length
    const worst = errors.reduce((s, e) => s + e, 0) / deltas.length
    const result = {
      kind: 'segment-aggregate',
      shiftId: this.shiftId,
      region,
      roundId,
      participantCount: usable.length,
      meanDeltaPermille: Math.round(mean * 100) / 100,
      errorRssPermille: Math.round(rss * 100) / 100,
      intervalRss: { lo: Math.round((mean - rss) * 100) / 100, hi: Math.round((mean + rss) * 100) / 100 },
      worstCaseHalfWidthPermille: Math.round(worst * 100) / 100,
      validSamplesSum: rows.reduce((s, r) => s + Number(r.validSamples ?? 0), 0),
      releasedAt: at,
    }

    const record = {
      queryId, at, region, roundId, members: usable, vector: candidateVector, result,
      decision: 'allow',
    }
    this.answered.push(record)
    attempt.decision = 'allow'
    return { decision: 'allow', cached: false, result, record }
  }

  /** 供审计/报告使用：本班已披露方程的组合安全性说明。 */
  disclosureLedger() {
    return {
      shiftId: this.shiftId,
      budget: this.queriesPerShift,
      answered: this.answered.map(a => ({ queryId: a.queryId, at: a.at, region: a.region, roundId: a.roundId, participantCount: a.result.participantCount })),
      denied: this.attempts.filter(a => a.decision === 'deny').map(a => ({ queryId: a.queryId, at: a.at, reason: a.reason })),
    }
  }
}
