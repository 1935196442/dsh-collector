/**
 * 数据覆盖度：衡量每个标的在给定时间窗内「应有多少期、实际采到多少期」。
 *
 * 为什么单独成模块：来源状态与最新时间只能回答「有没有报错、数据多旧」，
 * 回答不了「24 个小时只采到 18 个小时的 K 线」。把应采期数和实际期数并排
 * 暴露出来，「全方位数据」才成为可断言、可回归的指标。
 *
 * 纯函数：不读文件、不联网、不依赖 cordis；输入全部来自参数。
 */

import { CATEGORIES, type Category } from './contract.ts'
import type { QueryFactView } from './queryContract.ts'

export interface CoverageBucket {
  symbol: string
  category: Category
  /** 窗口内应有多少个统计期；无法推算时为空。 */
  expected?: number
  /** 实际采到多少个不同统计期。 */
  actual: number
  /** expected - actual，最小 0；expected 为空时也为空。 */
  missing?: number
  /** actual / expected，保留 4 位小数，上限 1；expected 为空时也为空。 */
  ratio?: number
  /** 该组内最新的 observedAt。 */
  latestObservedAt?: string
  /** 该组覆盖的统计期区间，用于界面说明"这段里有缺口"。 */
  periodFrom?: string
  periodTo?: string
}

export interface CoverageReport {
  /** 参与统计的不同统计期总数（所有组去重后）。 */
  periods: number
  /** 有 expected 的组里，ratio 的最小值；无则空。 */
  worstRatio?: number
  /** 按 category 汇总：该类别下所有组的 actual 之和与 expected 之和。 */
  byCategory: { category: Category; expected?: number; actual: number }[]
  buckets: CoverageBucket[]
}

interface CoverageGroup {
  symbol: string
  category: Category
  /** 键是去重后的统计期字符串，与 reconcile.ts 的 period || observedAt 同口径。 */
  periods: Set<string>
  latestObservedAt?: string
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

/**
 * 推算应采期数。
 *
 * 只有「节奏 + 窗口两端」都给出且有效时才推算；缺任何一项都宁可不给数。
 * 绝不能用实际期数反推期望值 —— 那是循环论证，缺口会被自己抹平。
 */
function expectedOf(options: {
  expectedIntervalMinutes?: number
  from?: Date
  to?: Date
}): number | undefined {
  const interval = options.expectedIntervalMinutes
  if (interval === undefined || !Number.isFinite(interval) || interval <= 0) return undefined
  const from = options.from?.getTime()
  const to = options.to?.getTime()
  if (from === undefined || to === undefined) return undefined
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return undefined
  const expected = Math.floor((to - from) / (interval * 60_000))
  // 窗口不足一个完整节奏时也至少算一期，否则 0 期会被误读成「没有应采数据」。
  return Math.max(1, expected)
}

export function coverageOf(
  facts: QueryFactView[],
  options: {
    /** 期望节奏（分钟）。给了才能推算 expected。 */
    expectedIntervalMinutes?: number
    from?: Date
    to?: Date
  },
): CoverageReport {
  const expected = expectedOf(options)
  // 分组键只有 symbol + category，绝不能带 period：带 period 每组恒定一期，
  // 覆盖度就退化成「有没有数据」，度量窗口内缺口的能力会完全消失。
  const groups = new Map<string, CoverageGroup>()

  for (const fact of facts) {
    // 与 reconcile.ts 同一口径：period 优先，缺失时退化为 observedAt；
    // 两者皆无就无从判断「这是哪一期」，必须跳过，否则会制造虚假的覆盖。
    const period = fact.period || fact.observedAt
    if (!period) continue
    const symbol = fact.symbol ?? ''
    const key = `${symbol}\u0000${fact.category}`
    let group = groups.get(key)
    if (!group) {
      group = { symbol, category: fact.category, periods: new Set<string>() }
      groups.set(key, group)
    }
    group.periods.add(period)
    // ISO UTC 字符串的字典序即时间序；取最大值即可，避免 Date 解析引入时区歧义。
    const observedAt = fact.observedAt
    if (observedAt && (!group.latestObservedAt || observedAt > group.latestObservedAt)) {
      group.latestObservedAt = observedAt
    }
  }

  const buckets: CoverageBucket[] = []
  let periods = 0
  for (const group of groups.values()) {
    // 字典序排序：period 是来源原生字符串，沿用 reconcile.ts 的排序假设。
    const keys = [...group.periods].sort()
    const actual = keys.length
    // 同一个 period 字符串在不同标的/类别里是不同的数据点，只能各组去重后累加；
    // 全局按字符串去重会把 BTC 与 ETH 的同小时数据合并，严重低估实际覆盖。
    periods += actual

    const bucket: CoverageBucket = { symbol: group.symbol, category: group.category, actual }
    if (expected !== undefined) {
      bucket.expected = expected
      // expected 为 0（防御性分支，正常推算至少为 1）时 missing/ratio 仍留空：
      // 0 会被界面误读成「一条都没采到」，而实际含义是「无法度量」。
      if (expected > 0) {
        bucket.missing = Math.max(0, expected - actual)
        bucket.ratio = Math.min(1, round4(actual / expected))
      }
    }
    if (group.latestObservedAt) bucket.latestObservedAt = group.latestObservedAt
    // 单点不构成区间，避免界面把「只有一期」误画成「这一段里有缺口」。
    if (keys.length >= 2) {
      bucket.periodFrom = keys[0]
      bucket.periodTo = keys[keys.length - 1]
    }
    buckets.push(bucket)
  }

  // 先按契约里的 category 顺序（与 byCategory 阅读顺序一致），再按 symbol，
  // 保证输出稳定可断言，不受输入事实顺序影响。
  buckets.sort((a, b) =>
    CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category)
    || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const byCategory: CoverageReport['byCategory'] = []
  for (const category of CATEGORIES) {
    const inCategory = buckets.filter(bucket => bucket.category === category)
    if (inCategory.length === 0) continue
    const actual = inCategory.reduce((sum, bucket) => sum + bucket.actual, 0)
    // 任一组没有 expected，整个类别都不给 expected：部分求和会夸大覆盖率，
    // 让人误以为「已覆盖的组」代表了「整个类别」。
    const hasAllExpected = inCategory.every(bucket => bucket.expected !== undefined)
    const expectedSum = hasAllExpected
      ? inCategory.reduce((sum, bucket) => sum + (bucket.expected ?? 0), 0)
      : undefined
    byCategory.push(expectedSum === undefined
      ? { category, actual }
      : { category, expected: expectedSum, actual })
  }

  let worstRatio: number | undefined
  for (const bucket of buckets) {
    // 只统计有 expected 的组：无期望值的组没有「覆盖不足」的概念。
    if (bucket.ratio === undefined) continue
    if (worstRatio === undefined || bucket.ratio < worstRatio) worstRatio = bucket.ratio
  }

  const report: CoverageReport = { periods, byCategory, buckets }
  if (worstRatio !== undefined) report.worstRatio = worstRatio
  return report
}
