/**
 * OKX 衍生品适配器：资金费率历史与合约持仓量统计。
 *
 * 两个接口的 wire 形状不同：funding-rate-history 的 data 是对象数组，
 * rubik/open-interest-volume 的 data 是 [时间戳, 持仓量, 成交量] 二维数组。
 * symbol 统一写标的币（BTC-USDT-SWAP → BTC），让跨源对账按同一标的分组；
 * 自然键只含来源、标的币、dataset 与时点，绝不带易变值。
 * 请求只经 core/fetch.ts 的 fetchText；parse 是纯函数，不联网、不读文件。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, OkxDerivSource } from './types.ts'
import { USER_AGENT, finiteNumber, inWindow, isoFromMs } from './shared.ts'

const FUNDING_ENDPOINT = 'https://www.okx.com/api/v5/public/funding-rate-history'
const OI_ENDPOINT = 'https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume'
/** funding-rate-history 单页最多 100 条；rubik 统计接口一次返回整个窗口。 */
const FUNDING_PAGE_LIMIT = 100
/** 40 页 = 4000 条 8 小时费率，足够覆盖一年多；触顶必须标记不完整。 */
const MAX_PAGES = 40
const DEFAULT_MIN_INTERVAL_MS = 1000
const DEFAULT_INTERVAL = '1H'
/** OKX rubik 统计周期；与现货 K 线表分开维护，避免大小写/口径混用。 */
const ALLOWED_INTERVALS = new Set(['5m', '15m', '30m', '1H', '2H', '4H', '6H', '12H', '1D', '1W', '1M'])

type Dataset = 'funding' | 'openInterest'
type Row = Record<string, unknown>

function datasetOf(source: OkxDerivSource): Dataset {
  return source.dataset === 'openInterest' ? 'openInterest' : 'funding'
}

function intervalOf(source: OkxDerivSource): { value: string; fallback: boolean } {
  const raw = (source.interval ?? DEFAULT_INTERVAL).trim()
  if (ALLOWED_INTERVALS.has(raw)) return { value: raw, fallback: false }
  return { value: DEFAULT_INTERVAL, fallback: true }
}

/** BTC-USDT-SWAP → BTC。标的是第一段；不要把 -SWAP 当成计价币。 */
function baseAsset(instId: string): string {
  return instId.toUpperCase().split('-')[0]
}

/** BTC-USDT-SWAP → USDT。合约计价币是中间那段，与 symbol 的标的币分开。 */
function quoteAsset(instId: string): string {
  const parts = instId.toUpperCase().split('-')
  return parts[1] ?? parts[parts.length - 1] ?? 'USDT'
}

function rowObject(entry: unknown): Row | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  return entry as Row
}

function parsePayload(body: Buffer, label: string): { code?: string; msg?: string; data?: unknown[] } {
  let payload: { code?: string; msg?: string; data?: unknown[] }
  try {
    payload = JSON.parse(body.toString('utf8')) as { code?: string; msg?: string; data?: unknown[] }
  } catch (error) {
    throw new Error(`${label} 响应不是合法 JSON：${errorMessage(error)}`)
  }
  if (!Array.isArray(payload.data)) throw new Error(`${label} 响应缺少 data 数组`)
  return payload
}

export function createOkxDerivAdapter(source: OkxDerivSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const dataset = datasetOf(source)
      const instId = (source.symbol ?? 'BTC-USDT-SWAP').toUpperCase()
      const interval = intervalOf(source)
      const fromMs = context.from.getTime()
      const toMs = context.to.getTime()
      const reasons: string[] = []
      let httpStatus: number | undefined
      let contentType: string | undefined
      let firstUrl = ''

      if (dataset === 'openInterest' && interval.fallback) {
        reasons.push(`持仓量周期「${source.interval ?? ''}」不在白名单（5m/15m/30m/1H/2H/4H/6H/12H/1D/1W/1M），已回退为 ${DEFAULT_INTERVAL}`)
      }

      if (dataset === 'funding') {
        // 从窗口右端往左翻：before 作游标，after 限制下界，避免把窗口外历史一起拉回来。
        // 该方向按 wire 约定实现，未做真实分页实测；若接口方向相反需复核游标语义。
        let cursor = toMs
        const rowsByTs = new Map<number, Row>()
        let truncated = false
        let pagesFetched = 0

        for (let page = 0; page < MAX_PAGES; page += 1) {
          const params = new URLSearchParams({
            instId,
            before: String(cursor),
            after: String(fromMs),
            limit: String(FUNDING_PAGE_LIMIT),
          })
          const url = `${FUNDING_ENDPOINT}?${params.toString()}`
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
          const payload = parsePayload(response.body, 'OKX 资金费率')
          const rows = payload.data ?? []
          if (rows.length === 0) break

          let oldest = Number.POSITIVE_INFINITY
          for (const entry of rows) {
            const row = rowObject(entry)
            if (!row) continue
            const ts = finiteNumber(row.fundingTime)
            if (ts === undefined) continue
            // 按结算时刻去重：相邻页若重复同一条，自然键相同，合并后只留一份。
            if (!rowsByTs.has(ts)) rowsByTs.set(ts, row)
            if (ts < oldest) oldest = ts
          }
          if (!Number.isFinite(oldest) || oldest <= fromMs || oldest >= cursor) break
          if (rows.length < FUNDING_PAGE_LIMIT) break
          cursor = oldest
          if (page === MAX_PAGES - 1) truncated = true
        }

        if (truncated) {
          reasons.push(`已取 ${MAX_PAGES} 页资金费率仍未覆盖整个窗口，仅返回最近部分，请缩短回补天数`)
        }
        // 合并后按时间升序，parse 看到的顺序与单页时一致。
        const merged = [...rowsByTs.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, row]) => row)
        return {
          request: { method: 'GET', url: redactUrl(firstUrl), params: { from: context.from.toISOString(), to: context.to.toISOString(), dataset, pages: pagesFetched } },
          httpStatus,
          contentType,
          body: Buffer.from(JSON.stringify({ code: '0', msg: '', data: merged }), 'utf8'),
          fetchedAt: new Date().toISOString(),
          complete: reasons.length === 0,
          ...(reasons.length > 0 ? { incompleteReason: reasons.join('；') } : {}),
        }
      }

      // rubik 统计接口按币种 + 周期查询；begin/end 收窄窗口，parse 再按时点过滤一次。
      const params = new URLSearchParams({
        ccy: baseAsset(instId),
        period: interval.value,
        begin: String(fromMs),
        end: String(toMs),
      })
      const url = `${OI_ENDPOINT}?${params.toString()}`
      firstUrl = url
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
      return {
        request: { method: 'GET', url: redactUrl(firstUrl), params: { from: context.from.toISOString(), to: context.to.toISOString(), dataset } },
        httpStatus,
        contentType,
        body: response.body,
        fetchedAt: new Date().toISOString(),
        complete: reasons.length === 0,
        ...(reasons.length > 0 ? { incompleteReason: reasons.join('；') } : {}),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      const dataset = datasetOf(source)
      const instId = (source.symbol ?? 'BTC-USDT-SWAP').toUpperCase()
      const symbol = baseAsset(instId)
      const unit = source.unit ?? quoteAsset(instId)
      const payload = parsePayload(body, 'OKX 合约')
      const rows = payload.data ?? []
      const facts: CandidateFact[] = []
      const seen = new Set<number>()

      // rubik 接口返回顺序不保证；先整理成 {ts, fields} 再按时间升序输出。
      const points: Array<{ ts: number; fields: Record<string, unknown> }> = []
      for (const entry of rows) {
        if (dataset === 'funding') {
          const row = rowObject(entry)
          if (!row) continue
          const ts = finiteNumber(row.fundingTime)
          const rate = finiteNumber(row.fundingRate)
          // fundingRate 是必填业务字段；缺失/非法的单行跳过，不让整批失效。
          if (ts === undefined || rate === undefined) continue
          const fields: Record<string, unknown> = { fundingRate: rate }
          // 实际费率可能与预估不同；只有接口给了才写，缺失不伪造。
          const realized = finiteNumber(row.realizedRate)
          if (realized !== undefined) fields.realizedRate = realized
          points.push({ ts, fields })
        } else {
          // data 里的行是数组而非对象：[ts, openInterest, 成交量]。
          // 第三列按统一口径写 turnover（成交额键），不另造 volume。
          const arrayRow = Array.isArray(entry) ? entry as unknown[] : undefined
          if (!arrayRow) continue
          const ts = finiteNumber(arrayRow[0])
          const oi = finiteNumber(arrayRow[1])
          if (ts === undefined || oi === undefined) continue
          // 成交额缺失（null / '-' / 空串）时只丢这一列、保留持仓量这一点：
          // 持仓量本身仍是有效观测，用 0 顶替才会让成交额统计凭空多出一堆 0。
          const turnover = finiteNumber(arrayRow[2])
          points.push({ ts, fields: turnover === undefined ? { openInterest: oi } : { openInterest: oi, turnover } })
        }
      }
      points.sort((a, b) => a.ts - b.ts)

      for (const { ts, fields } of points) {
        if (seen.has(ts)) continue
        seen.add(ts)
        // 费率结算与持仓量采样都是时点口径，period 直接取该时点，不编造区间。
        const point = isoFromMs(ts)
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, symbol, dataset, point }),
          symbol,
          unit,
          observedAt: point,
          period: point,
          fields,
        }
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
      }
      return facts
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const instId = (source.symbol ?? 'BTC-USDT-SWAP').toUpperCase()
        const toMs = context.to.getTime()
        const params = datasetOf(source) === 'funding'
          ? new URLSearchParams({
            instId,
            before: String(toMs),
            after: String(Math.max(0, toMs - 86_400_000)),
            limit: '1',
          })
          : new URLSearchParams({
            ccy: baseAsset(instId),
            period: intervalOf(source).value,
            begin: String(Math.max(0, toMs - 86_400_000)),
            end: String(toMs),
          })
        const endpoint = datasetOf(source) === 'funding' ? FUNDING_ENDPOINT : OI_ENDPOINT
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
