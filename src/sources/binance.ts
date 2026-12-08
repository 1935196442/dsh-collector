/**
 * Binance 现货 K 线适配器（公开接口，无需密钥）。
 * 请求只经 core/fetch.ts 的 fetchText；parse 为纯函数，可被归档重放复用。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, BinanceSource } from './types.ts'
import { USER_AGENT, inWindow, isoFromMs, toNumber } from './shared.ts'
import { extractJsonArray, mergeJsonArrays } from './paging.ts'

const ENDPOINT = 'https://api.binance.com/api/v3/klines'
/** Binance 单次实际上限 1000 根。 */
const PAGE_LIMIT = 1000
/** 最多翻 20 页：2 万根，覆盖 1h × 365 天足够。 */
const MAX_PAGES = 20
const DEFAULT_MIN_INTERVAL_MS = 1000

/** 从交易对后缀推断计价币，如 BTCUSDT → USDT。 */
function quoteAsset(symbol: string): string {
  const upper = symbol.toUpperCase()
  const known = ['USDT', 'USDC', 'FDUSD', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY']
  for (const candidate of known) {
    if (upper.endsWith(candidate)) return candidate
  }
  return upper.slice(-4)
}

export function createBinanceAdapter(source: BinanceSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const symbol = (source.symbol ?? 'BTCUSDT').toUpperCase()
      const interval = source.interval ?? '1h'
      const toMs = context.to.getTime()
      let cursor = context.from.getTime()
      const pages: Buffer[] = []
      let truncated = false
      let httpStatus: number | undefined
      let contentType: string | undefined
      let firstUrl = ''

      for (let page = 0; ; page += 1) {
        if (page >= MAX_PAGES) { truncated = true; break }
        const params = new URLSearchParams({
          symbol,
          interval,
          startTime: String(cursor),
          endTime: String(toMs),
          limit: String(PAGE_LIMIT),
        })
        const url = `${ENDPOINT}?${params.toString()}`
        if (page === 0) firstUrl = url
        const response = await fetchText(url, {
          timeoutMs: context.timeoutMs,
          retryLimit: context.retryLimit,
          maxBodyBytes: context.maxBodyBytes,
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
          signal: context.signal,
          minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
          proxyUrl: context.proxyUrl,
        })
        httpStatus = response.status
        contentType = response.headers['content-type']
        const rows = extractJsonArray(response.body, 'Binance')
        pages.push(response.body)
        if (rows.length === 0) break
        const last = rows[rows.length - 1] as unknown[]
        const lastClose = toNumber(last?.[6])
        if (!Number.isFinite(lastClose)) break
        cursor = lastClose + 1 // 下一根从上一根收盘后 1ms 开始
        if (cursor > toMs) break
        if (rows.length < PAGE_LIMIT) break // 不满一页 = 已到末尾
      }

      return {
        request: { method: 'GET', url: redactUrl(firstUrl), params: { from: context.from.toISOString(), to: context.to.toISOString(), pages: pages.length } },
        httpStatus,
        contentType,
        body: mergeJsonArrays(pages),
        fetchedAt: new Date().toISOString(),
        complete: !truncated,
        ...(truncated ? { incompleteReason: `已取 ${MAX_PAGES} 页（${MAX_PAGES * PAGE_LIMIT} 根）仍未覆盖整个窗口，请缩短回补天数或改用更大周期` } : {}),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      let rows: unknown
      try {
        rows = JSON.parse(body.toString('utf8'))
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      if (!Array.isArray(rows)) throw new Error('Binance 响应缺少 K 线数组')

      const symbol = (source.symbol ?? 'BTCUSDT').toUpperCase()
      const interval = source.interval ?? '1h'
      const facts: CandidateFact[] = []

      for (const entry of rows) {
        const row = entry as unknown[]
        const openTimeMs = toNumber(row[0])
        const closeTimeMs = toNumber(row[6])
        if (!Number.isFinite(openTimeMs)) continue
        const openTime = isoFromMs(openTimeMs)
        const closeTime = Number.isFinite(closeTimeMs) ? isoFromMs(closeTimeMs) : openTime
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, symbol, interval, openTime }),
          symbol,
          unit: quoteAsset(symbol),
          observedAt: closeTime,
          period: `${openTime}/${closeTime}`,
          fields: {
            open: toNumber(row[1]),
            high: toNumber(row[2]),
            low: toNumber(row[3]),
            close: toNumber(row[4]),
            volume: toNumber(row[5]),
            quoteVolume: toNumber(row[7]),
            trades: toNumber(row[8]),
            openTime,
            closeTime,
          },
        }
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
      }
      return facts
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const params = new URLSearchParams({
          symbol: (source.symbol ?? 'BTCUSDT').toUpperCase(),
          interval: source.interval ?? '1h',
          limit: '1',
        })
        const response = await fetchText(`${ENDPOINT}?${params.toString()}`, {
          timeoutMs: Math.min(context.timeoutMs, 8000),
          retryLimit: 0,
          maxBodyBytes: context.maxBodyBytes,
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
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
