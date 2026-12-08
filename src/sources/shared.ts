/** 适配器共用的小工具：请求头、条数上限、时间与窗口过滤。纯函数，不联网。 */

import { toUtcMs } from '../core/util.ts'

export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const EM_REFERER = 'https://quote.eastmoney.com/'

/** 把来源声明的条数收敛到 [1, max]；非法值回落到 fallback。 */
export function clampLimit(value: number | undefined, fallback: number, max: number): number {
  const n = Number.isFinite(value) ? Math.round(value as number) : fallback
  return Math.max(1, Math.min(max, n))
}

export function isoFromMs(ms: number): string {
  return new Date(ms).toISOString()
}

export function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value)
}

/**
 * 严格数值：只认有限数字或十进制字符串，其余（null / 空串 / 布尔 / '-' / 十六进制）一律 undefined。
 *
 * 为什么不能直接用 `Number`：`Number(null)`、`Number('')`、`Number(false)`、`Number(' ')`
 * 全是 0。行情接口用 `null` 表示「这一项没有」，用 `'-'` 表示停牌/无数据；一旦被换算成 0，
 * 持仓量、成交额、价格就凭空多出一个"真实的 0"，质量规则和覆盖度统计都会当真值处理。
 */
export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return undefined
  const numeric = Number(text)
  return Number.isFinite(numeric) ? numeric : undefined
}

/**
 * 窗口过滤：时间戳落在 [from, to] 内才保留。边界缺省不拦；
 * 时间戳无法解析时放行（交给下游质量校验与入库归一化处理）。
 *
 * 适用于「时间戳就是记录本身时点」的序列（分钟/小时级 K 线、新闻）。
 * 日线这类「一根 K 线覆盖一整天」的数据请用 inPeriodWindow，
 * 否则收盘时刻（如 15:00）会落在请求窗口之外而被误丢。
 */
export function inWindow(
  observedAt: string | undefined,
  publishedAt: string | undefined,
  from?: Date,
  to?: Date,
): boolean {
  const stamp = observedAt ?? publishedAt
  if (!stamp) return true
  let t: number
  try {
    // 必须走与落库同一套 UTC 归一：Date.parse 的无时区串按机器本地时区解释，
    // 会让窗口边界随部署机漂移（UTC+8 上「2026-11-30 16:12:21」被当成 08:12Z）。
    t = toUtcMs(stamp, 'observedAt')
  } catch {
    // 过滤阶段保持宽松：无法解析时放行，交给下游质量校验与入库归一化处理。
    return true
  }
  if (from && t < from.getTime()) return false
  if (to && t > to.getTime()) return false
  return true
}

/**
 * 按「统计期」做窗口过滤：只要该周期与请求窗口有交集就保留。
 *
 * 为什么需要它：日线一根 K 线覆盖 [当日 00:00, 当日 15:00+08:00) 整段。
 * 若按收盘时刻判断，采「最近 1 天」时昨天那根（收盘早于 from）会被丢掉，
 * 导致日线数据永远落后一天，且静默无报错。
 *
 * @param periodStartMs 周期起点（含），如当日开盘时间。
 * @param periodEndMs 周期终点（含），如当日收盘时间或收盘+1ms。
 */
export function inPeriodWindow(
  periodStartMs: number,
  periodEndMs: number,
  from?: Date,
  to?: Date,
): boolean {
  let start: number
  let end: number
  try {
    // 与 inWindow 共用同一套数值校验（'ms' 表示入参已是 epoch 毫秒，不能被二次缩放）。
    start = toUtcMs(periodStartMs, 'periodStart', 'ms')
    end = toUtcMs(periodEndMs, 'periodEnd', 'ms')
  } catch {
    // 单条脏周期不该让整批事实被误丢，与 inWindow 的宽松策略保持一致。
    return true
  }
  if (from && end < from.getTime()) return false
  if (to && start > to.getTime()) return false
  return true
}
