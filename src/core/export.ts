/**
 * 导出核心：把 QueryResult 序列化成 CSV（UTF-8 BOM + CRLF + RFC 4180 转义）或
 * 格式化 JSON。纯函数，不读文件、不联网。
 */

import type { QueryFactView, QueryResult } from './query.ts'

export interface ExportPayload {
  content: string
  mime: string
  ext: 'csv' | 'json'
  filename: string
  rows: number
}

const FIXED_COLUMNS = [
  'category', 'sourceId', 'symbol', 'unit', 'observedAt',
  'period', 'publishedAt', 'quality', 'revision',
] as const

function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** RFC 4180：含逗号、引号、回车或换行的值整体加引号，内部引号翻倍。 */
function escapeCsvCell(value: unknown): string {
  const text = stringifyCell(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

function utcStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  )
}

function fileStem(result: QueryResult, ext: 'csv' | 'json'): string {
  const category = result.filters.category ?? 'all'
  return `collector-${category}-${utcStamp(new Date())}.${ext}`
}

function fixedColumnValue(fact: QueryFactView, column: string): unknown {
  switch (column) {
    case 'category': return fact.category
    case 'sourceId': return fact.sourceId
    case 'symbol': return fact.symbol
    case 'unit': return fact.unit
    case 'observedAt': return fact.observedAt
    case 'period': return fact.period
    case 'publishedAt': return fact.publishedAt
    case 'quality': return fact.quality.status
    case 'revision': return fact.revision
    default: return undefined
  }
}

export function buildCsv(result: QueryResult): ExportPayload {
  const columns = [...FIXED_COLUMNS, ...result.fields]
  const lines: string[] = [columns.map(escapeCsvCell).join(',')]
  for (const fact of result.facts) {
    const row = columns.map(column => escapeCsvCell(
      fixedColumnValue(fact, column) ?? fact.fields[column],
    ))
    lines.push(row.join(','))
  }
  const content = `\uFEFF${lines.join('\r\n')}\r\n`
  return {
    content,
    mime: 'text/csv; charset=utf-8',
    ext: 'csv',
    filename: fileStem(result, 'csv'),
    rows: result.facts.length,
  }
}

export function buildJson(result: QueryResult): ExportPayload {
  return {
    content: JSON.stringify(result, null, 2),
    mime: 'application/json; charset=utf-8',
    ext: 'json',
    filename: fileStem(result, 'json'),
    rows: result.facts.length,
  }
}
