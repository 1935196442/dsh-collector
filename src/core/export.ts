/**
 * 导出核心：把 QueryResult 序列化成 CSV（UTF-8 BOM + CRLF + RFC 4180 转义）或
 * 格式化 JSON。纯函数，不读文件、不联网。
 */

import { writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { QueryFactView, QueryResult } from './query.ts'
import { errorMessage } from './util.ts'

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

/** 文件名里只留安全字符：字母数字、汉字、连字符下划线，其余折成 - 。 */
function slug(value: string, maxLength = 24): string {
  const cleaned = value
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.slice(0, maxLength).replace(/-+$/g, '')
}

/**
 * 文件名 = collector-<category>-<筛选特征>-<UTC 时间戳>.<ext>
 *
 * 早先只含 category + 秒级时间戳，两个后果：
 *   1. 同秒两次导出（连点 / AI 连续调用）文件名完全相同，后写静默覆盖先写；
 *   2. 不同 symbol、不同时间窗的导出撞名，用户以为导的是新数据。
 * 现在把 symbol / source / 时间窗折进名字，肉眼可辨。
 * 真正的「绝不覆盖」由 writeFile 的 wx 标志 + 序号重试保证（见 planExportPath）。
 */
function fileStem(result: QueryResult, ext: 'csv' | 'json'): string {
  const filters = result.filters as { category?: string; symbol?: string; source?: string }
  const parts = ['collector']
  parts.push(slug(filters.category ?? 'all', 12) || 'all')
  if (filters.symbol) parts.push(slug(filters.symbol, 24))
  if (filters.source) parts.push(slug(filters.source, 24))
  parts.push(utcStamp(new Date()))
  return `${parts.join('-')}.${ext}`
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

/** 同一秒内连续导出最多尝试这么多个序号，超过就报错而不是覆盖。 */
const MAX_EXPORT_ATTEMPTS = 50

/**
 * 把 payload 写进 dir，保证绝不覆盖已有文件。
 *
 * 只靠文件名里的时间戳不够：同一秒连点两次、或 AI 连续调两次，
 * 时间戳完全相同，后写会静默盖掉先写。这里用 writeFile 的 wx 标志
 * 让「不存在才创建」由内核原子保证，撞名就顺延 -1、-2 …… 直到写成功。
 *
 * 返回实际落盘的文件名（可能带序号），路径由调用方用 join(dir, filename) 拼。
 */
export async function writeExportUnique(
  dir: string,
  payload: ExportPayload,
): Promise<{ filename: string; bytes: number }> {
  const ext = extname(payload.filename)
  const stem = payload.filename.slice(0, payload.filename.length - ext.length)
  for (let attempt = 0; attempt < MAX_EXPORT_ATTEMPTS; attempt += 1) {
    const filename = attempt === 0 ? payload.filename : `${stem}-${attempt}${ext}`
    try {
      await writeFile(join(dir, filename), payload.content, { encoding: 'utf8', flag: 'wx' })
      return { filename, bytes: Buffer.byteLength(payload.content, 'utf8') }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw new Error(`导出写入失败（${filename}）：${errorMessage(error)}`)
    }
  }
  throw new Error(`导出写入失败：${payload.filename} 及其 ${MAX_EXPORT_ATTEMPTS - 1} 个序号副本均已存在，请稍后重试`)
}
