/**
 * OKX 现货 K 线适配器（公开接口，无需密钥）。
 * 注意：OKX 返回的 data 按时间倒序，解析时统一按 openTime 升序。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, OkxSource } from './types.ts'
import { USER_AGENT, clampLimit, inWindow, isoFromMs, toNumber } from './shared.ts'

const ENDPOINT = 'https://www.okx.com/api/v5/market/candles'
const MAX_LIMIT = 500
const DEFAULT_LIMIT = 100
const DEFAULT_MIN_INTERVAL_MS = 1000

const BAR_MS: Record<string, number> = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1H': 3_600_000, '4H': 14_400_000, '1D': 86_400_000, '1W': 604_800_000, '1M': 2_592_000_000,
}

/** BTC-USDT → BTCUSDT。 */
function normalizeSymbol(instId: string): string {
  return instId.toUpperCase().replaceAll('-', '')
}

export function createOkxAdapter(source: OkxSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const instId = source.symbol ?? 'BTC-USDT'
      const bar = source.interval ?? '1H'
      const params = new URLSearchParams({
        instId,
        bar,
        after: String(context.to.getTime()),
        before: String(context.from.getTime()),
        limit: String(clampLimit(undefined, DEFAULT_LIMIT, MAX_LIMIT)),
      })
      const url = `${ENDPOINT}?${params.toString()}`
      const response = await fetchText(url, {
        timeoutMs: context.timeoutMs,
        retryLimit: context.retryLimit,
        maxBodyBytes: context.maxBodyBytes,
        headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
        signal: context.signal,
        minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
        proxyUrl: context.proxyUrl,
      })
      return {
        request: { method: 'GET', url: redactUrl(url), params: { from: context.from.toISOString(), to: context.to.toISOString() } },
        httpStatus: response.status,
        contentType: response.headers['content-type'],
        body: response.body,
        fetchedAt: new Date().toISOString(),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      let payload: { data?: unknown[][] }
      try {
        payload = JSON.parse(body.toString('utf8')) as { data?: unknown[][] }
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      const rows = Array.isArray(payload.data) ? [...payload.data] : []
      // OKX 默认倒序，按开盘时间升序排列。
      rows.sort((a, b) => toNumber(a[0]) - toNumber(b[0]))

      const instId = source.symbol ?? 'BTC-USDT'
      const symbol = normalizeSymbol(instId)
      const bar = source.interval ?? '1H'
      const barMs = BAR_MS[bar] ?? 3_600_000
      const facts: CandidateFact[] = []

      for (const row of rows) {
        const openTimeMs = toNumber(row[0])
        if (!Number.isFinite(openTimeMs)) continue
        const openTime = isoFromMs(openTimeMs)
        const closeTime = isoFromMs(openTimeMs + barMs - 1)
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, symbol, interval: bar, openTime }),
          symbol,
          unit: symbol.endsWith('USDT') ? 'USDT' : symbol.slice(-4),
          observedAt: closeTime,
          period: `${openTime}/${closeTime}`,
          fields: {
            open: toNumber(row[1]),
            high: toNumber(row[2]),
            low: toNumber(row[3]),
            close: toNumber(row[4]),
            volume: toNumber(row[5]),
            quoteVolume: toNumber(row[7]),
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
          instId: source.symbol ?? 'BTC-USDT',
          bar: source.interval ?? '1H',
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
