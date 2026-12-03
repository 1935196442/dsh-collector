/**
 * 事实级索引：`facts/index.ndjson`，每行一条**当前版本**事实的筛选摘要。
 *
 * 要解决的问题：查询原来要把全库事实文件逐个读出来解析 JSON 再过滤，
 * 5000 条就要 1.1 秒、几万条到十几秒。短命缓存只摊薄了重复查询，单次冷查询还是慢。
 *
 * 索引存什么：查询真正会用到的字段，其余一律不存。
 *   { id, rev, kh, cat, src, sym, unit, at, pub, ing, ark, q, fields }
 * 其中 `fields` 是业务字段的**原样副本** —— 因为查询要返回它、导出要用它、
 * 且 `fields` 键并集与质量统计都基于全命中集。只存键名不存值会让查询再回去读文件，
 * 索引就白建了。存全量后索引体积约等于事实本体的 1/3（少了 trace 字段与缩进）。
 *
 * 为什么是追加式而不是原地更新：索引要跟上「同一自然键反复修订」的写入节奏。
 * 原地更新就得读整个索引改成新内容再原子替换，一次写入 O(索引大小)；
 * 追加一行是 O(1)。读取时按 keyHash 取最大 revision 即可去重，
 * 陈旧的旧版本行自然被覆盖 —— 和归档索引同一套思路。
 *
 * 索引是**可重建的缓存**，不是唯一真相：
 *   - 追加失败静默降级（下次查询发现「覆盖的自然键数少于磁盘上的键数」就回退扫目录并重建）；
 *   - `rebuild()` 从事实文件重建，原子替换；
 *   - 行数膨胀到一定程度（陈旧版本行太多）时自动压缩。
 *
 * 有效性判定的口径（踩过坑，写死在这里）：
 *   比较的**必须是同一口径的计数** —— 索引覆盖的自然键数 vs 磁盘上的自然键数（`keys/**​/current.json`），
 *   绝不能拿“索引键数”去比“事实文件数”。事实文件数把同一键的每个 revision 都算一个，
 *   只要存在任何一次修订，前者就永远小于后者，索引会被永久判成 stale，
 *   每次查询都退化成扫全库 + 重建索引 —— 比假设「压根没有索引」的反事实基线还慢
 *   （句中的“不建索引”是反事实假设，不是本项目的设计选择；本项目已有 `facts/index.ndjson`）。
 *   膨胀压缩（`compactIfNeeded`）反过来**必须**用文件数：那里衡量的是“索引行数对不对得上磁盘行数”。
 *
 * 一致性边界：索引写入与事实写入在同一个自然键锁内、且排在事实落盘之后。
 * 所以「索引有这行 ⇒ 事实文件一定存在」；反过来不成立（索引可能滞后），
 * 由上面的回退逻辑兜住。
 */

import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Category, FactRecord, QualityStatus } from '../contract.ts'
import { appendLine, ensureDir, listFiles } from '../util.ts'

/** 索引行的字段名刻意用短名：几万行时每行省下的字节很可观。 */
export interface FactIndexEntry {
  /** factId */
  id: string
  /** revision */
  rev: number
  /** keyHash */
  kh: string
  /** category */
  cat: Category
  /** sourceId */
  src: string
  /** symbol */
  sym?: string
  /** unit */
  unit?: string
  /** observedAt */
  at?: string
  /** publishedAt */
  pub?: string
  /** ingestedAt */
  ing: string
  /** rawArchiveId */
  ark: string
  /** quality.status */
  q: QualityStatus
  /** quality.rules */
  qr?: string[]
  /** naturalKey */
  nk: string
  /** period */
  per?: string
  /** collectedAt */
  col: string
  /** fields 原样副本 */
  fields: Record<string, unknown>
}

/** 事实树深度：facts/<cat>/<shard>/<id>.json。 */
const FACT_SCAN_DEPTH = 4

/** 索引行数超过存活条数的这个倍数就压缩。留 2 倍余量，避免每次修订都触发重建。 */
const COMPACT_RATIO = 2

export function toIndexEntry(record: FactRecord): FactIndexEntry {
  return {
    id: record.factId,
    rev: record.revision,
    kh: record.keyHash,
    cat: record.category,
    src: record.sourceId,
    sym: record.symbol,
    unit: record.unit,
    at: record.observedAt,
    pub: record.publishedAt,
    ing: record.ingestedAt,
    ark: record.rawArchiveId,
    q: record.quality.status,
    qr: record.quality.rules.length > 0 ? [...record.quality.rules] : undefined,
    nk: record.naturalKey,
    per: record.period,
    col: record.collectedAt,
    fields: record.fields,
  }
}

/** 索引行 → FactRecord。只有查询要用到的字段，够 reconstruct 出对外视图。 */
export function fromIndexEntry(entry: FactIndexEntry, contractVersion: FactRecord['contractVersion']): FactRecord {
  return {
    contractVersion,
    parserVersion: '',
    category: entry.cat,
    sourceId: entry.src,
    naturalKey: entry.nk,
    keyHash: entry.kh,
    factId: entry.id,
    revision: entry.rev,
    symbol: entry.sym,
    unit: entry.unit,
    observedAt: entry.at,
    publishedAt: entry.pub,
    period: entry.per,
    collectedAt: entry.col,
    ingestedAt: entry.ing,
    rawArchiveId: entry.ark,
    quality: { status: entry.q, rules: entry.qr ?? [] },
    fields: entry.fields,
  }
}

export type LoadOutcome =
  | { kind: 'ok'; entries: FactIndexEntry[] }
  | { kind: 'missing' | 'stale' | 'unusable'; detail: string }

export class FactIndex {
  constructor(private readonly root: string) {}

  get path(): string {
    return join(this.root, 'facts', 'index.ndjson')
  }

  /** 追加一行（尽力而为：失败只影响速度，不影响正确性）。 */
  async append(record: FactRecord): Promise<void> {
    try {
      await appendLine(this.path, JSON.stringify(toIndexEntry(record)))
    } catch {
      // 静默降级。下一次 load 会发现行数不足并回退扫目录。
    }
  }

  /**
   * 读索引。
   *
   * 判定「可用」需要同时满足三条：
   *   1. 文件存在且至少能解析出一些行；
   *   2. 覆盖的自然键数不少于磁盘上的自然键数 —— 追加失败会让索引落后，落后说明索引
   *      不可信。**两边都是自然键数**（索引去重后的 keyHash 数 / `keys` 下的 current.json 数），
   *      不是事实文件数：钉住「漏数据比慢更糟」，反方向（索引有行但文件不在）绝不放过；
   *   3. 损坏行（半行）比例不超过 10% —— 进程被杀留下的断行不该整体判废。
   *
   * @param aliveKeys 磁盘上的自然键数（`keys/<cat>/<shard>/<hash>/current.json` 的个数）。
   *   不传就跳过完整性检查。
   */
  async load(aliveKeys?: number): Promise<LoadOutcome> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', detail: '索引不存在' }
      throw error
    }

    const entries: FactIndexEntry[] = []
    let broken = 0
    let total = 0
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      total += 1
      try {
        const entry = JSON.parse(line) as FactIndexEntry
        if (entry && typeof entry.id === 'string' && typeof entry.kh === 'string') entries.push(entry)
        else broken += 1
      } catch {
        broken += 1
      }
    }

    if (entries.length === 0) return { kind: 'unusable', detail: '索引无有效行' }
    if (broken > 0 && broken / total > 0.1) {
      return { kind: 'unusable', detail: `索引损坏行过多（${broken}/${total}）` }
    }

    if (aliveKeys !== undefined && aliveKeys > 0) {
      // 存活键数：按 keyHash 去重后的条数。两边同口径，修订不再把它压低。
      const indexedKeys = new Set(entries.map(entry => entry.kh)).size
      if (indexedKeys < aliveKeys) {
        return {
          kind: 'stale',
          detail: `索引覆盖 ${indexedKeys} 个自然键，磁盘上有 ${aliveKeys} 个 —— 索引落后，回退扫目录`,
        }
      }
    }

    // 同一 keyHash 只保留最大 revision：追加式索引里旧版本行仍在。
    const latest = new Map<string, FactIndexEntry>()
    for (const entry of entries) {
      const previous = latest.get(entry.kh)
      if (!previous || entry.rev > previous.rev) latest.set(entry.kh, entry)
    }
    return { kind: 'ok', entries: [...latest.values()] }
  }

  /**
   * 索引覆盖的自然键数（按 keyHash 去重）。
   *
   * 用途：单独诊断「索引到底落后没落后」，不付 `load()` 把每行都解析成完整对象的内存代价。
   * 查询主路径**不用**它 —— 那里已经要 `load()` 出条目，再单独数一遍就是白读一遍文件，
   * 落后的判定直接由 `load(aliveKeys)` 内部完成。这里只留给需要轻量探针的场合。
   */
  async countKeys(): Promise<number> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch {
      return 0
    }
    const keys = new Set<string>()
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const entry = JSON.parse(line) as FactIndexEntry
        if (entry && typeof entry.kh === 'string') keys.add(entry.kh)
      } catch {
        // 半行/坏行不计入：它的影响由 load() 的损坏率上限兜住。
      }
    }
    return keys.size
  }

  /** 从事实文件重建索引（原子替换，中途失败不影响旧索引）。返回写入行数。 */
  async rebuild(): Promise<number> {
    const records: FactRecord[] = []
    for (const file of await listFiles(join(this.root, 'facts'), FACT_SCAN_DEPTH)) {
      if (!file.endsWith('.json')) continue
      try {
        const record = JSON.parse(await readFile(file, 'utf8')) as FactRecord
        if (record && typeof record.keyHash === 'string') records.push(record)
      } catch {
        // 单个坏文件不该让整个重建失败；它本来也不会被查询读到。
      }
    }
    // 同一个 keyHash 的多个 revision 全部写入，与追加式索引的形态保持一致。
    records.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.revision - b.revision)
    const lines = records.map(record => JSON.stringify(toIndexEntry(record)))
    const temp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await ensureDir(join(this.root, 'facts'))
    await writeFile(temp, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8')
    await rename(temp, this.path)
    return records.length
  }

  /**
   * 陈旧行过多时压缩一次。
   *
   * 和归档索引同一个思路：每次修订都重写整个索引不划算（清理上万行会写上万次），
   * 但一直不压缩，索引会随追加失败留下的残行不断膨胀、每次 load 要解析的行越来越多。
   * 只在「总行数 > 事实文件数 × COMPACT_RATIO」时重建，摊还下来修订成本接近 O(1)。
   *
   * @param aliveFacts 事实**文件**数（含同一自然键的多个 revision），不是自然键数。
   *   压缩的目标是把索引拉回与磁盘一致，基准必须是文件数 —— 用自然键数会把
   *   「一个键 5 个 revision」正常判成膨胀，每次修订都触发重建。
   */
  async compactIfNeeded(aliveFacts: number): Promise<boolean> {
    if (aliveFacts <= 0) return false
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch {
      return false
    }
    let lines = 0
    for (const line of raw.split('\n')) if (line.trim() !== '') lines += 1
    if (lines <= aliveFacts * COMPACT_RATIO) return false
    await this.rebuild().catch(() => 0)
    return true
  }

  async exists(): Promise<boolean> {
    try {
      await readFile(this.path, 'utf8')
      return true
    } catch {
      return false
    }
  }
}
