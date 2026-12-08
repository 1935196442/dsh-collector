/**
 * 跨源对账：把同一标的、同一统计期的多来源事实放在一起比数值。
 *
 * 纯函数，不查库、不联网、不写文件。输入是调用方已经查出来的 QueryFactView[]。
 * 为什么要单独成模块：双源冗余只有“采了两份”才有意义，若没人比对，
 * 两个来源各存各的、偏差 5% 也无人知晓。这里把“冗余”变成可观测的结果。
 *
 * 边界：
 * - 只比对数值字段（默认 close），字符串/缺失值跳过；
 * - 按「标的 + 类别 + 统计期」分组：同一标的可同时属于 market 与 holdings，语义不同不可混比；
 *   标的也必须进键，否则不筛标的的调用方（数据浏览页）会把 BTC 与 ETH 的同周期价格
 *   当成两个来源的分歧；
 * - 每个分组内必须至少两个不同来源才构成对账，单来源不计入分歧；
 * - 同一来源同一期出现多个 revision 时取最新 revision（查询层已保证最新，这里再兜一层）；
 * - 偏差率 = (max - min) / |min| * 100，min 为 0 时改以 1 为分母避免除零。
 */

import type { Category } from './contract.ts'
import type { QueryFactView } from './queryContract.ts'

export interface ReconcileObservation {
  sourceId: string
  factId: string
  revision: number
  value: number
  observedAt?: string
}

export interface ReconcileGroup {
  /** 标的；界面靠它标出「哪一条分歧」。无标的的事实（如宏观指标）为空串。 */
  symbol: string
  /** 类别；同一标的可能同时存在于 market 与 holdings，必须分开对账。 */
  category: Category
  /** 统计期；没有 period 时退化为 observedAt。 */
  period: string
  observations: ReconcileObservation[]
  /** 最大偏差百分比，保留 4 位小数。 */
  spreadPct: number
  /** 是否超过阈值。 */
  divergent: boolean
}

export interface ReconcileReport {
  symbol: string
  field: string
  thresholdPct: number
  /** 参与比对（至少两来源）的统计期数。 */
  compared: number
  /** 只有一个来源、无法比对的统计期数。 */
  singleSource: number
  divergentCount: number
  /** 实际参与计算的输入事实条数：有 period 且目标字段为数值的才算，与 facts.length 可能不同。 */
  factsAnalyzed: number
  /** 输入事实是否已被 limit 截断；true 时 compared/singleSource 只覆盖部分数据。 */
  truncated: boolean
  groups: ReconcileGroup[]
}

function numericOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string' || value.trim() === '') return undefined
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

export function reconcileFacts(
  facts: QueryFactView[],
  options: { symbol: string; field?: string; thresholdPct?: number; truncated?: boolean },
): ReconcileReport {
  const field = options.field?.trim() || 'close'
  const thresholdPct = Number.isFinite(options.thresholdPct)
    ? Math.max(0, options.thresholdPct as number)
    : 1
  // 分组键带 category 与 symbol：同一 symbol 可以同时属于 market 与 holdings，
  // 它们语义不同，不能因为 symbol+period 相同就被当成「两个来源」比对；
  // 反过来，不筛标的的调用方会同时拿到多个 symbol，键里不带 symbol 就会把
  // BTC 与 ETH 的同周期数值算成一个巨大的假分歧。
  const buckets = new Map<string, { symbol: string; category: Category; period: string; bySource: Map<string, ReconcileObservation> }>()
  let factsAnalyzed = 0

  for (const fact of facts) {
    const period = fact.period || fact.observedAt
    if (!period) continue
    const value = numericOf(fact.fields[field])
    if (value === undefined) continue
    factsAnalyzed += 1
    const symbol = fact.symbol ?? ''
    const bucketKey = `${symbol}\u0000${fact.category}\u0000${period}`
    let bucket = buckets.get(bucketKey)
    if (!bucket) {
      bucket = { symbol, category: fact.category, period, bySource: new Map() }
      buckets.set(bucketKey, bucket)
    }
    const observation: ReconcileObservation = {
      sourceId: fact.sourceId,
      factId: fact.factId,
      revision: fact.revision,
      value,
      observedAt: fact.observedAt,
    }
    const existing = bucket.bySource.get(fact.sourceId)
    if (!existing || observation.revision > existing.revision) bucket.bySource.set(fact.sourceId, observation)
  }

  const groups: ReconcileGroup[] = []
  let singleSource = 0
  for (const bucket of buckets.values()) {
    const observations = [...bucket.bySource.values()]
    if (observations.length < 2) {
      singleSource += 1
      continue
    }
    const values = observations.map(item => item.value)
    const min = Math.min(...values)
    const max = Math.max(...values)
    const spreadPct = round4(((max - min) / (Math.abs(min) || 1)) * 100)
    groups.push({
      symbol: bucket.symbol,
      category: bucket.category,
      period: bucket.period,
      observations: observations.sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      spreadPct,
      divergent: spreadPct > thresholdPct,
    })
  }
  groups.sort((a, b) =>
    a.symbol.localeCompare(b.symbol)
    || a.period.localeCompare(b.period)
    || a.category.localeCompare(b.category))

  return {
    symbol: options.symbol,
    field,
    thresholdPct,
    compared: groups.length,
    singleSource,
    divergentCount: groups.filter(group => group.divergent).length,
    factsAnalyzed,
    truncated: options.truncated === true,
    groups,
  }
}
