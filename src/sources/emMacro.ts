/**
 * 东方财富数据中心宏观指标适配器（公开接口，无需密钥）。
 * fields 保留除原始时间列（REPORT_DATE / TIME）外的全部数值列，列名保持原样；
 * 另补规范值列 value，供前端 seriesValue 统一取值（原始列不删，便于溯源）。
 */

import type { CandidateFact } from '../core/contract.ts'
import { fetchText } from '../core/fetch.ts'
import { errorMessage, parseTimestamp, redactUrl, stableStringify } from '../core/util.ts'
import type { FetchContext, ParseContext, RawFetch, SourceAdapter, EmMacroSource } from './types.ts'
import { EM_REFERER, USER_AGENT, clampLimit, inWindow } from './shared.ts'

const ENDPOINT = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 20
const DEFAULT_MIN_INTERVAL_MS = 1500

const TIME_COLUMNS = new Set(['REPORT_DATE', 'TIME'])

/** 各报表的主值列：前端只认 close ?? value，宏观没有 close，必须给出确定的 value。 */
const PRIMARY_VALUE_COLUMN: Record<string, string> = {
  RPT_ECONOMY_CPI: 'NATIONAL_SAME',
  RPT_ECONOMY_PPI: 'NATIONAL_SAME',
  RPT_ECONOMY_GDP: 'DOMESTICL_PRODUCT_BASE',
  RPT_ECONOMY_PMI: 'MAKE_INDEX',
}

/** 已带时区或纯日期的写法不补偏移，避免把 `...Z` 拼成 `...Z+08:00`。 */
const HAS_TIMEZONE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

type MacroRow = Record<string, unknown>

/**
 * REPORT_DATE 是北京时间裸串；交给 parseTimestamp 直接解析会按 UTC 落库，
 * 使报告期比真实晚 8 小时。这里显式拼 `+08:00`（东财 kline 适配器同款口径）。
 */
function reportDateToIso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (!raw) return undefined
  const explicit = HAS_TIMEZONE.test(raw) || DATE_ONLY.test(raw)
    ? raw
    : `${raw.replace(' ', 'T')}+08:00`
  try {
    return parseTimestamp(explicit, 'REPORT_DATE').toISOString()
  } catch {
    // 单条脏日期不该让整批宏观数据失效，交由下游质量校验兜底。
    return undefined
  }
}

/** 严格数值判断：布尔/数组/十六进制串等不能冒充宏观指标值。 */
function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : undefined
}

/** 先按报表取主列；主列缺失/非数值时退化为第一个能转成数字的原始列。 */
function canonicalValue(row: MacroRow, reportName: string): number | undefined {
  const primary = PRIMARY_VALUE_COLUMN[reportName]
  const preferred = primary ? finiteNumber(row[primary]) : undefined
  if (preferred !== undefined) return preferred
  for (const [column, value] of Object.entries(row)) {
    if (TIME_COLUMNS.has(column)) continue
    const n = finiteNumber(value)
    if (n !== undefined) return n
  }
  return undefined
}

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
        const observedAt = reportDateToIso(row.REPORT_DATE)
        const fields: Record<string, unknown> = {}
        for (const [column, value] of Object.entries(row)) {
          if (TIME_COLUMNS.has(column)) continue
          fields[column] = numericIfPossible(value)
        }
        // value 只是原始主列的别名，不参与 naturalKey：改口径不应换 keyHash。
        const value = canonicalValue(row, reportName)
        if (value !== undefined) fields.value = value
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
