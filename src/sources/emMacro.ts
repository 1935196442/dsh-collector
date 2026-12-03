/**
 * 东方财富数据中心宏观指标适配器（公开接口，无需密钥）。
 * fields 保留除原始时间列（REPORT_DATE / TIME）外的全部数值列，列名保持原样。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, EmMacroSource } from './types.ts'
import { EM_REFERER, USER_AGENT, clampLimit, inWindow } from './shared.ts'

const ENDPOINT = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 20
const DEFAULT_MIN_INTERVAL_MS = 1500

const TIME_COLUMNS = new Set(['REPORT_DATE', 'TIME'])

type MacroRow = Record<string, unknown>

function numericIfPossible(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (trimmed === '') return value
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : value
}

export function createEmMacroAdapter(source: EmMacroSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const reportName = source.reportName ?? 'RPT_ECONOMY_CPI'
      const params = new URLSearchParams({
        reportName,
        columns: 'ALL',
        pageSize: String(clampLimit(undefined, DEFAULT_LIMIT, MAX_LIMIT)),
        sortColumns: 'REPORT_DATE',
        sortTypes: '-1',
      })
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
      return {
        request: { method: 'GET', url: redactUrl(url), params: { from: context.from.toISOString(), to: context.to.toISOString() } },
        httpStatus: response.status,
        contentType: response.headers['content-type'],
        body: response.body,
        fetchedAt: new Date().toISOString(),
      }
    },
    parse(body: Buffer, context: ParseContext): CandidateFact[] {
      let payload: { result?: { data?: MacroRow[] } }
      try {
        payload = JSON.parse(body.toString('utf8')) as { result?: { data?: MacroRow[] } }
      } catch (error) {
        throw new Error(`响应不是合法 JSON：${errorMessage(error)}`)
      }
      const rows = payload.result?.data
      if (!Array.isArray(rows)) throw new Error('东财宏观响应缺少 result.data 数组')

      const reportName = source.reportName ?? 'RPT_ECONOMY_CPI'
      const facts: CandidateFact[] = []

      for (const row of rows) {
        const period = typeof row.TIME === 'string' ? row.TIME : ''
        const observedAt = typeof row.REPORT_DATE === 'string' ? row.REPORT_DATE : undefined
        const fields: Record<string, unknown> = {}
        for (const [column, value] of Object.entries(row)) {
          if (TIME_COLUMNS.has(column)) continue
          fields[column] = numericIfPossible(value)
        }
        const fact: CandidateFact = {
          naturalKey: stableStringify({ source: source.id, indicatorCode: reportName, period }),
          observedAt,
          period,
          fields,
        }
        if (inWindow(fact.observedAt, fact.publishedAt, context.from, context.to)) facts.push(fact)
      }
      return facts
    },
    async probe(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }> {
      try {
        const params = new URLSearchParams({
          reportName: source.reportName ?? 'RPT_ECONOMY_CPI',
          columns: 'ALL',
          pageSize: '1',
          sortColumns: 'REPORT_DATE',
          sortTypes: '-1',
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
