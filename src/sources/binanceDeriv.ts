/**
 * Binance U 本位合约衍生品适配器：资金费率（8 小时结算点）与持仓量历史（等间隔采样点）。
 *
 * 两类数据都是「时点值」而非区间 K 线：period 就是结算/采样时刻，自然键只含
 * 来源、标的币、dataset 与该时点，绝不带价格/成交量/抓取时间，重放归档身份稳定。
 * symbol 统一写标的币（BTCUSDT → BTC），让跨源对账按同一标的分组。
 * 请求只经 core/fetch.ts 的 fetchText；parse 是纯函数，不联网、不读文件。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, BinanceDerivSource } from './types.ts'
import { USER_AGENT, finiteNumber, inWindow, isoFromMs } from './shared.ts'

const FUNDING_ENDPOINT = 'https://fapi.binance.com/fapi/v1/fundingRate'
const OI_ENDPOINT = 'https://fapi.binance.com/futures/data/openInterestHist'
/** 两个接口各自的服务端单页上限；按上限判断「还有下一页」才不会提前停。 */
const FUNDING_PAGE_LIMIT = 1000
const OI_PAGE_LIMIT = 500
/** 20 页足够覆盖 1h × 1 年的持仓量；触顶必须显式报不完整，不能静默截断。 */
const MAX_PAGES = 20
const DEFAULT_MIN_INTERVAL_MS = 1000
const DEFAULT_INTERVAL = '1h'
const ALLOWED_INTERVALS = new Set(['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'])
/** 与 binance.ts 现货后缀表一致；本文件自带一份，不跨文件 import 改动他人领地。 */
const QUOTE_ASSETS = ['USDT', 'USDC', 'FDUSD', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY']

type Dataset = 'funding' | 'openInterest'

function quoteAsset(contract: string): string {
  const upper = contract.toUpperCase()
  for (const candidate of QUOTE_ASSETS) {
    if (upper.endsWith(candidate)) return candidate
  }
  return upper.slice(-4)
}

/** 剥离计价币后缀得到标的币：BTCUSDT → BTC。空串说明整个名字就是标的币，原样返回。 */
function baseAsset(contract: string): string {
  const upper = contract.toUpperCase()
  for (const candidate of QUOTE_ASSETS) {
    if (upper.endsWith(candidate) && upper.length > candidate.length) {
      return upper.slice(0, -candidate.length)
    }
  }
  return upper
}

function datasetOf(source: BinanceDerivSource): Dataset {
  return source.dataset === 'openInterest' ? 'openInterest' : 'funding'
}

/**
 * 持仓量周期必须落在服务端白名单里。传错值时静默回退会让用户以为拿到的是 5m 数据，
 * 实际是 1h，因此回退理由会一路带到 RawFetch.incompleteReason。
 */
function intervalOf(source: BinanceDerivSource): { value: string; fallback: boolean } {
  const raw = (source.interval ?? DEFAULT_INTERVAL).trim()
  if (ALLOWED_INTERVALS.has(raw)) return { value: raw, fallback: false }
  return { value: DEFAULT_INTERVAL, fallback: true }
}

function parseRows(body: Buffer, label: string): unknown[] {
  let rows: unknown
  try {
    rows = JSON.parse(body.toString('utf8'))
  } catch (error) {
    throw new Error(`${label} 响应不是合法 JSON：${errorMessage(error)}`)
  }
  if (!Array.isArray(rows)) throw new Error(`${label} 响应缺少数组`)
  return rows
}

function rowObject(entry: unknown): Record<string, unknown> | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  return entry as Record<string, unknown>
}

export function createBinanceDerivAdapter(source: BinanceDerivSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const dataset = datasetOf(source)
      const contract = (source.symbol ?? 'BTCUSDT').toUpperCase()
      const interval = intervalOf(source)
      const timeKey = dataset === 'funding' ? 'fundingTime' : 'timestamp'
      const endpoint = dataset === 'funding' ? FUNDING_ENDPOINT : OI_ENDPOINT
      const pageLimit = dataset === 'funding' ? FUNDING_PAGE_LIMIT : OI_PAGE_LIMIT
      const toMs = context.to.getTime()
      let cursor = context.from.getTime()
      const collected: unknown[] = []
      const seen = new Set<number>()
      const reasons: string[] = []
      let truncated = false
      let pagesFetched = 0
      let httpStatus: number | undefined
      let contentType: string | undefined
      let firstUrl = ''

      if (dataset === 'openInterest' && interval.fallback) {
        reasons.push(`持仓量周期「${source.interval ?? ''}」不在白名单（5m/15m/30m/1h/2h/4h/6h/12h/1d），已回退为 ${DEFAULT_INTERVAL}`)
      }

      // 从窗口左端向前翻：上一页最后一条的时间 + 1ms 作为下一页 startTime，覆盖到右端为止。
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const params = new URLSearchParams({
          symbol: contract,
          startTime: String(cursor),
          endTime: String(toMs),
          limit: String(pageLimit),
          ...(dataset === 'openInterest' ? { period: interval.value } : {}),
        })
        const url = `${endpoint}?${params.toString()}`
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
        pagesFetched += 1
        const rows = parseRows(response.body, 'Binance 合约')
        if (rows.length === 0) break

        let lastTs: number | undefined
        for (const entry of rows) {
          const row = rowObject(entry)
          if (!row) continue
          const ts = finiteNumber(row[timeKey])
          if (ts === undefined) continue
          // 翻页边界可能重复同一时点；按时间戳去重，避免同一自然键进两页。
          if (!seen.has(ts)) {
            seen.add(ts)
            collected.push(row)
          }
          lastTs = ts
        }
        if (lastTs === undefined) break
        const nextCursor = lastTs + 1
        if (nextCursor <= cursor || nextCursor > toMs) break
        cursor = nextCursor
        if (rows.length < pageLimit) break // 不满一页 = 已到末尾
        if (page === MAX_PAGES - 1) truncated = true
      }

      if (truncated) {
        reasons.push(`已取 ${MAX_PAGES} 页仍未覆盖整个窗口，仅返回最近部分，请缩短回补天数`)
      }

      return {
        request: {
          method: 'GET',
          url: redactUrl(firstUrl),
          params: { from: context.from.toISOString(), to: context.to.toISOString(), dataset, pages: pagesFetched },
        },
        httpStatus,
        contentType,
        body: Buffer.from(JSON.stringify(collected), 'utf8'),
        fetchedAt: new Date().toISOString(),
        complete: reasons.length === 0,
        ...(reasons.length > 0 ? { incompleteReason: reasons.join('；') } : {}),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      const dataset = datasetOf(source)
      const contract = (source.symbol ?? 'BTCUSDT').toUpperCase()
      const symbol = baseAsset(contract)
      const unit = source.unit ?? quoteAsset(contract)
      const timeKey = dataset === 'funding' ? 'fundingTime' : 'timestamp'
      const rows = parseRows(body, 'Binance 合约')
      const facts: CandidateFact[] = []

      for (const entry of rows) {
        const row = rowObject(entry)
        if (!row) continue
        const ts = finiteNumber(row[timeKey])
        if (ts === undefined) continue
        // 时点值没有开闭区间，period 直接取结算/采样时刻，不编造 K 线区间。
        const point = isoFromMs(ts)
        const fields: Record<string, unknown> = {}

        if (dataset === 'funding') {
          const rate = finiteNumber(row.fundingRate)
          if (rate === undefined) continue
          fields.fundingRate = rate
        } else {
          const oi = finiteNumber(row.sumOpenInterest)
          if (oi === undefined) continue
          // 名义价值是独立指标：缺失时只丢这一列，持仓量本身仍是有效观测。
          const value = finiteNumber(row.sumOpenInterestValue)
          fields.openInterest = oi
          if (value !== undefined) fields.openInterestValue = value
        }

        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, symbol, dataset, point }),
          symbol,
          unit,
          observedAt: point,
          period: point,
          fields,
        }
        // 时点数据用 inWindow；只有覆盖整段周期的日/周/月 K 线才需要 inPeriodWindow。
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
      }
      return facts
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const dataset = datasetOf(source)
        const toMs = context.to.getTime()
        const params = new URLSearchParams({
          symbol: (source.symbol ?? 'BTCUSDT').toUpperCase(),
          limit: '1',
          startTime: String(Math.max(0, toMs - 86_400_000)),
          endTime: String(toMs),
          ...(dataset === 'openInterest' ? { period: intervalOf(source).value } : {}),
        })
        const endpoint = dataset === 'funding' ? FUNDING_ENDPOINT : OI_ENDPOINT
        const response = await fetchText(`${endpoint}?${params.toString()}`, {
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
