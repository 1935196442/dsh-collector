/**
 * 东方财富财经新闻栏目适配器（公开接口，无需密钥）。
 * 响应按时间倒序；parse 为纯函数，可被归档重放复用。
 */

import { randomBytes } from 'node:crypto'
import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, SourceConfig } from './types.ts'
import { EM_REFERER, USER_AGENT, clampLimit, inWindow } from './shared.ts'

const ENDPOINT = 'https://np-listapi.eastmoney.com/comm/web/getNewsByColumns'
const MAX_LIMIT = 50
const DEFAULT_LIMIT = 20
const DEFAULT_MIN_INTERVAL_MS = 1500
const FIELDS = 'code,showTime,title,mediaName,summary,url,uniqueUrl'

interface NewsItem {
  code?: string
  showTime?: string
  title?: string
  mediaName?: string
  summary?: string
  url?: string
  uniqueUrl?: string
}

function traceId(): string {
  return `trace-${Date.now()}-${randomBytes(3).toString('hex')}`
}

export function createEmNewsAdapter(source: SourceConfig): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const column = source.column ?? '344'
      const params = new URLSearchParams({
        client: 'web',
        biz: 'web_news_col',
        column,
        order: '1',
        needInteractData: '0',
        page_index: '1',
        page_size: String(clampLimit(undefined, DEFAULT_LIMIT, MAX_LIMIT)),
        fields: FIELDS,
        req_trace: traceId(),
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
      let payload: { data?: { list?: NewsItem[] } }
      try {
        payload = JSON.parse(body.toString('utf8')) as { data?: { list?: NewsItem[] } }
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      const list = payload.data?.list
      if (!Array.isArray(list)) throw new Error('东财新闻响应缺少 data.list 数组')

      const facts: CandidateFact[] = []
      for (const item of list) {
        const publishedAt = item.showTime?.trim() || undefined
        const title = item.title?.trim() || ''
        const newsId = item.code?.trim() || undefined
        const key = newsId
          ? { source: source.id, newsId }
          : { source: source.id, title, publishTime: publishedAt ?? '' }
        const fact: CandidateFact = {
          naturalKey: stableStringify(key),
          publishedAt,
          observedAt: publishedAt,
          fields: {
            title,
            summary: item.summary?.trim() || '',
            mediaName: item.mediaName?.trim() || '',
            url: item.url?.trim() || item.uniqueUrl?.trim() || '',
          },
        }
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
      }
      return facts
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const params = new URLSearchParams({
          client: 'web',
          biz: 'web_news_col',
          column: source.column ?? '344',
          order: '1',
          needInteractData: '0',
          page_index: '1',
          page_size: '1',
          fields: FIELDS,
          req_trace: traceId(),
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
