import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tickToRefRaw, refToTick, unwrapNear, intervalSign } from '../src/clock.mjs'

const site = JSON.parse(await readFile(new URL('../data/site.json', import.meta.url), 'utf8'))
const shift = JSON.parse(await readFile(new URL('../data/shift.json', import.meta.url), 'utf8'))
const offsetOf = new Map(site.devices.map(d => [d.id, d.clockOffset]))

test('班次每一行的设备 tick 都满足 tick ≡ referenceAt + clockOffset (mod 65536)', () => {
  for (const row of shift.observations) {
    const offset = offsetOf.get(row.device)
    assert.ok(offset != null, `设备 ${row.device} 在设备表中`)
    const derived = unwrapNear(tickToRefRaw(row.tick, offset), row.referenceAt)
    assert.equal(derived, row.referenceAt,
      `${row.device}#${row.sequence}: tick=${row.tick} offset=${offset} 推得 ${derived}，对照 ${row.referenceAt}`)
    assert.equal(refToTick(row.referenceAt, offset), row.tick,
      `${row.device}#${row.sequence}: 参考 ${row.referenceAt} 反算 tick 应为 ${row.tick}`)
  }
})

test('uint16 回绕设备（offset 为 65523 等）换算正确', () => {
  assert.equal(tickToRefRaw(65527, 65523), 4)   // u11 seq1
  assert.equal(tickToRefRaw(12, 65533), 15)      // duct-public seq2 回绕
  assert.equal(tickToRefRaw(5, 65523), 18)        // u11 seq2
  assert.equal(refToTick(34, 65533), 31)         // duct-public seq3
})

test('区间符号判定区分确认反向与跨零', () => {
  assert.equal(intervalSign(-12, -6), 'negative')
  assert.equal(intervalSign(6, 10), 'positive')
  assert.equal(intervalSign(-7, 1), 'cross-zero')
})
