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
