/**
 * 东方财富 A 股 / 指数 K 线适配器（公开接口，无需密钥）。
 * 请求需带 user-agent 与 referer；parse 为纯函数，可被归档重放复用。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, SourceConfig } from './types.ts'
import { EM_REFERER, USER_AGENT, clampLimit, inWindow, toNumber } from './shared.ts'

const ENDPOINT = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
const MAX_LIMIT = 500
const DEFAULT_LIMIT = 100
const DEFAULT_MIN_INTERVAL_MS = 1500

function compactDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/** 日线收盘口径：交易日 15:00 +08:00 对应的 UTC 时间。 */
function dailyCloseIso(date: string): string {
  return new Date(`${date}T15:00:00+08:00`).toISOString()
}

export function createEastmoneyAdapter(source: SourceConfig): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const secid = source.secid ?? '1.000001'
      const klt = source.klt ?? 101
      const params = new URLSearchParams({
        secid,
        klt: String(klt),
        fqt: '1',
        beg: compactDate(context.from),
        end: compactDate(context.to),
        lmt: String(clampLimit(undefined, DEFAULT_LIMIT, MAX_LIMIT)),
        fields1: 'f1,f2,f3,f4,f5,f6',
        fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
      })
      const url = `${ENDPOINT}?${params.toString()}`
      const response = await fetchText(url, {
        timeoutMs: context.timeoutMs,
        retryLimit: context.retryLimit,
        headers: { 'user-agent': USER_AGENT, referer: EM_REFERER, accept: 'application/json' },
        signal: context.signal,
        minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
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
      const facts: CandidateFact[] = []

      for (const line of klines) {
        const parts = line.split(',')
        if (parts.length < 8) continue
        const date = parts[0]
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, secid, klt, date }),
          symbol,
          unit: 'CNY',
          observedAt: dailyCloseIso(date),
          period: date,
          fields: {
            date,
            open: toNumber(parts[1]),
            close: toNumber(parts[2]),
            high: toNumber(parts[3]),
            low: toNumber(parts[4]),
            volume: toNumber(parts[5]),
            amount: toNumber(parts[6]),
            amplitude: toNumber(parts[7]),
          },
        }
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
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
          headers: { 'user-agent': USER_AGENT, referer: EM_REFERER, accept: 'application/json' },
          signal: context.signal,
          minIntervalMs: source.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
        })
        return { ok: response.status < 400, status: response.status }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
  }
}
