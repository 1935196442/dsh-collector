/** 数据覆盖度纯函数测试：只读计算，不碰存储、网络与 cordis。 */

import assert from 'node:assert/strict'
import { coverageOf } from '../src/core/coverage.ts'
import type { QueryFactView } from '../src/core/queryContract.ts'

const from = new Date('2026-01-01T00:00:00.000Z')
const to = new Date('2026-01-02T00:00:00.000Z')
const options = { expectedIntervalMinutes: 60, from, to }

/** 24 小时窗口里的整点统计期，索引即小时数。 */
function hourlyPeriods(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `2026-01-01T${String(i).padStart(2, '0')}:00:00.000Z`)
}

function fact(period: string, overrides: Partial<QueryFactView> = {}): QueryFactView {
  return {
    factId: `f-${period}`,
    revision: 1,
    category: 'market',
    sourceId: 's1',
    symbol: 'BTCUSDT',
    naturalKey: period,
    observedAt: period,
    period,
    collectedAt: '2026-01-02T00:00:00.000Z',
    ingestedAt: '2026-01-02T00:00:00.000Z',
    rawArchiveId: 'arch-1',
    quality: { status: 'ok', rules: [] },
    fields: {},
    ...overrides,
  }
}

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

// 1. 24h 窗口、每小时一期、实际 24 期 → 完整覆盖
const full = coverageOf(hourlyPeriods(24).map(period => fact(period)), options)
assert.equal(full.buckets.length, 1)
assert.equal(full.buckets[0].expected, 24)
assert.equal(full.buckets[0].actual, 24)
assert.equal(full.buckets[0].missing, 0)
assert.equal(full.buckets[0].ratio, 1)
assert.equal(full.periods, 24)
assert.equal(full.byCategory[0].actual, 24)
ok('24 期全采：expected 24、actual 24、missing 0、ratio 1')

// 2. 同样窗口只采到 18 期 → 缺 6 期、覆盖 75%
const partial = coverageOf(hourlyPeriods(18).map(period => fact(period)), options)
assert.equal(partial.buckets[0].expected, 24)
assert.equal(partial.buckets[0].actual, 18)
assert.equal(partial.buckets[0].missing, 6)
assert.equal(partial.buckets[0].ratio, 0.75)
ok('24 期采到 18 期：missing 6、ratio 0.75')

// 3. 回补更早数据导致实际期数超过 expected：ratio 不得超过 1
const backfilled = coverageOf([
  ...hourlyPeriods(24).map(period => fact(period)),
  ...['2025-12-31T21:00:00.000Z', '2025-12-31T22:00:00.000Z', '2025-12-31T23:00:00.000Z']
    .map(period => fact(period)),
], options)
assert.equal(backfilled.buckets[0].actual, 27)
assert.equal(backfilled.buckets[0].missing, 0)
assert.equal(backfilled.buckets[0].ratio, 1, '27/24 必须截到 1，不能出现 1.125')
ok('实际期数超过 expected：missing 0、ratio 上限 1')

// 4. 没给期望节奏：actual 仍然准确，但 expected/missing/ratio 一律留空
const noInterval = coverageOf(hourlyPeriods(18).map(period => fact(period)), { from, to })
assert.equal(noInterval.buckets[0].actual, 18)
assert.equal(noInterval.buckets[0].expected, undefined)
assert.equal(noInterval.buckets[0].missing, undefined)
assert.equal(noInterval.buckets[0].ratio, undefined)
assert.equal(noInterval.byCategory[0].expected, undefined)
assert.equal(noInterval.worstRatio, undefined)
ok('缺期望节奏：不推算 expected，actual 仍为 18')

// 5. 只给 from 不给 to：同样不完整，不能推算
const noTo = coverageOf(hourlyPeriods(18).map(period => fact(period)), {
  expectedIntervalMinutes: 60,
  from,
})
assert.equal(noTo.buckets[0].expected, undefined)
assert.equal(noTo.buckets[0].missing, undefined)
assert.equal(noTo.buckets[0].ratio, undefined)
assert.equal(noTo.worstRatio, undefined)
ok('只给 from 不给 to：三者皆空')

// 5b. 无效节奏与倒序窗口同样不推算，避免负数和无穷值混进报告
const invalid = coverageOf(hourlyPeriods(18).map(period => fact(period)), {
  expectedIntervalMinutes: 0,
  from,
  to,
})
assert.equal(invalid.buckets[0].expected, undefined)
const reversed = coverageOf(hourlyPeriods(18).map(period => fact(period)), {
  expectedIntervalMinutes: 60,
  from: to,
  to: from,
})
assert.equal(reversed.buckets[0].expected, undefined)
ok('无效节奏 / 倒序窗口：不推算 expected')

// 6. 不同 symbol 分组独立，类别汇总为两者之和
const multiSymbol = coverageOf([
  ...hourlyPeriods(24).map(period => fact(period)),
  ...hourlyPeriods(12).map(period => fact(period, { factId: `eth-${period}`, symbol: 'ETHUSDT' })),
], options)
assert.equal(multiSymbol.buckets.length, 2)
assert.deepEqual(multiSymbol.buckets.map(bucket => bucket.symbol), ['BTCUSDT', 'ETHUSDT'])
assert.equal(multiSymbol.buckets[0].actual, 24)
assert.equal(multiSymbol.buckets[1].actual, 12)
assert.equal(multiSymbol.buckets[1].missing, 12)
assert.equal(multiSymbol.byCategory.length, 1)
assert.equal(multiSymbol.byCategory[0].actual, 36)
assert.equal(multiSymbol.byCategory[0].expected, 48)
assert.equal(multiSymbol.periods, 36, '同一 period 字符串跨标的算不同数据点')
ok('BTC 24 期 / ETH 12 期：分桶独立，类别 actual 为 36')

// 7. 同 symbol 不同 category 分开，byCategory 按 CATEGORIES 顺序输出
const multiCategory = coverageOf([
  ...hourlyPeriods(24).map(period => fact(period, { category: 'market' })),
  ...hourlyPeriods(12).map(period => fact(period, { factId: `hold-${period}`, category: 'holdings' })),
], options)
assert.equal(multiCategory.buckets.length, 2)
assert.deepEqual(multiCategory.buckets.map(bucket => bucket.category), ['market', 'holdings'])
assert.deepEqual(multiCategory.byCategory.map(row => row.category), ['market', 'holdings'])
assert.equal(multiCategory.byCategory[0].actual, 24)
assert.equal(multiCategory.byCategory[1].actual, 12)
assert.equal(multiCategory.byCategory[1].expected, 24)
ok('同 symbol 的 market 与 holdings：分开成桶，按契约顺序汇总')

// 8. 缺 period 退化为 observedAt；period 与 observedAt 皆无则跳过且不污染区间
const skipped = coverageOf([
  fact('2026-01-01T01:00:00.000Z'),
  fact('2026-01-01T03:00:00.000Z'),
  fact('2026-01-01T02:00:00.000Z', { period: undefined }),
  fact('blank-period', { period: '', observedAt: '' }),
  fact('blank-both', { period: undefined, observedAt: undefined }),
], options)
assert.equal(skipped.buckets[0].actual, 3)
assert.equal(skipped.buckets[0].periodFrom, '2026-01-01T01:00:00.000Z')
assert.equal(skipped.buckets[0].periodTo, '2026-01-01T03:00:00.000Z')
assert.equal(skipped.buckets[0].latestObservedAt, '2026-01-01T03:00:00.000Z')
assert.equal(skipped.periods, 3)
ok('period 缺失退化为 observedAt；两者皆无的事实被跳过')

// 9. 单期组不给 periodFrom/periodTo，但仍给 latestObservedAt
const single = coverageOf([fact('2026-01-01T05:00:00.000Z')], options)
assert.equal(single.buckets[0].actual, 1)
assert.equal(single.buckets[0].periodFrom, undefined)
assert.equal(single.buckets[0].periodTo, undefined)
assert.equal(single.buckets[0].latestObservedAt, '2026-01-01T05:00:00.000Z')
ok('单期组：不输出统计期区间')

// 10. worstRatio 只取有 expected 的组里的最小值
const worst = coverageOf([
  ...hourlyPeriods(18).map(period => fact(period)),
  ...hourlyPeriods(24).map(period => fact(period, { factId: `eth-${period}`, symbol: 'ETHUSDT' })),
], options)
assert.equal(worst.buckets[0].ratio, 0.75)
assert.equal(worst.buckets[1].ratio, 1)
assert.equal(worst.worstRatio, 0.75)
ok('worstRatio：取 0.75 与 1 中的较小者')

// 11. 空输入形状：没有组、没有类别、没有期数，也没有 worstRatio 键
assert.deepEqual(coverageOf([], options), { periods: 0, byCategory: [], buckets: [] })
assert.deepEqual(coverageOf([], {}), { periods: 0, byCategory: [], buckets: [] })
ok('空输入：{ periods: 0, byCategory: [], buckets: [] }')

// 12. ratio 保留 4 位小数：3 期里采到 1 期
const third = coverageOf([fact('2026-01-01T00:00:00.000Z')], {
  expectedIntervalMinutes: 60,
  from,
  to: new Date('2026-01-01T03:00:00.000Z'),
})
assert.equal(third.buckets[0].expected, 3)
assert.equal(third.buckets[0].ratio, 0.3333)
assert.equal(third.buckets[0].missing, 2)
ok('1/3 的 ratio 保留 4 位小数：0.3333')

console.log(`\n${passed} checks passed.`)
