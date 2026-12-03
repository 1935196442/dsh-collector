/**
 * 通用 HTTP JSON 来源。来源方按采集插件约定返回：
 * { "records": [{ "key": {...}, "observedAt": "...", "period": "...",
 *                 "symbol": "...", "unit": "...", "fields": { ... } }] }
 * 地址只来自插件配置（含 {from}/{to} 占位符），工具参数不能传 URL。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, RawFetch, SourceAdapter, HttpJsonSource } from './types.ts'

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

export function createHttpJsonAdapter(source: HttpJsonSource): SourceAdapter {
  if (!source.endpoint) throw new Error(`来源 ${source.id} 缺少 endpoint`)

  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      const url = buildEndpoint(source.endpoint, context.from, context.to)
      const headers: Record<string, string> = { accept: 'application/json' }
      if (source.credentialRef) {
        const secret = await context.resolveSecret(source.credentialRef)
        if (!secret) throw new Error(`凭据 ${source.credentialRef} 未配置`)
        headers.authorization = `Bearer ${secret}`
      }
      const response = await fetchText(url, {
        timeoutMs: context.timeoutMs,
        retryLimit: context.retryLimit,
        maxBodyBytes: context.maxBodyBytes,
        headers,
        signal: context.signal,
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
    parse(body: Buffer): CandidateFact[] {
      let payload: { records?: WireRecord[] }
      try {
        payload = JSON.parse(body.toString('utf8')) as { records?: WireRecord[] }
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      if (!Array.isArray(payload.records)) throw new Error('响应缺少 records 数组')
      return payload.records.map((record, index) => {
        // typeof null === 'object'，旧判断会让 fields: null 混过去，落库时变成没有字段的空事实。
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          throw new Error(`records[${index}] 不是对象`)
        }
        if (!record.key || typeof record.key !== 'object' || Array.isArray(record.key)) {
          throw new Error(`records[${index}] 缺少 key 对象`)
        }
        if (!record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields)) {
          throw new Error(`records[${index}] 缺少 fields 对象`)
        }
        if (Object.keys(record.fields).length === 0) {
          throw new Error(`records[${index}] 的 fields 为空对象，没有任何可落库的事实内容`)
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
        const response = await fetchText(buildEndpoint(source.endpoint, from, to), {
          timeoutMs: Math.min(context.timeoutMs, 8000),
          retryLimit: 0,
          maxBodyBytes: context.maxBodyBytes,
          signal: context.signal,
          // 探测必须走同一条出口：漏传 proxyUrl 会让「配了代理的用户」在诊断里
          // 看到假阴性 —— 采集是通的，诊断却说连不上，用户就去改本来没问题的配置。
          proxyUrl: context.proxyUrl,
        })
        return { ok: response.status < 400, status: response.status }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
  }
}
