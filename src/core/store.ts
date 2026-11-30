/**
 * 文件存储：事实、修订索引、归档索引、执行记录、拒绝记录与来源状态。
 *
 * 设计取舍：不引入数据库客户端，用“确定性 factId + 独占创建 + 原子重命名”
 * 提供唯一约束语义；同一自然键的写入在一个锁文件内串行，等价于串行事务。
 * 事实文件一旦写入不再修改，修订以新增文件表示。
 */

import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ArchiveMeta, Category, ExecutionRecord, FactRecord, SourceState } from './contract.ts'
import type { FactInput } from './parse.ts'
import {
  appendLine, ensureDir, errorMessage, newExecId, pathExists, readJson, removeTree, sha256,
  sleep, stableStringify, utcMonth, writeJsonAtomic,
} from './util.ts'

export interface FactWriteResult {
  inserted: boolean
  revision: number
  factId: string
}

interface CurrentPointer {
  revision: number
  factId: string
  fingerprint: string
  updatedAt: string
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

  private withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(name) ?? Promise.resolve()
    const run = previous.then(task, task)
    this.queues.set(name, run.catch(() => undefined))
    return run
  }

  private async acquireFileLock(name: string): Promise<() => Promise<void>> {
    const dir = join(this.root, 'locks', `${name}.lock`)
    const deadline = Date.now() + 5000
    for (;;) {
      try {
        await mkdir(dir, { recursive: true })
        return async () => { await rm(dir, { recursive: true, force: true }) }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST') throw error
        if (Date.now() > deadline) {
          await rm(dir, { recursive: true, force: true })
          continue
        }
        await sleep(25)
      }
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
        await writeJsonAtomic(join(factDir, `${factId}.json`), stored)
        await writeJsonAtomic(currentPath, { revision, factId, fingerprint, updatedAt: stored.ingestedAt })
        await appendLine(join(keyDir, 'revisions.ndjson'), JSON.stringify({
          revision, factId, at: stored.ingestedAt, archiveId: stored.rawArchiveId,
        }))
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

  archivePaths(archiveId: string): { body: string; meta: string } {
    const safe = archiveId.split('/').map(segment => segment.replace(/[^A-Za-z0-9._-]/g, '_')).join('/')
    const base = join(this.root, 'archives', safe)
    return { body: `${base}.json.gz`, meta: `${base}.meta.json` }
  }

  async saveArchive(meta: ArchiveMeta, body: Buffer): Promise<{ deduped: boolean }> {
    const paths = this.archivePaths(meta.archiveId)
    if (await pathExists(paths.meta)) return { deduped: true }
    await ensureDir(join(paths.meta, '..'))
    await writeFile(paths.body, body)
    await writeJsonAtomic(paths.meta, meta)
    return { deduped: false }
  }

  async readArchive(archiveId: string): Promise<{ meta: ArchiveMeta; body: Buffer }> {
    const paths = this.archivePaths(archiveId)
    const meta = await readJson<ArchiveMeta>(paths.meta)
    if (!meta) throw new Error(`归档不存在：${archiveId}`)
    const body = await readFile(paths.body)
    return { meta, body }
  }

  async listArchives(limit = 50, sourceId?: string): Promise<ArchiveMeta[]> {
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

  async archiveUsage(): Promise<{ files: number; bytes: number }> {
    const files = await this.listFiles(join(this.root, 'archives'))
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
      const paths = this.archivePaths(meta.archiveId)
      for (const path of [paths.body, paths.meta]) {
        try {
          await rm(path, { force: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      removed += 1
    }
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
    return removed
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
