/** 适配器共用的小工具：请求头、条数上限、时间与窗口过滤。纯函数，不联网。 */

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
  const t = Date.parse(stamp)
  if (Number.isNaN(t)) return true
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
  if (!Number.isFinite(periodStartMs) || !Number.isFinite(periodEndMs)) return true
  if (from && periodEndMs < from.getTime()) return false
  if (to && periodStartMs > to.getTime()) return false
  return true
}
