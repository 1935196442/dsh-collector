/**
 * 归档与归档索引。
 *
 * 两个独立的东西放在一个文件里是有意的：
 * 索引的每条规则（追加、去重、残留剔除、压缩条件）都由归档的写删生命周期决定，
 * 拆开看会变成「两个文件互相猜对方什么时候写」。
 *
 * 磁盘布局：
 *   archives/<sourceId>/<YYYY-MM-DD>/<sha256前24>.json.gz   压缩后的原始响应体
 *   archives/<sourceId>/<YYYY-MM-DD>/<sha256前24>.meta.json 元信息
 *   archives/index.ndjson                                    追加式索引（可重建缓存）
 */

import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { ArchiveMeta, Category } from '../contract.ts'
import { CONTRACT_VERSION } from '../contract.ts'
import { appendLine, ensureDir, listFiles, pathExists, readJson, writeJsonAtomic } from '../util.ts'

/** 归档树深度：archives/<source>/<day>/<file> 是 3 层。 */
const ARCHIVE_SCAN_DEPTH = 4

/** 归档索引条目：只存列表与清理需要的摘要，不存请求细节。 */
interface ArchiveIndexEntry {
  id: string
  /** fetchedAt（ISO），排序与保留期判断都用它 */
  at: string
  bytes: number
  sourceId: string
  category: Category
}

export class ArchiveRepo {
  constructor(private readonly root: string) {}

  /**
   * 归档 id → 磁盘路径。
   *
   * 只做字符白名单不够：`.` 与 `..` 是合法字符，`../../etc/passwd` 能穿过白名单，
   * 经 split('/') 后变成三段 `..`、`..`、`etc`，join 会把它们解析成上级目录，
   * 最终写到数据目录之外。pruneArchives 还会按同样的路径去 rm，等于能删宿主机的文件。
   *
   * 所以白名单之外必须再做两道：① 拒绝 `.` / `..` 段；② 解析后校验仍在 archives 根内。
   */
  paths(archiveId: string): { body: string; meta: string } {
    const segments = archiveId.split('/')
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        throw new Error(`归档 id 非法（含空段或相对路径段）：${archiveId}`)
      }
    }
    const safe = segments.map(segment => segment.replace(/[^A-Za-z0-9._-]/g, '_')).join('/')
    const archivesRoot = join(this.root, 'archives')
    const base = join(archivesRoot, safe)
    // 最终防线：解析后的路径必须仍在 archives 根目录内。
    const resolvedBase = resolve(base)
    const resolvedRoot = resolve(archivesRoot)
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
  async save(meta: ArchiveMeta, body: Buffer): Promise<{ deduped: boolean }> {
    const paths = this.paths(meta.archiveId)
    if (await this.complete(paths)) return { deduped: true }

    await ensureDir(join(paths.meta, '..'))
    // body 先原子落盘：写临时文件再 rename，避免留下写了一半的 .gz。
    const temp = `${paths.body}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, body)
    await rename(temp, paths.body)
    // meta 最后写：它的存在意味着 body 一定已完整落盘。
    await writeJsonAtomic(paths.meta, meta)
    // 索引追加放在最后，且是尽力而为 —— 索引只是缓存，写坏了下次可以重建。
    await this.appendIndex(meta)
    return { deduped: false }
  }

  /** 归档是否完整：body 与 meta 都存在。缺任一个都视为不完整，需要重写。 */
  private async complete(paths: { body: string; meta: string }): Promise<boolean> {
    const [hasMeta, hasBody] = await Promise.all([pathExists(paths.meta), pathExists(paths.body)])
    return hasMeta && hasBody
  }

  /**
   * 归档是否还活着：以 meta 文件是否存在为准。
   *
   * 不查 archives/index.ndjson —— 索引只是尽力而为的缓存，可能残留已删条目、也可能
   * 缺尚未入索引的条目；meta 落盘才是归档完整保存的事实依据（见 save() 的注释）。
   * 非法 id（路径穿越段）按「不存在」处理，不向外抛。
   */
  async alive(archiveId: string): Promise<boolean> {
    let metaPath: string
    try {
      metaPath = this.paths(archiveId).meta
    } catch {
      return false
    }
    return await pathExists(metaPath)
  }

  async read(archiveId: string): Promise<{ meta: ArchiveMeta; body: Buffer }> {
    const paths = this.paths(archiveId)
    const meta = await readJson<ArchiveMeta>(paths.meta)
    if (!meta) throw new Error(`归档不存在：${archiveId}`)
    const body = await readFile(paths.body)
    return { meta, body }
  }

  /**
   * 归档索引：`archives/index.ndjson`，每行 `{ id, at, bytes, sourceId, category }`。
   *
   * 为什么不直接扫目录：`list` 原来要 walk 整个 archives 树、逐个读 meta.json，
   * 归档一多（每天几百个 × 保留 90 天 = 上万文件）采集台每次刷新都要卡几秒。
   * 索引是**追加式**的，一次追加一行；过期条目不必即时删，读取时按 archiveId 去重取最后一行即可。
   *
   * 索引是**可重建的缓存**，不是唯一真相：索引缺失、损坏或与实际不符时，
   * 用 `rebuildIndex()` 从 meta.json 重建即可，所以追加失败不影响采集正确性。
   */
  private get indexPath(): string {
    return join(this.root, 'archives', 'index.ndjson')
  }

  /** 追加一条归档索引（尽力而为：失败只影响列表速度，不影响数据）。 */
  private async appendIndex(meta: ArchiveMeta): Promise<void> {
    const entry: ArchiveIndexEntry = {
      id: meta.archiveId,
      at: meta.fetchedAt,
      bytes: meta.bytes,
      sourceId: meta.sourceId,
      category: meta.category,
    }
    try {
      await appendLine(this.indexPath, JSON.stringify(entry))
    } catch {
      // 索引写不进去（磁盘满 / 只读）时静默降级：采集本身已成功，
      // 下一次 list 会因索引不完整而回退到扫目录。
    }
  }

  /** 读索引，按 archiveId 去重（后者覆盖前者），返回 id → 条目。 */
  private async readIndex(): Promise<Map<string, ArchiveIndexEntry> | undefined> {
    let raw: string
    try {
      raw = await readFile(this.indexPath, 'utf8')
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
   * 需要它们时调用方应走 read。
   */
  private entryToMeta(entry: ArchiveIndexEntry): ArchiveMeta {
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

  /** 列出归档。优先走索引；索引不存在时回退扫目录并顺手重建索引。 */
  async list(limit = 50, sourceId?: string): Promise<ArchiveMeta[]> {
    const index = await this.readIndex()
    if (index) {
      const items = [...index.values()]
        .filter(entry => !sourceId || entry.sourceId === sourceId)
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, limit)
        // 索引可能残留已被清理的条目，用并行的 body 存在性检查剔掉；
        // 只 stat 不读内容，比读整个 meta.json 便宜得多。
        .map(entry => this.entryToMeta(entry))
      const alive: ArchiveMeta[] = []
      await Promise.all(items.map(async (meta) => {
        if (await pathExists(this.paths(meta.archiveId).meta)) alive.push(meta)
      }))
      alive.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
      return alive
    }
    // 回退路径：索引尚未建立（老数据目录）→ 扫目录。
    const metas = await this.scan(limit, sourceId)
    if (limit >= Number.POSITIVE_INFINITY) {
      // 只有全量扫描（清理场景）才值得顺手建索引；分页查询建了也用不上。
      await this.rebuildIndex(metas).catch(() => {})
    }
    return metas
  }

  /** 扫目录读 meta（慢路径）。 */
  async scan(limit: number, sourceId?: string): Promise<ArchiveMeta[]> {
    const base = sourceId ? join(this.root, 'archives', sourceId) : join(this.root, 'archives')
    const files = (await listFiles(base, ARCHIVE_SCAN_DEPTH)).filter(file => file.endsWith('.meta.json'))
    const out: ArchiveMeta[] = []
    for (const file of files) {
      const meta = await readJson<ArchiveMeta>(file)
      if (meta) out.push(meta)
    }
    out.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
    return out.slice(0, limit)
  }

  /** 从磁盘上的 meta.json 重建索引（原子替换，中途失败不影响旧索引）。 */
  async rebuildIndex(known?: ArchiveMeta[]): Promise<number> {
    const metas = known ?? await this.scan(Number.POSITIVE_INFINITY)
    metas.sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt))
    const lines = metas.map(meta => JSON.stringify({
      id: meta.archiveId,
      at: meta.fetchedAt,
      bytes: meta.bytes,
      sourceId: meta.sourceId,
      category: meta.category,
    } satisfies ArchiveIndexEntry))
    const temp = `${this.indexPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await ensureDir(join(this.root, 'archives'))
    await writeFile(temp, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8')
    await rename(temp, this.indexPath)
    return metas.length
  }

  async usage(): Promise<{ files: number; bytes: number }> {
    // 索引已有摘要体积，不必对每个文件 stat。
    const index = await this.readIndex()
    if (index) {
      let bytes = 0
      for (const entry of index.values()) bytes += entry.bytes
      // body + meta 两个文件。
      return { files: index.size * 2, bytes }
    }
    const files = (await listFiles(join(this.root, 'archives'), ARCHIVE_SCAN_DEPTH))
      .filter(file => !file.endsWith('index.ndjson'))
    let bytes = 0
    for (const file of files) bytes += (await stat(file)).size
    return { files: files.length, bytes }
  }

  /** 按保留期清理归档，返回删除数量。 */
  async prune(retentionDays: number, now = new Date()): Promise<number> {
    const cutoff = now.getTime() - retentionDays * 86_400_000
    let removed = 0
    for (const meta of await this.list(Number.POSITIVE_INFINITY)) {
      const fetched = Date.parse(meta.fetchedAt)
      if (Number.isNaN(fetched) || fetched >= cutoff) continue
      await this.removeFiles(meta.archiveId)
      removed += 1
    }
    if (removed > 0) await this.compactIndexIfNeeded()
    return removed
  }

  /**
   * 按类别保留期清理归档：meta.category 命中 retention 时用对应天数，
   * 未配置的类别回落 defaultDays。返回删除的归档数量。
   */
  async pruneByCategory(retention: Partial<Record<Category, number>>, defaultDays: number): Promise<number> {
    const now = Date.now()
    let removed = 0
    for (const meta of await this.list(Number.POSITIVE_INFINITY)) {
      const days = retention[meta.category] ?? defaultDays
      const cutoff = now - days * 86_400_000
      const fetched = Date.parse(meta.fetchedAt)
      if (Number.isNaN(fetched) || fetched >= cutoff) continue
      await this.removeFiles(meta.archiveId)
      removed += 1
    }
    if (removed > 0) await this.compactIndexIfNeeded()
    return removed
  }

  /**
   * 索引里已删除条目占比过高时压缩一次。
   *
   * 每次删除都重写整个索引不划算（清理上千条会写上千次），但一直不压缩，
   * 索引会无限膨胀、且 `list` 每次都要 stat 一堆不存在的路径。
   * 所以只在「残留 > 存活」时才重建一次，摊还下来删除成本接近 O(1)。
   */
  private async compactIndexIfNeeded(): Promise<void> {
    const index = await this.readIndex()
    if (!index || index.size === 0) return
    let alive = 0
    await Promise.all([...index.values()].map(async (entry) => {
      if (await pathExists(this.paths(entry.id).meta)) alive += 1
    }))
    if (index.size - alive <= alive) return
    await this.rebuildIndex().catch(() => {})
  }

  private async removeFiles(archiveId: string): Promise<void> {
    const paths = this.paths(archiveId)
    for (const path of [paths.body, paths.meta]) {
      try {
        await rm(path, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
}
