/**
 * 东方财富实时快照适配器：按 secid 取一条最新行情。
 *
 * 快照按「交易日」幂等：naturalKey 只含来源、secid 与北京时间交易日，
 * 同一天重复抓取覆盖同一条；observedAt 才是行情时点（f86，Unix 秒）。
 * symbol 用响应里的证券名称（f58），与东财日线 K 线的 data.name 同口径，便于跨源对账。
 * 请求只经 core/fetch.ts 的 fetchText；parse 是纯函数，不联网、不读文件。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, EmQuoteSource } from './types.ts'
import { EM_REFERER, USER_AGENT, finiteNumber, inWindow, isoFromMs } from './shared.ts'

const ENDPOINT = 'https://push2.eastmoney.com/api/qt/stock/get'
/** 只取本适配器真正用到的字段，少一个字节是一点；f59 是价格小数位，f86 是行情时间。 */
const FIELDS = 'f43,f44,f45,f46,f47,f48,f57,f58,f59,f60,f86'
const DEFAULT_MIN_INTERVAL_MS = 1500
/** 东财固定 +08:00；不能用机器本地时区，否则同一条快照在不同机器上落到不同交易日。 */
const CN_OFFSET_MS = 8 * 3_600_000

type Quote = Record<string, unknown>

function currencyOf(secid: string): string {
  const market = secid.split('.')[0]
  if (market === '116') return 'HKD'
  if (market === '105' || market === '106' || market === '107') return 'USD'
  return 'CNY'
}

function quoteOf(body: Buffer): Quote | undefined {
  let payload: { data?: Quote | null }
  try {
    payload = JSON.parse(body.toString('utf8')) as { data?: Quote | null }
  } catch (error) {
    throw new Error(`东财快照响应不是合法 JSON：${errorMessage(error)}`)
  }
  return payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : undefined
}

/** f43 等价格是放大 10^f59 的整数；f59 缺失或为 0 时不缩放。 */
function scalePrice(value: unknown, power: number): number | undefined {
  const n = finiteNumber(value)
  return n === undefined ? undefined : n / 10 ** power
}

function tradingDayOf(epochMs: number): string {
  // 先平移到东八区再取 UTC 日期，等价于按 +08:00 格式化，且不受运行环境影响。
  return new Date(epochMs + CN_OFFSET_MS).toISOString().slice(0, 10)
}

export function createEmQuoteAdapter(source: EmQuoteSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const secid = source.secid ?? '1.000001'
      const params = new URLSearchParams({ secid, fields: FIELDS })
      const url = `${ENDPOINT}?${params.toString()}`
      const response = await fetchText(url, {
        timeoutMs: context.timeoutMs,
        retryLimit: context.retryLimit,
        maxBodyBytes: context.maxBodyBytes,
        headers: { 'user-agent': USER_AGENT, referer: EM_REFERER, accept: 'application/json' },
        signal: context.signal,
        minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
        proxyUrl: context.proxyUrl,
      })
      // 快照接口在证券不存在/停牌时会返回 data:null 或缺 f43/f86；
      // 这是「有响应但没数据」而非传输失败，必须在 RawFetch 上显式标记，不能静默当成功。
      let reason: string | undefined
      try {
        const quote = quoteOf(response.body)
        if (!quote || finiteNumber(quote.f43) === undefined || finiteNumber(quote.f86) === undefined) {
          reason = '快照接口未返回该证券'
        }
      } catch {
        // 结构漂移交给 parse 抛错，这里只负责“有响应但没数据”的标记。
      }
      return {
        request: { method: 'GET', url: redactUrl(url), params: { from: context.from.toISOString(), to: context.to.toISOString() } },
        httpStatus: response.status,
        contentType: response.headers['content-type'],
        body: response.body,
        fetchedAt: new Date().toISOString(),
        complete: reason === undefined,
        ...(reason ? { incompleteReason: reason } : {}),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      const quote = quoteOf(body)
      if (!quote) return []
      const secid = source.secid ?? '1.000001'
      const epochSec = finiteNumber(quote.f86)
      // 行情时间是身份与跨源对账的基础，缺失时整条丢弃，不用抓取时间顶替。
      if (epochSec === undefined || epochSec <= 0) return []
      if (finiteNumber(quote.f43) === undefined) return []

      const rawPower = finiteNumber(quote.f59)
      const power = rawPower === undefined ? 0 : Math.max(0, Math.trunc(rawPower))
      const observedAt = isoFromMs(epochSec * 1000)
      const tradingDay = tradingDayOf(epochSec * 1000)
      const fields: Record<string, unknown> = {}
      const priceFields: Array<[string, unknown]> = [
        ['close', quote.f43],
        ['high', quote.f44],
        ['low', quote.f45],
        ['open', quote.f46],
        ['prevClose', quote.f60],
      ]
      for (const [name, value] of priceFields) {
        const scaled = scalePrice(value, power)
        if (scaled !== undefined) fields[name] = scaled
      }
      // 成交量（手）与成交额（元）不是价格，不要按 f59 缩放。
      const volume = finiteNumber(quote.f47)
      const turnover = finiteNumber(quote.f48)
      if (volume !== undefined) fields.volume = volume
      if (turnover !== undefined) fields.turnover = turnover
      if (Object.keys(fields).length === 0) return []

      const name = typeof quote.f58 === 'string' && quote.f58.trim() !== '' ? quote.f58.trim() : secid
      const fact: CandidateFact = {
        naturalKey: stableStringify({ source: source.id, secid, tradingDay }),
        symbol: name,
        unit: source.unit ?? currencyOf(secid),
        observedAt,
        period: tradingDay,
        fields,
      }
      // 快照是时点数据；日粒度只体现在 naturalKey / period，窗口仍按行情时点过滤。
      return inWindow(fact.observedAt, fact.publishedAt, context.from, context.to) ? [fact] : []
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const params = new URLSearchParams({ secid: source.secid ?? '1.000001', fields: FIELDS })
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
