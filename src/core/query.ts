/**
 * 查询核心：遍历事实文件做早筛，按 keyHash 去重到最新 revision，再按时间窗口/
 * 类别/来源/符号过滤、排序、截断。不建索引、不缓存，事实量级 < 5 万时遍历可接受。
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Category, FactRecord } from './contract.ts'
import type { FileStore } from './store.ts'
import { assertIsoBound, nowIso, readJson } from './util.ts'

export interface QueryInput {
  category?: Category
  symbol?: string
  source?: string
  /** ISO 8601，闭区间 */
  from?: string
  to?: string
  /** 默认 100，硬上限 1000 */
  limit?: number
  order?: 'asc' | 'desc'
}

export interface QueryFactView {
  factId: string
  revision: number
  category: Category
  sourceId: string
  symbol?: string
  unit?: string
  naturalKey: string
  observedAt?: string
  period?: string
  publishedAt?: string
  collectedAt: string
  ingestedAt: string
  rawArchiveId: string
  quality: { status: 'ok' | 'suspicious'; rules: string[] }
  fields: Record<string, unknown>
}

export interface QueryResult {
  generatedAt: string
  filters: QueryInput
  /** 截断前命中数 */
  total: number
  returned: number
  truncated: boolean
  order: 'asc' | 'desc'
  /** 返回行的 fields 键并集，稳定排序 */
  fields: string[]
  quality: { ok: number; suspicious: number; sources: string[]; spanFrom?: string; spanTo?: string }
  facts: QueryFactView[]
}

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

/** 时间过滤基准：observedAt ?? publishedAt ?? ingestedAt。 */
function baseTime(record: FactRecord): string {
  return record.observedAt ?? record.publishedAt ?? record.ingestedAt
}

function baseTimeMs(record: FactRecord): number {
  return new Date(baseTime(record)).getTime()
}

function normalizeLimit(input: QueryInput['limit']): number {
  if (input === undefined) return DEFAULT_LIMIT
  const raw = Number(input)
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_LIMIT
  return Math.min(Math.floor(raw), MAX_LIMIT)
}

async function listCategoryDirs(factsRoot: string, category?: Category): Promise<string[]> {
  if (category) return [category]
  let entries
  try {
    entries = await readdir(factsRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
}

async function listFactFiles(categoryDir: string): Promise<string[]> {
  const out: string[] = []
  let shards
  try {
    shards = await readdir(categoryDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw error
  }
  for (const shard of shards) {
    const shardDir = join(categoryDir, shard.name)
    if (!shard.isDirectory()) continue
    let files
    try {
      files = await readdir(shardDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const file of files) {
      if (file.isFile() && file.name.endsWith('.json')) out.push(join(shardDir, file.name))
    }
  }
  return out
}

function toView(record: FactRecord): QueryFactView {
  return {
    factId: record.factId,
    revision: record.revision,
    category: record.category,
    sourceId: record.sourceId,
    symbol: record.symbol,
    unit: record.unit,
    naturalKey: record.naturalKey,
    observedAt: record.observedAt,
    period: record.period,
    publishedAt: record.publishedAt,
    collectedAt: record.collectedAt,
    ingestedAt: record.ingestedAt,
    rawArchiveId: record.rawArchiveId,
    quality: { status: record.quality.status, rules: [...record.quality.rules] },
    fields: { ...record.fields },
  }
}

export async function runQuery(store: FileStore, input: QueryInput): Promise<QueryResult> {
  // 非法时间戳直接抛错，错误信息带字段名；不静默丢弃。
  const from = assertIsoBound(input.from, 'from')
  const to = assertIsoBound(input.to, 'to')
  const order: 'asc' | 'desc' = input.order === 'asc' ? 'asc' : 'desc'
  const limit = normalizeLimit(input.limit)
  const sourceQuery = input.source
  const symbolQuery = input.symbol?.trim().toLowerCase() || undefined

  // 第一遍：遍历事实文件，便宜字段早筛，按 keyHash 保留最大 revision。
  const latest = new Map<string, FactRecord>()
  const factsRoot = join(store.root, 'facts')
  for (const categoryDirName of await listCategoryDirs(factsRoot, input.category)) {
    const categoryDir = join(factsRoot, categoryDirName)
    for (const file of await listFactFiles(categoryDir)) {
      const record = await readJson<FactRecord>(file)
      if (!record || typeof record !== 'object' || typeof record.keyHash !== 'string') continue
      if (input.category && record.category !== input.category) continue
      if (sourceQuery && record.sourceId !== sourceQuery) continue
      if (symbolQuery) {
        const symbol = record.symbol?.trim().toLowerCase()
        if (symbol !== symbolQuery) continue
      }
      const previous = latest.get(record.keyHash)
      if (!previous || record.revision > previous.revision) latest.set(record.keyHash, record)
    }
  }

  // 第二遍：时间闭区间过滤（基准 observedAt ?? publishedAt ?? ingestedAt）。
  const fromMs = from?.getTime()
  const toMs = to?.getTime()
  const matched: FactRecord[] = []
  for (const record of latest.values()) {
    const baseMs = baseTimeMs(record)
    if (Number.isNaN(baseMs)) continue
    if (fromMs !== undefined && baseMs < fromMs) continue
    if (toMs !== undefined && baseMs > toMs) continue
    matched.push(record)
  }

  matched.sort((a, b) => {
    const cmp = baseTimeMs(a) - baseTimeMs(b)
    const direction = order === 'asc' ? 1 : -1
    if (cmp !== 0) return cmp * direction
    return a.factId.localeCompare(b.factId) * direction
  })

  const total = matched.length
  const truncated = total > limit
  const slice = matched.slice(0, limit)
  const facts = slice.map(toView)

  // fields 键并集 / 质量统计 / 来源集合 / 时间跨度：一律基于「全部命中」而不是截断后的样本。
  // 若按 slice 算，limit=100 时返回 quality.ok=100 而 total=5000，前端会读成「100% 正常」。
  const fieldSet = new Set<string>()
  for (const record of matched) {
    for (const key of Object.keys(record.fields)) fieldSet.add(key)
  }
  const fields = [...fieldSet].sort()

  let ok = 0
  let suspicious = 0
  const sources = new Set<string>()
  let spanFromMs: number | undefined
  let spanToMs: number | undefined
  for (const record of matched) {
    if (record.quality.status === 'suspicious') suspicious += 1
    else ok += 1
    sources.add(record.sourceId)
    const baseMs = baseTimeMs(record)
    if (Number.isNaN(baseMs)) continue
    spanFromMs = spanFromMs === undefined ? baseMs : Math.min(spanFromMs, baseMs)
    spanToMs = spanToMs === undefined ? baseMs : Math.max(spanToMs, baseMs)
  }

  return {
    generatedAt: nowIso(),
    filters: { ...input },
    total,
    returned: facts.length,
    truncated,
    order,
    fields,
    quality: {
      ok,
      suspicious,
      // ok + suspicious 恒等于 total，前端可直接算比例。
      sources: [...sources].sort(),
      spanFrom: spanFromMs === undefined ? undefined : new Date(spanFromMs).toISOString(),
      spanTo: spanToMs === undefined ? undefined : new Date(spanToMs).toISOString(),
    },
    facts,
  }
}
