/**
 * 通用 HTTP JSON 来源。来源方按采集插件约定返回：
 * { "records": [{ "key": {...}, "observedAt": "...", "period": "...",
 *                 "symbol": "...", "unit": "...", "fields": { ... } }] }
 * 地址只来自插件配置（含 {from}/{to} 占位符），工具参数不能传 URL。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, RawFetch, SourceAdapter, SourceConfig } from './types.ts'

interface WireRecord {
  key: Record<string, string | number>
  observedAt?: string
  period?: string
  symbol?: string
  unit?: string
  fields: Record<string, unknown>
}

export function buildEndpoint(endpoint: string, from: Date, to: Date): string {
  return endpoint
    .replaceAll('{from}', encodeURIComponent(from.toISOString()))
    .replaceAll('{to}', encodeURIComponent(to.toISOString()))
}

export function createHttpJsonAdapter(source: SourceConfig): SourceAdapter {
  if (!source.endpoint) throw new Error(`来源 ${source.id} 缺少 endpoint`)

  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      const url = buildEndpoint(source.endpoint as string, context.from, context.to)
      const headers: Record<string, string> = { accept: 'application/json' }
      if (source.credentialRef) {
        const secret = await context.resolveSecret(source.credentialRef)
        if (!secret) throw new Error(`凭据 ${source.credentialRef} 未配置`)
        headers.authorization = `Bearer ${secret}`
      }
      const response = await fetchText(url, {
        timeoutMs: context.timeoutMs,
        retryLimit: context.retryLimit,
        headers,
        signal: context.signal,
      })
      return {
        request: { method: 'GET', url: redactUrl(url), params: { from: context.from.toISOString(), to: context.to.toISOString() } },
        httpStatus: response.status,
        contentType: response.headers['content-type'],
        body: response.body,
        fetchedAt: new Date().toISOString(),
      }
    },
    parse(body: Buffer): CandidateFact[] {
      let payload: { records?: WireRecord[] }
      try {
        payload = JSON.parse(body.toString('utf8')) as { records?: WireRecord[] }
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      if (!Array.isArray(payload.records)) throw new Error('响应缺少 records 数组')
      return payload.records.map((record) => {
        if (!record || typeof record !== 'object' || !record.key || typeof record.fields !== 'object') {
          throw new Error('records 条目必须包含 key 与 fields')
        }
        return {
          naturalKey: stableStringify(record.key),
          symbol: record.symbol,
          unit: record.unit,
          observedAt: record.observedAt,
          period: record.period,
          fields: record.fields,
        }
      })
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const to = new Date()
        const from = new Date(to.getTime() - 60 * 60 * 1000)
        const response = await fetchText(buildEndpoint(source.endpoint as string, from, to), {
          timeoutMs: Math.min(context.timeoutMs, 8000),
          retryLimit: 0,
          signal: context.signal,
        })
        return { ok: response.status < 400, status: response.status }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
  }
}
