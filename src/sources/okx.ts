/**
 * OKX 现货 K 线适配器（公开接口，无需密钥）。
 * 注意：OKX 返回的 data 按时间倒序，解析时统一按 openTime 升序。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { CollectorError, errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, OkxSource } from './types.ts'
import { USER_AGENT, inWindow, isoFromMs, toNumber } from './shared.ts'

const ENDPOINT = 'https://www.okx.com/api/v5/market/candles'
/** OKX candles 单页上限 100 根。 */
const PAGE_LIMIT = 100
/** 最多翻 40 页：4000 根。 */
const MAX_PAGES = 40
const DEFAULT_MIN_INTERVAL_MS = 1000

/** OKX bar → 周期毫秒。3M 按 90 天算，与接口的大致自然月口径对齐。 */
const BAR_MS: Record<string, number> = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1H': 3_600_000, '2H': 7_200_000, '4H': 14_400_000, '6H': 21_600_000, '12H': 43_200_000,
  '1D': 86_400_000, '2D': 172_800_000, '3D': 259_200_000,
  '1W': 604_800_000, '1M': 2_592_000_000, '3M': 7_776_000_000,
}

/** 配置里写了不支持的 bar 时明确报错：静默按 1h 算会同时写错 period 与 observedAt。 */
function barMsOf(bar: string): number {
  const ms = BAR_MS[bar]
  if (ms === undefined) {
    throw new CollectorError(
      'COLLECTOR_UNSUPPORTED_INTERVAL',
      `OKX 不支持周期 ${bar}；支持的周期：${Object.keys(BAR_MS).join(' / ')}`,
    )
  }
  return ms
}

/** BTC-USDT → BTCUSDT。 */
function normalizeSymbol(instId: string): string {
  return instId.toUpperCase().replaceAll('-', '')
}

/**
 * 从交易对后缀推断计价币（与 Binance 同款后缀表，在本文件内实现避免跨来源耦合）。
 * 原来的 `symbol.slice(-4)` 会把 BTCEUR 截成 CEUR，单位口径随交易对长度漂移。
 */
function quoteAsset(symbol: string): string {
  const upper = symbol.toUpperCase()
  const known = ['USDT', 'USDC', 'FDUSD', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY']
  for (const candidate of known) {
    if (upper.endsWith(candidate)) return candidate
  }
  return upper.slice(-4)
}

export function createOkxAdapter(source: OkxSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const instId = source.symbol ?? 'BTC-USDT'
      const bar = source.interval ?? '1H'
      const fromMs = context.from.getTime()
      let cursor = context.to.getTime()
      const rowsByTs = new Map<string, unknown[]>()
      let truncated = false
      let httpStatus: number | undefined
      let contentType: string | undefined
      let firstUrl = ''

      // 从窗口右端往左翻：上一页最早那根的 ts 作为下一页的 after 游标。
      // after/before 方向依据 OKX 官方文档语义（after 返回早于该时间戳的更旧数据），
      // 未用真实网络实测确认；上线前应跑 scripts/live-check.mjs 复核两页边界有无重复/漏根。
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const params = new URLSearchParams({
          instId,
          bar,
          after: String(cursor),
          before: String(fromMs),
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
        let payload: { data?: unknown[][] }
        try {
          payload = JSON.parse(response.body.toString('utf8')) as { data?: unknown[][] }
        } catch (error) {
          throw new Error(`OKX 响应不是合法 JSON：${errorMessage(error)}`)
        }
        const rows = Array.isArray(payload.data) ? payload.data : []
        if (rows.length === 0) break
        for (const row of rows) {
          const ts = String((row as unknown[])[0] ?? '')
          if (ts) rowsByTs.set(ts, row as unknown[])
        }
        const oldest = toNumber((rows[rows.length - 1] as unknown[])?.[0]) // 倒序，末项即最早
        if (!Number.isFinite(oldest) || oldest <= fromMs) break
        if (rows.length < PAGE_LIMIT) break
        cursor = oldest
        if (page === MAX_PAGES - 1) truncated = true
      }

      // 合并后仍保持倒序输出，与单页时 parse 看到的形状一致（parse 内部自己会排序）。
      const merged = [...rowsByTs.values()].sort((a, b) => toNumber(b[0]) - toNumber(a[0]))
      const body = Buffer.from(JSON.stringify({ code: '0', msg: '', data: merged }), 'utf8')
      return {
        request: { method: 'GET', url: redactUrl(firstUrl), params: { from: context.from.toISOString(), to: context.to.toISOString(), pages: rowsByTs.size > 0 ? Math.ceil(rowsByTs.size / PAGE_LIMIT) : 0 } },
        httpStatus,
        contentType,
        body,
        fetchedAt: new Date().toISOString(),
        complete: !truncated,
        ...(truncated ? { incompleteReason: `已取 ${MAX_PAGES} 页（${MAX_PAGES * PAGE_LIMIT} 根）仍未覆盖整个窗口，请缩短回补天数或改用更大周期` } : {}),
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
      const barMs = barMsOf(bar)
      const facts: CandidateFact[] = []

      for (const row of rows) {
        const openTimeMs = toNumber(row[0])
        if (!Number.isFinite(openTimeMs)) continue
        const openTime = isoFromMs(openTimeMs)
        const closeTime = isoFromMs(openTimeMs + barMs - 1)
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, symbol, interval: bar, openTime }),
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
            turnover: toNumber(row[7]),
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
