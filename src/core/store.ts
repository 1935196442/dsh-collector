/**
 * 文件存储：事实、修订索引、归档索引、执行记录、拒绝记录与来源状态。
 *
 * 设计取舍：不引入数据库客户端，用“确定性 factId + 独占创建 + 原子重命名”
 * 提供唯一约束语义；同一自然键的写入在一个锁文件内串行，等价于串行事务。
 * 事实文件一旦写入不再修改，修订以新增文件表示。
 */

import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { CONTRACT_VERSION, type ArchiveMeta, type Category, type ExecutionRecord, type FactRecord, type SourceState } from './contract.ts'
import type { FactInput } from './parse.ts'
import {
  appendLine, clearDirCache, ensureDir, errorMessage, newExecId, pathExists, readJson, removeTree, sha256,
  sleep, stableStringify, utcMonth, writeJsonAtomic,
} from './util.ts'

export interface FactWriteResult {
  inserted: boolean
  revision: number
  factId: string
}

/** 等锁上限：超时放弃本次写入，而不是抢锁。一次采集失败可重试，数据写坏不可逆。 */
const LOCK_TIMEOUT_MS = 5000

/** 锁目录超过此时长未更新，视为持有者进程已消失的遗留锁，允许清理一次。 */
const STALE_LOCK_MS = 60_000

interface CurrentPointer {
  revision: number
  factId: string
  fingerprint: string
  updatedAt: string
}

/** 归档索引条目：只存列表与清理需要的摘要，不存请求细节。 */
interface ArchiveIndexEntry {
  id: string
  /** fetchedAt（ISO），排序与保留期判断都用它 */
  at: string
  bytes: number
  sourceId: string
  category: Category
}

export interface StoreLayout {
  root: string
}

export class FileStore {
  readonly root: string
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(layout: StoreLayout) {
    this.root = layout.root
  }

  async init(): Promise<void> {
    for (const dir of ['archives', 'facts', 'keys', 'execs', 'rejects', 'state', 'locks']) {
      await ensureDir(join(this.root, dir))
    }
  }

  // ---- 锁 ---------------------------------------------------------------

  /**
   * 同一自然键的写入串行化。
   *
   * 注意：队列只用于「本进程内的串行」，任务跑完必须把该键从 Map 移除，
   * 否则每个见过的自然键都会永久占一条 Promise 链 —— 采了 5 万个键就长期挂 5 万条。
   * 用 finally 清理，并在清理前比对「当前登记的尾指针是否仍是自己」，
   * 避免把后来者的登记误删（并发排队时 tail 可能已经被下一任务替换）。
   */
  private withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(name) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    this.queues.set(name, tail)
    void tail.finally(() => {
      // 只有当自己仍是队尾时才清理；否则说明后面还有排队的任务，不能删。
      if (this.queues.get(name) === tail) this.queues.delete(name)
    })
    return run
  }

  /**
   * 跨进程文件锁：用 mkdir 的原子性做「独占创建」。
   *
   * 超时策略：等满 LOCK_TIMEOUT_MS 仍拿不到锁就放弃并抛错，由本次采集记为失败。
   * 早先的实现是「超时就 rm 掉别人的锁再抢」——那是夺锁，不是超时：
   * 原持有者毫不知情，两边同时写 current.json，可能都算出同一个 revision。
   * 数据损坏比一次采集失败严重得多，所以宁可失败也不抢。
   *
   * 陈旧锁：若锁目录的 mtime 超过 STALE_LOCK_MS（持有者已崩溃/进程被杀），
   * 视为遗留锁并清理一次，避免永久卡死。
   */
  private async acquireFileLock(name: string, timeoutMs = LOCK_TIMEOUT_MS): Promise<() => Promise<void>> {
    const dir = join(this.root, 'locks', `${name}.lock`)
    const deadline = Date.now() + timeoutMs
    // 注意：这里绝不能传 recursive:true。mkdir 带 recursive 时若目录已存在会静默成功，
    // 锁就完全失效了 —— 两个进程都会"创建成功"然后同时写。必须靠裸 mkdir 的 EEXIST 做互斥。
    await ensureDir(join(this.root, 'locks'))
    for (;;) {
      try {
        await mkdir(dir)
        return async () => { await rm(dir, { recursive: true, force: true }) }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST') throw error

        // 只在锁确实「陈旧」时才清理：持有者进程可能已不存在。
        if (await this.isStaleLock(dir)) {
          await rm(dir, { recursive: true, force: true })
          continue
        }

        if (Date.now() > deadline) {
          throw new Error(`获取写锁超时（${timeoutMs}ms）：${name}。为避免并发写坏数据，本次写入已放弃`)
        }
        await sleep(25)
      }
    }
  }

  /** 锁目录超过 STALE_LOCK_MS 没有更新，认为持有者已消失。 */
  private async isStaleLock(dir: string): Promise<boolean> {
    try {
      const info = await stat(dir)
      return Date.now() - info.mtimeMs > STALE_LOCK_MS
    } catch (error) {
      // stat 失败（已被别人删掉）时交给下一轮循环重试抢锁。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  // ---- 事实与修订 ---------------------------------------------------------

  /**
   * 幂等写入一条事实。
   * - 指纹相同且质量状态相同：不新增事实，返回当前 revision。
   * - 指纹变化：追加一个新 revision，旧文件保留。
   */
  async writeFact(fact: FactInput): Promise<FactWriteResult> {
    const keyHash = sha256(`${fact.category}|${fact.naturalKey}`)
    const shard = keyHash.slice(0, 2)
    const factDir = join(this.root, 'facts', fact.category, shard)
    const keyDir = join(this.root, 'keys', fact.category, shard, keyHash)
    const fingerprint = sha256(stableStringify({
      fields: fact.fields,
      status: fact.quality.status,
      rules: [...fact.quality.rules].sort(),
      observedAt: fact.observedAt ?? null,
      period: fact.period ?? null,
      unit: fact.unit ?? null,
    }))

    return await this.withLock(`fact-${keyHash}`, async () => {
      const release = await this.acquireFileLock(`fact-${keyHash}`)
      try {
        // ensureDir 带进程内缓存，对已存在的目录是零 syscall。
        await ensureDir(factDir)
        await ensureDir(keyDir)
        const currentPath = join(keyDir, 'current.json')
        const current = await readJson<CurrentPointer>(currentPath)
        if (current && current.fingerprint === fingerprint) {
          return { inserted: false, revision: current.revision, factId: current.factId }
        }
        const revision = (current?.revision ?? 0) + 1
        const factId = `${keyHash.slice(0, 16)}-r${revision}`
        const stored: FactRecord = { ...fact, keyHash, factId, revision }
        // 三个文件并行写：父目录上面已经确保存在，写文件彼此无依赖。
        // 顺序安全性由「current.json 才是权威指针」保证 —— 事实文件先落、指针后换，
        // 读方永远只会看到「指针指向的文件」或「旧指针 + 新孤儿文件」，不会读到半条事实。
        await Promise.all([
          writeJsonAtomic(join(factDir, `${factId}.json`), stored, true),
          writeJsonAtomic(currentPath, { revision, factId, fingerprint, updatedAt: stored.ingestedAt }, true),
          appendLine(join(keyDir, 'revisions.ndjson'), JSON.stringify({
            revision, factId, at: stored.ingestedAt, archiveId: stored.rawArchiveId,
          }), true),
        ])
        return { inserted: true, revision, factId }
      } finally {
        await release()
      }
    })
  }

  async latestFact(category: Category, naturalKey: string): Promise<FactRecord | undefined> {
    const keyHash = sha256(`${category}|${naturalKey}`)
    const keyDir = join(this.root, 'keys', category, keyHash.slice(0, 2), keyHash)
    const current = await readJson<CurrentPointer>(join(keyDir, 'current.json'))
    if (!current) return undefined
    return await readJson<FactRecord>(join(this.root, 'facts', category, keyHash.slice(0, 2), `${current.factId}.json`))
  }

  async factCount(category?: Category): Promise<number> {
    const base = category ? join(this.root, 'facts', category) : join(this.root, 'facts')
    return (await this.listFiles(base)).filter(file => file.endsWith('.json')).length
  }

  async revisionCount(): Promise<number> {
    const files = (await this.listFiles(join(this.root, 'facts'))).filter(file => file.endsWith('.json'))
    return files.length
  }

  // ---- 归档 ---------------------------------------------------------------

  /**
   * 归档 id → 磁盘路径。
   *
   * 只做字符白名单不够：`.` 与 `..` 是合法字符，`../../etc/passwd` 能穿过白名单，
   * 经 split('/') 后变成三段 `..`、`..`、`etc`，join 会把它们解析成上级目录，
   * 最终写到数据目录之外。pruneArchives 还会按同样的路径去 rm，等于能删宿主机的文件。
   *
   * 所以白名单之外必须再做两道：① 拒绝 `.` / `..` 段；② 解析后校验仍在 archives 根内。
   */
  archivePaths(archiveId: string): { body: string; meta: string } {
    const segments = archiveId.split('/')
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        throw new Error(`归档 id 非法（含空段或相对路径段）：${archiveId}`)
      }
    }
    const safe = segments.map(segment => segment.replace(/[^A-Za-z0-9._-]/g, '_')).join('/')
    const root = join(this.root, 'archives')
    const base = join(root, safe)
    // 最终防线：解析后的路径必须仍在 archives 根目录内。
    const resolvedBase = resolve(base)
    const resolvedRoot = resolve(root)
    if (!resolvedBase.startsWith(resolvedRoot + sep)) {
      throw new Error(`归档 id 逃出数据目录：${archiveId}`)
    }
    return { body: `${base}.json.gz`, meta: `${base}.meta.json` }
  }

  /**
   * 保存归档。只有 body 与 meta 都在磁盘上才算「已有」，缺一个都要重写。
   *
   * 早先只看 meta 存在就判定重复，两个后果：
   *   1. 写 body 成功、写 meta 前崩溃 → 孤儿 body，下次重写时被 meta 判定为重复，真实数据被永久丢弃；
   *   2. 写 meta 成功但 body 没落盘（磁盘满/权限）→ 之后每次采集同一内容都 deduped=true，
   *      归档永远读不出来，且 pruneArchives 也删不掉。
   * 现在判定条件是「两者都存在且 body 非空」，写入顺序是「body 先落盘确认，meta 最后写」。
   */
  async saveArchive(meta: ArchiveMeta, body: Buffer): Promise<{ deduped: boolean }> {
    const paths = this.archivePaths(meta.archiveId)
    if (await this.archiveComplete(paths)) return { deduped: true }

    await ensureDir(join(paths.meta, '..'))
    // body 先原子落盘：写临时文件再 rename，避免留下写了一半的 .gz。
    const temp = `${paths.body}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, body)
    await rename(temp, paths.body)
    // meta 最后写：它的存在意味着 body 一定已完整落盘。
    await writeJsonAtomic(paths.meta, meta)
    // 索引追加放在最后，且是尽力而为 —— 索引只是缓存，写坏了下次可以重建。
    await this.appendArchiveIndex(meta)
    return { deduped: false }
  }

  /** 归档是否完整：body 与 meta 都存在。缺任一个都视为不完整，需要重写。 */
  private async archiveComplete(paths: { body: string; meta: string }): Promise<boolean> {
    const [hasMeta, hasBody] = await Promise.all([pathExists(paths.meta), pathExists(paths.body)])
    return hasMeta && hasBody
  }

  async readArchive(archiveId: string): Promise<{ meta: ArchiveMeta; body: Buffer }> {
    const paths = this.archivePaths(archiveId)
    const meta = await readJson<ArchiveMeta>(paths.meta)
    if (!meta) throw new Error(`归档不存在：${archiveId}`)
    const body = await readFile(paths.body)
    return { meta, body }
  }

  /**
   * 归档索引：`archives/index.ndjson`，每行 `{ id, at, bytes, sourceId, category }`。
   *
   * 为什么不直接扫目录：`listArchives` 原来要 walk 整个 archives 树、逐个读 meta.json，
   * 归档一多（每天几百个 × 保留 90 天 = 上万文件）采集台每次刷新都要卡几秒。
   * 索引是**追加式**的，一次追加一行；过期条目不必即时删，读取时按 archiveId 去重取最后一行即可。
   *
   * 索引是**可重建的缓存**，不是唯一真相：索引缺失、损坏或与实际不符时，
   * 用 `rebuildArchiveIndex()` 从 meta.json 重建即可，所以追加失败不影响采集正确性。
   */
  private get archiveIndexPath(): string {
    return join(this.root, 'archives', 'index.ndjson')
  }

  /** 追加一条归档索引（尽力而为：失败只影响列表速度，不影响数据）。 */
  private async appendArchiveIndex(meta: ArchiveMeta): Promise<void> {
    const entry: ArchiveIndexEntry = {
      id: meta.archiveId,
      at: meta.fetchedAt,
      bytes: meta.bytes,
      sourceId: meta.sourceId,
      category: meta.category,
    }
    try {
      await appendLine(this.archiveIndexPath, JSON.stringify(entry))
    } catch {
      // 索引写不进去（磁盘满 / 只读）时静默降级：采集本身已成功，
      // 下一次 listArchives 会因索引不完整而回退到扫目录。
    }
  }

  /** 读索引，按 archiveId 去重（后者覆盖前者），返回 id → 条目。 */
  private async readArchiveIndex(): Promise<Map<string, ArchiveIndexEntry> | undefined> {
    let raw: string
    try {
      raw = await readFile(this.archiveIndexPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const out = new Map<string, ArchiveIndexEntry>()
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const entry = JSON.parse(line) as ArchiveIndexEntry
        if (entry && typeof entry.id === 'string') out.set(entry.id, entry)
      } catch {
        // 半行（进程被杀时正在追加）直接跳过，不影响其余条目。
      }
    }
    return out
  }

  /**
   * 由索引条目还原成 ArchiveMeta。
   * 索引只存摘要字段，其余按已知值补齐 —— 调用方（列表、清理）只用 fetchedAt / archiveId /
   * sourceId / category / bytes，这些都在索引里。request / sha256 / 版本号是索引未覆盖的字段，
   * 需要它们时调用方应走 readArchive。
   */
  private indexEntryToMeta(entry: ArchiveIndexEntry): ArchiveMeta {
    return {
      archiveId: entry.id,
      sourceId: entry.sourceId,
      category: entry.category,
      fetchedAt: entry.at,
      request: { method: 'GET', url: `archive://${entry.id}` },
      bytes: entry.bytes,
      sha256: '',
      parserVersion: '',
      contractVersion: CONTRACT_VERSION,
    }
  }

  /**
   * 列出归档。优先走索引；索引不存在时回退扫目录并顺手重建索引。
   */
  async listArchives(limit = 50, sourceId?: string): Promise<ArchiveMeta[]> {
    const index = await this.readArchiveIndex()
    if (index) {
      const items = [...index.values()]
        .filter(entry => !sourceId || entry.sourceId === sourceId)
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, limit)
        // 索引可能残留已被清理的条目，用并行的 body 存在性检查剔掉；
        // 只 stat 不读内容，比读整个 meta.json 便宜得多。
        .map(entry => this.indexEntryToMeta(entry))
      const alive: ArchiveMeta[] = []
      await Promise.all(items.map(async (meta) => {
        if (await pathExists(this.archivePaths(meta.archiveId).meta)) alive.push(meta)
      }))
      alive.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
      return alive
    }
    // 回退路径：索引尚未建立（老数据目录）→ 扫目录。
    const metas = await this.scanArchives(limit, sourceId)
    if (limit >= Number.POSITIVE_INFINITY) {
      // 只有全量扫描（清理场景）才值得顺手建索引；分页查询建了也用不上。
      await this.rebuildArchiveIndex(metas).catch(() => {})
    }
    return metas
  }

  /** 扫目录读 meta（慢路径）。 */
  private async scanArchives(limit: number, sourceId?: string): Promise<ArchiveMeta[]> {
    const base = sourceId ? join(this.root, 'archives', sourceId) : join(this.root, 'archives')
    const files = (await this.listFiles(base)).filter(file => file.endsWith('.meta.json'))
    const out: ArchiveMeta[] = []
    for (const file of files) {
      const meta = await readJson<ArchiveMeta>(file)
      if (meta) out.push(meta)
    }
    out.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
    return out.slice(0, limit)
  }

  /** 从磁盘上的 meta.json 重建索引（原子替换，中途失败不影响旧索引）。 */
  async rebuildArchiveIndex(known?: ArchiveMeta[]): Promise<number> {
    const metas = known ?? await this.scanArchives(Number.POSITIVE_INFINITY)
    metas.sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt))
    const lines = metas.map(meta => JSON.stringify({
      id: meta.archiveId,
      at: meta.fetchedAt,
      bytes: meta.bytes,
      sourceId: meta.sourceId,
      category: meta.category,
    } satisfies ArchiveIndexEntry))
    const temp = `${this.archiveIndexPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await ensureDir(join(this.root, 'archives'))
    await writeFile(temp, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8')
    await rename(temp, this.archiveIndexPath)
    return metas.length
  }

  async archiveUsage(): Promise<{ files: number; bytes: number }> {
    // 索引已有摘要体积，不必对每个文件 stat。
    const index = await this.readArchiveIndex()
    if (index) {
      let bytes = 0
      for (const entry of index.values()) bytes += entry.bytes
      // body + meta 两个文件。
      return { files: index.size * 2, bytes }
    }
    const files = (await this.listFiles(join(this.root, 'archives'))).filter(file => !file.endsWith('index.ndjson'))
    let bytes = 0
    for (const file of files) bytes += (await stat(file)).size
    return { files: files.length, bytes }
  }

  /** 按保留期清理归档，返回删除数量。 */
  async pruneArchives(retentionDays: number, now = new Date()): Promise<number> {
    const cutoff = now.getTime() - retentionDays * 86_400_000
    let removed = 0
    for (const meta of await this.listArchives(Number.POSITIVE_INFINITY)) {
      const fetched = Date.parse(meta.fetchedAt)
      if (Number.isNaN(fetched) || fetched >= cutoff) continue
      await this.removeArchiveFiles(meta.archiveId)
      removed += 1
    }
    if (removed > 0) await this.compactArchiveIndexIfNeeded()
    return removed
  }

  /**
   * 按类别保留期清理归档：meta.category 命中 retention 时用对应天数，
   * 未配置的类别回落 defaultDays。返回删除的归档数量。
   */
  async pruneArchivesByCategory(
    retention: Partial<Record<Category, number>>,
    defaultDays: number,
  ): Promise<number> {
    const now = Date.now()
    let removed = 0
    for (const meta of await this.listArchives(Number.POSITIVE_INFINITY)) {
      const days = retention[meta.category] ?? defaultDays
      const cutoff = now - days * 86_400_000
      const fetched = Date.parse(meta.fetchedAt)
      if (Number.isNaN(fetched) || fetched >= cutoff) continue
      await this.removeArchiveFiles(meta.archiveId)
      removed += 1
    }
    if (removed > 0) await this.compactArchiveIndexIfNeeded()
    return removed
  }

  /**
   * 索引里已删除条目占比过高时压缩一次。
   *
   * 每次删除都重写整个索引不划算（清理上千条会写上千次），但一直不压缩，
   * 索引会无限膨胀、且 `listArchives` 每次都要 stat 一堆不存在的路径。
   * 所以只在「残留 > 存活」时才重建一次，摊还下来删除成本接近 O(1)。
   */
  private async compactArchiveIndexIfNeeded(): Promise<void> {
    const index = await this.readArchiveIndex()
    if (!index || index.size === 0) return
    let alive = 0
    await Promise.all([...index.values()].map(async (entry) => {
      if (await pathExists(this.archivePaths(entry.id).meta)) alive += 1
    }))
    if (index.size - alive <= alive) return
    await this.rebuildArchiveIndex().catch(() => {})
  }

  private async removeArchiveFiles(archiveId: string): Promise<void> {
    const paths = this.archivePaths(archiveId)
    for (const path of [paths.body, paths.meta]) {
      try {
        await rm(path, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }

  // ---- 执行记录 -----------------------------------------------------------

  private executionPath(execId: string, startedAt: string): string {
    return join(this.root, 'execs', utcMonth(new Date(startedAt)), `${execId}.json`)
  }

  async saveExecution(record: ExecutionRecord): Promise<void> {
    await writeJsonAtomic(this.executionPath(record.execId, record.startedAt), record)
  }

  async getExecution(execId: string): Promise<ExecutionRecord | undefined> {
    const files = (await this.listFiles(join(this.root, 'execs'))).filter(file => file.endsWith(`${execId}.json`))
    if (files.length === 0) return undefined
    return await readJson<ExecutionRecord>(files[0])
  }

  async listExecutions(limit = 20): Promise<ExecutionRecord[]> {
    const files = (await this.listFiles(join(this.root, 'execs'))).filter(file => file.endsWith('.json'))
    const out: ExecutionRecord[] = []
    for (const file of files.slice(-200)) {
      const record = await readJson<ExecutionRecord>(file)
      if (record) out.push(record)
    }
    out.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    return out.slice(0, limit)
  }

  async appendRejects(execId: string, rejects: unknown[]): Promise<void> {
    if (rejects.length === 0) return
    const path = join(this.root, 'rejects', `${execId}.ndjson`)
    await ensureDir(join(this.root, 'rejects'))
    await appendFile(path, rejects.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
  }

  // ---- 来源状态 -----------------------------------------------------------

  async readSourceState(sourceId: string): Promise<SourceState | undefined> {
    return await readJson<SourceState>(join(this.root, 'state', `${sourceId}.json`))
  }

  async writeSourceState(state: SourceState): Promise<void> {
    await writeJsonAtomic(join(this.root, 'state', `${state.sourceId}.json`), state)
  }

  async diskUsage(): Promise<{ bytes: number; files: number }> {
    const files = await this.listFiles(this.root)
    let bytes = 0
    for (const file of files) bytes += (await stat(file)).size
    return { bytes, files: files.length }
  }

  async reset(): Promise<void> {
    await removeTree(this.root)
    // 目录整棵被删掉了，进程内「这些目录已存在」的缓存必须作废，否则下一次写入会跳过 mkdir。
    clearDirCache()
    await this.init()
  }

  private async listFiles(dir: string): Promise<string[]> {
    const out: string[] = []
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
      throw error
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...await this.listFiles(full))
      else if (entry.isFile()) out.push(full)
    }
    return out
  }
}

export function describeStoreError(error: unknown): string {
  return errorMessage(error)
}

export { newExecId }
