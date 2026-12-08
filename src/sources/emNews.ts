/**
 * 东方财富财经新闻栏目适配器（公开接口，无需密钥）。
 * 响应按时间倒序；parse 为纯函数，可被归档重放复用。
 */

import { randomBytes } from 'node:crypto'
import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, EmNewsSource } from './types.ts'
import { EM_REFERER, USER_AGENT, inWindow } from './shared.ts'

const ENDPOINT = 'https://np-listapi.eastmoney.com/comm/web/getNewsByColumns'
/** 单页条数上限。 */
const PAGE_LIMIT = 50
/** 最多翻 10 页。 */
const MAX_PAGES = 10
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

/** 已带时区或纯日期的写法不再补偏移，避免把 `...Z` 拼成 `...Z+08:00`。 */
const HAS_TIMEZONE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/**
 * 东财 showTime 是北京时间裸串；直接交给 parseTimestamp 会按 UTC 落库，
 * 使新闻时间比真实晚 8 小时。这里显式拼 `+08:00` 后再归一成 UTC。
 * 解析失败返回 undefined：单条脏时间不该让整批新闻失效，交由下游质量校验兜底。
 */
function showTimeToIso(showTime: string | undefined): string | undefined {
  const raw = showTime?.trim()
  if (!raw) return undefined
  const explicit = HAS_TIMEZONE.test(raw) || DATE_ONLY.test(raw)
    ? raw
    : `${raw.replace(' ', 'T')}+08:00`
  const ms = Date.parse(explicit)
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString()
}

function traceId(): string {
  return `trace-${Date.now()}-${randomBytes(3).toString('hex')}`
}

/**
 * 合并多页新闻响应：外层仍是 `{ data: { list } }`（parse 读的是这个形状）。
 * 翻页重叠的条目按 uniqueUrl（无则 code）去重后拼接。
 */
function mergeNewsBodies(pages: Buffer[]): Buffer {
  const seen = new Set<string>()
  const list: NewsItem[] = []
  for (const page of pages) {
    const obj = JSON.parse(page.toString('utf8')) as { data?: { list?: NewsItem[] } }
    for (const item of obj.data?.list ?? []) {
      const key = item.uniqueUrl?.trim() || item.code?.trim() || stableStringify(item)
      if (seen.has(key)) continue
      seen.add(key)
      list.push(item)
    }
  }
  return Buffer.from(JSON.stringify({ data: { list } }), 'utf8')
}

export function createEmNewsAdapter(source: EmNewsSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const column = source.column ?? '344'
      const pages: Buffer[] = []
      let truncated = false
      let httpStatus: number | undefined
      let contentType: string | undefined
      let firstUrl = ''

      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const params = new URLSearchParams({
          client: 'web',
          biz: 'web_news_col',
          column,
          order: '1',
          needInteractData: '0',
          page_index: String(page),
          page_size: String(PAGE_LIMIT),
          fields: FIELDS,
          req_trace: traceId(), // 每页新 trace，东财要求每次请求不同
        })
        const url = `${ENDPOINT}?${params.toString()}`
        if (page === 1) firstUrl = url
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

        let items: NewsItem[] = []
        try {
          const obj = JSON.parse(response.body.toString('utf8')) as { data?: { list?: NewsItem[] } }
          items = Array.isArray(obj.data?.list) ? obj.data.list : []
        } catch (error) {
          throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
        }
        if (items.length === 0) break
        // 翻页终止判断同样要按北京时间归一，否则 UTC+8 机器上会提前停翻、漏掉窗口尾部的新闻。
        const oldestMs = Math.min(...items
          .map(item => showTimeToIso(item.showTime))
          .filter((iso): iso is string => iso !== undefined)
          .map(iso => Date.parse(iso)))
        if (Number.isFinite(oldestMs) && oldestMs < context.from.getTime()) break // 已翻到窗口外，停止
        if (items.length < PAGE_LIMIT) break // 没有下一页了
        if (page === MAX_PAGES) truncated = true
      }

      return {
        request: { method: 'GET', url: redactUrl(firstUrl), params: { from: context.from.toISOString(), to: context.to.toISOString(), pages: pages.length } },
        httpStatus,
        contentType,
        body: mergeNewsBodies(pages),
        fetchedAt: new Date().toISOString(),
        complete: !truncated,
        ...(truncated ? { incompleteReason: `已翻 ${MAX_PAGES} 页仍未覆盖整个窗口，请缩短回补天数` } : {}),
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
      const seen = new Set<string>()
      let skipped = 0
      for (const item of list) {
        const publishedAt = showTimeToIso(item.showTime)
        const title = item.title?.trim() || ''
        const newsId = item.code?.trim() || undefined
        const url = item.url?.trim() || item.uniqueUrl?.trim() || ''
        // 自然键优先级：东财新闻 id > 详情链接。
        // 两者都取不到时不能用「标题+时间」凑键：同标题同秒的多条快讯会算出同一个键，
        // 后一条被当成前一条的新 revision，原文被覆盖。此时跳过该条并留底。
        const key = newsId
          ? { source: source.id, newsId }
          : url
            ? { source: source.id, url }
            : undefined
        if (!key) {
          skipped += 1
          continue
        }
        const naturalKey = stableStringify(key)
        // 同一批里重复出现同一条（接口翻页重叠）只保留第一次，避免自己顶自己。
        if (seen.has(naturalKey)) continue
        seen.add(naturalKey)
        const fact: CandidateFact = {
          naturalKey,
          publishedAt,
          observedAt: publishedAt,
          fields: {
            title,
            summary: item.summary?.trim() || '',
            mediaName: item.mediaName?.trim() || '',
            url,
          },
        }
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
      }
      if (skipped > 0) {
        // 不静默吞掉：没有可识别身份的条目无法幂等入库，如实计数让上游日志可查。
        console.warn(`[em-news] ${source.id} 跳过 ${skipped} 条缺少 id 与链接的新闻`)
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
