// 设备本机时钟与工程参考时钟（班始后秒）之间的换算。
//
// 台架协议：设备时钟按本机每秒一格，tick 为 uint16，65536 回绕；
// data/site.json 的 clockOffset 是设备表给出的本机时钟偏移（以 uint16 存储，
// 例如 65523 即 int16 的 -13）；clockErrorSeconds 是残差误差界。
// 班次资料中 referenceAt 是独立工程时钟的对照标记，receivedAt 是登记时刻，
// 二者独立保存；relay 重放保留原报文 tick 与 referenceAt。

export const WRAP = 65536

export const mod = (value, m = WRAP) => ((value % m) + m) % m

/** 设备 tick 换算到参考时钟的原始候选值（[0, WRAP)）。 */
export function tickToRefRaw(tick, clockOffset) {
  return mod(Number(tick) - Number(clockOffset))
}

/** 参考秒换算为某设备应使用的 tick。 */
export function refToTick(refSecond, clockOffset) {
  return mod(Math.round(Number(refSecond)) + Number(clockOffset))
}

/**
 * 把回绕后的候选参考秒展开到 around 附近的时间轴上。
 * 班次跨度远小于 65536 秒，用最近代表值即可。
 */
export function unwrapNear(candidate, around) {
  let value = mod(candidate)
  const anchor = Math.round(around)
  while (value - anchor > WRAP / 2) value -= WRAP
  while (anchor - value > WRAP / 2) value += WRAP
  return value
}

/** 仅靠设备 tick 对时时，给出带误差界的时间区间。 */
export function tickInterval(tick, clockOffset, clockErrorSeconds, around) {
  const point = unwrapNear(tickToRefRaw(tick, clockOffset), around)
  const err = Number(clockErrorSeconds ?? 0)
  return { point, lo: point - err, hi: point + err, basis: 'device-tick' }
}

/** 班次行自带独立对照标记时的时间区间（仍保留设备误差作为归因余量）。 */
export function referenceInterval(referenceAt, clockErrorSeconds = 0) {
  const point = Number(referenceAt)
  const err = Number(clockErrorSeconds ?? 0)
  return { point, lo: point - err, hi: point + err, basis: 'reference-marker' }
}

export function intervalOverlaps(aLo, aHi, bLo, bHi) {
  return aLo <= bHi && bLo <= aHi
}

/** 区间相对零的符号判定。 */
export function intervalSign(lo, hi) {
  if (hi < 0) return 'negative'
  if (lo > 0) return 'positive'
  return 'cross-zero'
}

/** 对称误差区间 [value-error, value+error]。 */
export function symmetricInterval(value, error) {
  return { lo: value - error, hi: value + error }
}

export function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value))
}
