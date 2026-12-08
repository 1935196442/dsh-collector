/**
 * 东方财富 A 股 / 指数 K 线适配器（公开接口，无需密钥）。
 * 请求需带 user-agent 与 referer；parse 为纯函数，可被归档重放复用。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, EastmoneySource } from './types.ts'
import { EM_REFERER, USER_AGENT, inPeriodWindow, toNumber } from './shared.ts'

const ENDPOINT = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
/** 东财 lmt 实际上限 500 根。 */
const PAGE_LIMIT = 500
/** 分钟线最多切 30 片；超出只取最近部分并标记不完整。 */
const MAX_SLICES = 30
const DEFAULT_MIN_INTERVAL_MS = 1500
const CN_OFFSET_MS = 8 * 3_600_000

function compactDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/**
 * 一个 K 线周期覆盖的毫秒数。东财 klt：1/5/15/30/60 为分钟线，101 日线，102 周线，103 月线。
 * 用于按「周期与请求窗口是否有交集」判断，而不是按收盘时刻判断。
 */
function periodSpanMs(klt: number): number {
  switch (klt) {
    case 1: return 60_000
    case 5: return 5 * 60_000
    case 15: return 15 * 60_000
    case 30: return 30 * 60_000
    case 60: return 3_600_000
    case 102: return 7 * 86_400_000
    case 103: return 31 * 86_400_000
    case 101:
    default: return 86_400_000
  }
}

/** klt → 周期中文名，用于截断提示文案；分钟线与周/月线共用同一套切片上限。 */
function kltPeriodName(klt: number): string {
  switch (klt) {
    case 1: return '1 分钟线'
    case 5: return '5 分钟线'
    case 15: return '15 分钟线'
    case 30: return '30 分钟线'
    case 60: return '60 分钟线'
    case 102: return '周线'
    case 103: return '月线'
    default: return '日线'
  }
}

/**
 * 由 K 线行内日期算出该条记录的 observedAt（ISO 8601，UTC）。
 *
 * - 日线 / 周线 / 月线（101/102/103）：date 是纯日期，按东八区 15:00 收盘口径。
 * - 分钟线（1/5/15/30/60）：date 形如「2026-11-30 09:31」，按东八区直接解析到分钟。
 *
 * 解析失败返回 undefined，由调用方跳过该条并计数——单条脏数据不该让整批失效。
 * 原实现不管 klt 都拼 `T15:00:00`，分钟线 date 带时分时得到 Invalid Date，
 * `.toISOString()` 抛 RangeError，一条分钟线就能把整个来源打成 failed。
 */
function observedAtOf(date: string, klt: number): string | undefined {
  const isDaily = klt === 101 || klt === 102 || klt === 103
  const iso = isDaily
    ? `${date}T15:00:00+08:00`
    : `${date.trim().replace(' ', 'T')}+08:00`
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return undefined
  return new Date(ms).toISOString()
}

/**
 * 按 secid 的市场前缀推断计价币种。东财 secid 形如「市场.代码」：
 * 0/1 为深沪 A 股与指数（人民币），105/106/107 为美股，116 为港股，其余默认人民币。
 */
function currencyOf(secid: string): string {
  const market = secid.split('.')[0]
  if (market === '116') return 'HKD'
  if (market === '105' || market === '106' || market === '107') return 'USD'
  return 'CNY'
}

/**
 * 把「YYYY-MM-DD」按东八区解析成一根 K 线覆盖的毫秒区间 [start, end]（闭区间）。
 *
 * - 日线（klt=101）：当日 00:00 ~ 当日 15:00+08:00。
 * - 分钟线：以当日 00:00 为基准叠加；东财分钟线的 date 字段可能带时分，
 *   解析失败时回落到按日处理，并让下游质量校验兜底。
 */
function tickSessionMs(date: string, klt: number, spanMs: number): { start: number; end: number } | undefined {
  // 日线/周线/月线：date 是纯日期，按东八区当日开盘到收盘。
  if (klt === 101 || klt === 102 || klt === 103) {
    const start = Date.parse(`${date}T00:00:00+08:00`)
    if (Number.isNaN(start)) return undefined
    const close = Date.parse(`${date}T15:00:00+08:00`)
    // 周线/月线的关闭时刻按跨度往后推，保证整段都算在这个周期里。
    const end = klt === 101 ? close : start + spanMs - 1
    return { start, end: Number.isNaN(end) ? start + spanMs - 1 : end }
  }
  // 分钟线：date 可能是「2026-11-30 09:31」，按东八区解析后加一个周期。
  const start = Date.parse(`${date.replace(' ', 'T')}+08:00`)
  if (Number.isNaN(start)) {
    const dayStart = Date.parse(`${date.slice(0, 10)}T00:00:00+08:00`)
    if (Number.isNaN(dayStart)) return undefined
    return { start: dayStart, end: dayStart + spanMs - 1 }
  }
  return { start, end: start + spanMs - 1 }
}

/**
 * 合并多片 K 线响应：外层仍是 `{ data: { name, klines } }`（parse 读的是这个形状）。
 * 切片边界会重复同一根，按 date 去重后按日期升序。
 */
function mergeEmKlineBodies(pages: Buffer[]): Buffer {
  const klines: string[] = []
  let name: string | undefined
  for (const page of pages) {
    const obj = JSON.parse(page.toString('utf8')) as { data?: { name?: string; klines?: string[] } | null }
    name ??= obj.data?.name
    klines.push(...(obj.data?.klines ?? []))
  }
  const seen = new Set<string>()
  const merged = klines
    .filter(line => {
      const date = line.split(',')[0]
      if (seen.has(date)) return false
      seen.add(date)
      return true
    })
    .sort((a, b) => a.localeCompare(b))
  return Buffer.from(JSON.stringify({ data: { name, klines: merged } }), 'utf8')
}

export function createEastmoneyAdapter(source: EastmoneySource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const secid = source.secid ?? '1.000001'
      const klt = source.klt ?? 101
      const fromMs = context.from.getTime()
      const toMs = context.to.getTime()
      const isDaily = klt === 101 || klt === 102 || klt === 103

      const pages: Buffer[] = []
      let truncated = false
      let httpStatus: number | undefined
      let contentType: string | undefined
      let firstUrl = ''

      const fetchSlice = async (sliceStart: Date, sliceEnd: Date): Promise<void> => {
        const params = new URLSearchParams({
          secid,
          klt: String(klt),
          fqt: '1',
          beg: compactDate(sliceStart),
          end: compactDate(sliceEnd),
          lmt: String(PAGE_LIMIT),
          fields1: 'f1,f2,f3,f4,f5,f6',
          fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
        })
        const url = `${ENDPOINT}?${params.toString()}`
        if (pages.length === 0) firstUrl = url
        const response = await fetchText(url, {
          timeoutMs: context.timeoutMs,
          retryLimit: context.retryLimit,
          maxBodyBytes: context.maxBodyBytes,
          headers: { 'user-agent': USER_AGENT, referer: EM_REFERER, accept: 'application/json' },
          signal: context.signal,
          minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
          proxyUrl: context.proxyUrl,
        })
        httpStatus = response.status
        contentType = response.headers['content-type']
        pages.push(response.body)
      }

      if (isDaily) {
        // 日/周/月线：整片窗口一次取完。
        await fetchSlice(context.from, context.to)
      } else {
        // 分钟线：东财接口没有游标，只能按时间切片。
        //
        // 关键约束：beg / end 只接受 YYYYMMDD（见 compactDate），**同一天内无法细分**。
        // 所以切片单位必须是「自然日」——若按「周期毫秒 × 500」切，同一天的多个切片会
        // 生成完全相同的 beg/end，等于把同一天重复拉 MAX_SLICES 次：请求白花钱，
        // 数据还补不全（每次 lmt=500 都只返回同样的前 500 根）。
        //
        // 一天的分钟线最多 240 根（4 小时交易 × 60），远小于 lmt=500，一天一请求不会截断。
        // 从 to 往 from 方向逐日切，超出 MAX_SLICES 只取最近部分并标记不完整。
        const DAY_MS = 86_400_000
        const dayCount = Math.max(1, Math.floor((toMs - fromMs) / DAY_MS) + 1)
        const daysToFetch = Math.min(dayCount, MAX_SLICES)
        if (dayCount > MAX_SLICES) truncated = true
        for (let i = 0; i < daysToFetch; i += 1) {
          const dayEnd = toMs - i * DAY_MS
          const dayStart = Math.max(fromMs, dayEnd - DAY_MS + 1)
          await fetchSlice(new Date(dayStart), new Date(dayEnd))
        }
      }

      return {
        request: { method: 'GET', url: redactUrl(firstUrl), params: { from: context.from.toISOString(), to: context.to.toISOString(), pages: pages.length } },
        httpStatus,
        contentType,
        body: mergeEmKlineBodies(pages),
        fetchedAt: new Date().toISOString(),
        complete: !truncated,
        ...(truncated ? { incompleteReason: `${kltPeriodName(klt)}最多回补最近 ${MAX_SLICES} 个自然日（受接口按日切片限制），当前窗口超出，仅取最近部分` } : {}),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      let payload: { data?: { name?: string; klines?: string[] } | null }
      try {
        payload = JSON.parse(body.toString('utf8')) as { data?: { name?: string; klines?: string[] } | null }
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      const klines = payload.data?.klines
      if (!Array.isArray(klines)) throw new Error('东方财富响应缺少 klines 数组')

      const secid = source.secid ?? '1.000001'
      const klt = source.klt ?? 101
      const symbol = payload.data?.name ?? secid
      // 币种按市场前缀推断；配置显式给了 unit 时以配置为准（优先）。
      const unit = source.unit ?? currencyOf(secid)
      const spanMs = periodSpanMs(klt)
      const facts: CandidateFact[] = []

      for (const line of klines) {
        const parts = line.split(',')
        if (parts.length < 8) continue
        const date = parts[0]
        const observedAt = observedAtOf(date, klt)
        // 单条日期无法解析：跳过该条、不抛错，整批仍返回其余记录；
        // 全部跳过时由引擎 emptyShape 判失败。
        if (!observedAt) continue
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, secid, klt, date }),
          symbol,
          unit,
          observedAt,
          period: date,
          fields: {
            date,
            open: toNumber(parts[1]),
            close: toNumber(parts[2]),
            high: toNumber(parts[3]),
            low: toNumber(parts[4]),
            volume: toNumber(parts[5]),
            turnover: toNumber(parts[6]),
            amplitude: toNumber(parts[7]),
          },
        }
        // 一根 K 线覆盖整段周期：只要它与请求窗口有交集就保留。
        // 只比收盘时刻会漏掉「窗口起点落在当天盘中」的那一根（日线永远落后一天）。
        const session = tickSessionMs(date, klt, spanMs)
        const ok = session
          ? inPeriodWindow(session.start, session.end, context.from, context.to)
          : true
        if (ok) facts.push(fact)
      }
      return facts
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const params = new URLSearchParams({
          secid: source.secid ?? '1.000001',
          klt: String(source.klt ?? 101),
          fqt: '1',
          lmt: '1',
          fields1: 'f1,f2,f3,f4,f5,f6',
          fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
        })
        const response = await fetchText(`${ENDPOINT}?${params.toString()}`, {
          timeoutMs: Math.min(context.timeoutMs, 8000),
          retryLimit: 0,
          maxBodyBytes: context.maxBodyBytes,
          headers: { 'user-agent': USER_AGENT, referer: EM_REFERER, accept: 'application/json' },
          signal: context.signal,
          minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
          proxyUrl: context.proxyUrl,
        })
        return { ok: response.status < 400, status: response.status }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
  }
}
