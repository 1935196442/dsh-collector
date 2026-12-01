/**
 * 查询核心：优先走事实级索引，索引不可用时回退全库扫描。
 *
 * 两条路径给出**完全等价**的结果，区别只在速度。
 * 实测（`bench/tier1.mjs`，tmpfs 上的临时目录）：
 *
 *   | 事实数 | 索引查询 | 扫目录对照 | 提速 |
 *   |--------|----------|------------|------|
 *   |  5 000 |    63 ms |   1 142 ms | 18×  |
 *   | 20 000 |   170 ms |   5 315 ms | 31×  |
 *
 * 索引路径的成本构成（2 万条时）值得记下来：`buildFilters` + 读索引 + 解析 2 万行 JSON
 * 约 100 ms，剩下 60~77 ms 花在 `store.factCount()` 那次目录遍历上 —— 见下面 queryViaIndex
 * 里的注释，这是当前已知的最大单项开销。
 *
 * 为什么还要保留回退路径：索引是可重建的缓存，不是唯一真相。盘上的事实可能由
 * 老版本插件写入（那时还没有索引），也可能被手工拷进来。没有回退就变成「数据在、查不出来」。
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Category, FactRecord } from './contract.ts'
import { CONTRACT_VERSION } from './contract.ts'
import type { QueryFactView, QueryInput, QueryPath, QueryResult } from './queryContract.ts'
import type { FileStore } from './store.ts'
import { fromIndexEntry, type FactIndexEntry } from './store/factIndex.ts'
import { assertIsoBound, nowIso, readJson } from './util.ts'

/**
 * 契约形状定义在 `queryContract.ts`（叶子模块，前后端共用一份）。
 * 这里 re-export 是为了保持既有引用路径 `from './query.ts'` 不变。
 */
export type { QueryFactView, QueryInput, QueryPath, QueryQuality, QueryResult } from './queryContract.ts'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

/** 时间过滤基准：observedAt ?? publishedAt ?? ingestedAt。 */
function baseTimeOf(record: { observedAt?: string; publishedAt?: string; ingestedAt: string }): string {
  return record.observedAt ?? record.publishedAt ?? record.ingestedAt
}

function normalizeLimit(input: QueryInput['limit']): number {
  if (input === undefined) return DEFAULT_LIMIT
  const raw = Number(input)
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_LIMIT
  return Math.min(Math.floor(raw), MAX_LIMIT)
}

interface Filters {
  from?: Date
  to?: Date
  order: 'asc' | 'desc'
  limit: number
  sourceQuery?: string
  symbolQuery?: string
  category?: Category
}

/** 早筛：类别 / 来源 / 符号。三条都便宜。 */
function matchQuick(
  record: { category: Category; sourceId: string; symbol?: string },
  filters: Filters,
): boolean {
  if (filters.category && record.category !== filters.category) return false
  if (filters.sourceQuery && record.sourceId !== filters.sourceQuery) return false
  if (filters.symbolQuery) {
    const symbol = record.symbol?.trim().toLowerCase()
    if (symbol !== filters.symbolQuery) return false
  }
  return true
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
  const filters = buildFilters(input)
  const indexed = await queryViaIndex(store, input, filters)
  if (indexed) return indexed
  return await queryViaScan(store, input, filters)
}

function buildFilters(input: QueryInput): Filters {
  const from = assertIsoBound(input.from, 'from')
  const to = assertIsoBound(input.to, 'to')
  return {
    from,
    to,
    order: input.order === 'asc' ? 'asc' : 'desc',
    limit: normalizeLimit(input.limit),
    sourceQuery: input.source,
    symbolQuery: input.symbol?.trim().toLowerCase() || undefined,
    category: input.category,
  }
}

/**
 * 强制走扫目录路径。
 *
 * 存在的意义只有两个：回归测试需要「不用索引也能算出同样结果」的对照基准；
 * 排查「索引数据看起来不对」时需要一个不依赖缓存的答案。
 * 业务代码请用 runQuery。
 */
export async function runQueryViaScan(store: FileStore, input: QueryInput): Promise<QueryResult> {
  return await queryViaScan(store, input, buildFilters(input))
}

/** 索引路径。索引不可用（缺失/落后/损坏）时返回 undefined，由调用方回退。 */
async function queryViaIndex(
  store: FileStore,
  input: QueryInput,
  filters: Filters,
): Promise<QueryResult | undefined> {
  // 用「事实文件数」当基准判断索引是否落后。这一次 walk 也是回退路径本来就要付的成本，
  // 但索引可用时它就能省下成千上万次 readFile —— 换来的是几十毫秒 vs 几秒。
  //
  // 【已知可优化】20 000 条时这一次遍历约 62~77 ms，占索引查询总耗时（170 ms）的 40%，
  // 是索引路径上唯一与数据量线性相关的成本（`bench/fact-count.mjs` 可单独测）。
  // 优化方向：用进程内写入代数 `store.factVersion` 记账 —— 代数没变说明本进程没写过，
  // 索引不可能因本进程而落后，可以跳过遍历；只在「代数变了」或「本进程首次查询」时校准一次。
  // 没现在做，是因为它依赖「数据目录只由本进程写入」这个假设，需要单独验证一遍
  // （含测试里多实例指向同一目录的情形），不适合塞进这次收尾。
  const aliveFacts = await store.factCount()
  if (aliveFacts === 0) {
    // 空库：索引里也不该有东西。直接返回空结果，省掉一次读文件。
    return buildResult(input, filters, [], 'index')
  }

  const outcome = await store.loadFactIndex(aliveFacts)
  if (outcome.kind !== 'ok') {
    // 落后/缺失/损坏都顺手重建一次：重建成本 ≈ 一次全库扫描，而回退路径同样要扫。
    // 重建失败不阻断（只读磁盘、权限问题），下一句照样走回退。
    await store.rebuildFactIndex().catch(() => 0)
    return undefined
  }

  const matched: FactRecord[] = []
  for (const entry of outcome.entries) {
    if (!matchQuick(entryAsQuick(entry), filters)) continue
    const time = baseTimeOf(entryAsTime(entry))
    const ms = new Date(time).getTime()
    if (Number.isNaN(ms)) continue
    if (filters.from && ms < filters.from.getTime()) continue
    if (filters.to && ms > filters.to.getTime()) continue
    matched.push(fromIndexEntry(entry, CONTRACT_VERSION))
  }
  return buildResult(input, filters, matched, 'index')
}

/** 索引行只需要这三个字段做早筛。 */
function entryAsQuick(entry: FactIndexEntry): { category: Category; sourceId: string; symbol?: string } {
  return { category: entry.cat, sourceId: entry.src, symbol: entry.sym }
}

function entryAsTime(entry: FactIndexEntry): { observedAt?: string; publishedAt?: string; ingestedAt: string } {
  return { observedAt: entry.at, publishedAt: entry.pub, ingestedAt: entry.ing }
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

/** 回退路径：逐个读事实文件。慢，但不需要任何缓存就能给出正确答案。 */
async function queryViaScan(store: FileStore, input: QueryInput, filters: Filters): Promise<QueryResult> {
  const latest = new Map<string, FactRecord>()
  const factsRoot = join(store.root, 'facts')
  for (const categoryDirName of await listCategoryDirs(factsRoot, filters.category)) {
    const categoryDir = join(factsRoot, categoryDirName)
    for (const file of await listFactFiles(categoryDir)) {
      const record = await readJson<FactRecord>(file)
      if (!record || typeof record !== 'object' || typeof record.keyHash !== 'string') continue
      if (!matchQuick(record, filters)) continue
      const previous = latest.get(record.keyHash)
      if (!previous || record.revision > previous.revision) latest.set(record.keyHash, record)
    }
  }

  const matched: FactRecord[] = []
  for (const record of latest.values()) {
    const ms = new Date(baseTimeOf(record)).getTime()
    if (Number.isNaN(ms)) continue
    if (filters.from && ms < filters.from.getTime()) continue
    if (filters.to && ms > filters.to.getTime()) continue
    matched.push(record)
  }
  return buildResult(input, filters, matched, 'scan')
}

/** 两条路径共用的收尾：排序、截断、统计、装配视图。 */
function buildResult(
  input: QueryInput,
  filters: Filters,
  matched: FactRecord[],
  path: QueryPath,
): QueryResult {
  const baseMs = (record: FactRecord): number => new Date(baseTimeOf(record)).getTime()

  matched.sort((a, b) => {
    const cmp = baseMs(a) - baseMs(b)
    const direction = filters.order === 'asc' ? 1 : -1
    if (cmp !== 0) return cmp * direction
    return a.factId.localeCompare(b.factId) * direction
  })

  const total = matched.length
  const truncated = total > filters.limit
  const facts = matched.slice(0, filters.limit).map(toView)

  // fields 键并集 / 质量统计 / 来源集合 / 时间跨度：一律基于「全部命中」而不是截断后的样本。
  // 若按 slice 算，limit=100 时返回 quality.ok=100 而 total=5000，前端会读成「100% 正常」。
  const fieldSet = new Set<string>()
  for (const record of matched) {
    for (const key of Object.keys(record.fields)) fieldSet.add(key)
  }

  let ok = 0
  let suspicious = 0
  const sources = new Set<string>()
  let spanFromMs: number | undefined
  let spanToMs: number | undefined
  for (const record of matched) {
    if (record.quality.status === 'suspicious') suspicious += 1
    else ok += 1
    sources.add(record.sourceId)
    const ms = baseMs(record)
    if (Number.isNaN(ms)) continue
    spanFromMs = spanFromMs === undefined ? ms : Math.min(spanFromMs, ms)
    spanToMs = spanToMs === undefined ? ms : Math.max(spanToMs, ms)
  }

  return {
    generatedAt: nowIso(),
    filters: { ...input },
    total,
    returned: facts.length,
    truncated,
    order: filters.order,
    fields: [...fieldSet].sort(),
    quality: {
      ok,
      suspicious,
      // ok + suspicious 恒等于 total，前端可直接算比例。
      sources: [...sources].sort(),
      spanFrom: spanFromMs === undefined ? undefined : new Date(spanFromMs).toISOString(),
      spanTo: spanToMs === undefined ? undefined : new Date(spanToMs).toISOString(),
    },
    facts,
    source: path,
  }
}
