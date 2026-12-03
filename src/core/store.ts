/**
 * 文件存储：事实、修订索引、归档索引、执行记录、拒绝记录与来源状态。
 *
 * 设计取舍：不引入数据库客户端，用“确定性 factId + 独占创建 + 原子重命名”
 * 提供唯一约束语义；同一自然键的写入在一个锁文件内串行，等价于串行事务。
 * 事实文件一旦写入不再修改，修订以新增文件表示。
 *
 * 本存储假设：数据目录只由本进程写入、单机运行、不同时被外部程序修改。
 * 多进程写入、目录规模超过十万级文件、需要跨机共享时，应迁移到数据库，
 * 而不是在文件层叠加锁与索引。
 *
 * 本文件只做装配与对外 API：真正干活的是 store/ 下的五个模块，
 * 按「失败模式」而不是「名词」拆 —— 锁、事实、归档、执行记录、状态各自的可恢复性完全不同。
 * 对外仍暴露同一个 FileStore，既有调用点（`store.writeFact()` / `store.root` 等）零改动。
 */

import { stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { ArchiveMeta, Category, ExecutionRecord, FactRecord, SourceState } from './contract.ts'
import type { FactInput } from './parse.ts'
import { ensureDir, errorMessage, listFiles, newExecId } from './util.ts'
import { ArchiveRepo } from './store/archives.ts'
import { ExecRepo, type ExecPruneResult } from './store/execs.ts'
import { FactRepo, type FactWriteResult } from './store/facts.ts'
import type { LoadOutcome } from './store/factIndex.ts'
import { acquireFileLock, KeyedQueue } from './store/locks.ts'
import { resetDataDir, StateRepo } from './store/state.ts'

export type { FactWriteResult } from './store/facts.ts'
export type { FactIndexEntry, LoadOutcome } from './store/factIndex.ts'

/** 数据目录下必须预先存在的子目录。 */
const DIRS = ['archives', 'facts', 'keys', 'execs', 'rejects', 'state', 'locks']

/** 全库遍历深度：最深的 keys/<cat>/<shard>/<hash>/<file> 是 4 层，留余量。 */
const STORE_SCAN_DEPTH = 8

export interface StoreLayout {
  root: string
}

export class FileStore {
  readonly root: string
  private readonly queue = new KeyedQueue()
  private readonly facts: FactRepo
  private readonly archives: ArchiveRepo
  private readonly execs: ExecRepo
  private readonly states: StateRepo

  constructor(layout: StoreLayout) {
    this.root = layout.root
    this.facts = new FactRepo(this.root, this.queue)
    this.archives = new ArchiveRepo(this.root)
    this.execs = new ExecRepo(this.root)
    this.states = new StateRepo(this.root)
  }

  /**
   * 事实库的当前写入代数（装配层透出）。
   *
   * 详细语义与「为什么缓存删了还保留它」见 `store/facts.ts` 里 `version` 的注释。
   * 一句话：原本是查询缓存的失效键，缓存随事实级索引上线而移除后，
   * 它作为「本进程是否写过」的廉价信号留着，供查询路径的 `factCount` 优化与测试使用。
   */
  get factVersion(): number {
    return this.facts.version
  }

  async init(): Promise<void> {
    for (const dir of DIRS) {
      await ensureDir(join(this.root, dir))
    }
  }

  // ---- 事实与修订 ---------------------------------------------------------

  /** 幂等写入一条事实。指纹不变则不新增修订，返回当前 revision。 */
  async writeFact(fact: FactInput): Promise<FactWriteResult> {
    return await this.facts.write(fact)
  }

  async latestFact(category: Category, naturalKey: string): Promise<FactRecord | undefined> {
    return await this.facts.latest(category, naturalKey)
  }

  async factCount(category?: Category): Promise<number> {
    return await this.facts.count(category)
  }

  /**
   * 自然键总数（`keys/**​/current.json` 的个数）。
   *
   * 这是**索引有效性判定的唯一正确基准**：索引一行对应一个自然键。
   * 别改用 `factCount()` —— 它数的是事实文件，同一键的每个 revision 各占一个，
   * 一比就把有修订的索引永久判成 stale（详见 `store/factIndex.ts` 的 `load()`）。
   */
  async keyCount(): Promise<number> {
    return await this.facts.keyCount()
  }

  async revisionCount(): Promise<number> {
    return await this.facts.revisionCount()
  }

  // ---- 事实级索引 ---------------------------------------------------------

  /**
   * 读事实索引（已按 keyHash 去重到最新 revision）。
   * @param aliveKeys 磁盘上的自然键数，用来判断索引是否落后（与索引同口径）。
   */
  async loadFactIndex(aliveKeys?: number): Promise<LoadOutcome> {
    return await this.facts.index.load(aliveKeys)
  }

  /** 从事实文件重建索引，返回写入行数。 */
  async rebuildFactIndex(): Promise<number> {
    return await this.facts.rebuildIndex()
  }

  /** 陈旧行过多时压缩索引，返回是否真的重建了。基准是事实**文件**数，不是键数。 */
  async compactFactIndex(aliveFacts: number): Promise<boolean> {
    return await this.facts.index.compactIfNeeded(aliveFacts)
  }

  /** 索引覆盖的自然键数。诊断用；查询主路径不需要（`load()` 内部已判定落后）。 */
  async countFactIndexKeys(): Promise<number> {
    return await this.facts.index.countKeys()
  }

  // ---- 归档 ---------------------------------------------------------------

  /** 归档 id → 磁盘路径（含路径穿越防护）。 */
  archivePaths(archiveId: string): { body: string; meta: string } {
    return this.archives.paths(archiveId)
  }

  async saveArchive(meta: ArchiveMeta, body: Buffer): Promise<{ deduped: boolean }> {
    return await this.archives.save(meta, body)
  }

  async readArchive(archiveId: string): Promise<{ meta: ArchiveMeta; body: Buffer }> {
    return await this.archives.read(archiveId)
  }

  async listArchives(limit = 50, sourceId?: string): Promise<ArchiveMeta[]> {
    return await this.archives.list(limit, sourceId)
  }

  async rebuildArchiveIndex(known?: ArchiveMeta[]): Promise<number> {
    return await this.archives.rebuildIndex(known)
  }

  async archiveUsage(): Promise<{ files: number; bytes: number }> {
    return await this.archives.usage()
  }

  async pruneArchives(retentionDays: number, now = new Date()): Promise<number> {
    return await this.archives.prune(retentionDays, now)
  }

  async pruneArchivesByCategory(
    retention: Partial<Record<Category, number>>,
    defaultDays: number,
  ): Promise<number> {
    return await this.archives.pruneByCategory(retention, defaultDays)
  }

  // ---- 执行记录 -----------------------------------------------------------

  async saveExecution(record: ExecutionRecord): Promise<void> {
    return await this.execs.save(record)
  }

  async getExecution(execId: string): Promise<ExecutionRecord | undefined> {
    return await this.execs.get(execId)
  }

  async listExecutions(limit = 20): Promise<ExecutionRecord[]> {
    return await this.execs.list(limit)
  }

  async appendRejects(execId: string, rejects: unknown[]): Promise<void> {
    return await this.execs.appendRejects(execId, rejects)
  }

  /** 按保留期清理执行记录与跟随的拒绝记录（含历史遗留的孤儿 rejects）。 */
  async pruneExecutions(
    retentionDays: number,
    now?: Date,
    onWarn?: (message: string) => void,
  ): Promise<ExecPruneResult> {
    return await this.execs.prune(retentionDays, now, onWarn)
  }

  /**
   * 裁剪修订流水：归档已删且非当前版本的行才裁；不碰 current.json 与事实文件。
   *
   * @param onWarn 告警回调。
   * @param aliveOverride **仅供测试**：替换「归档是否还在」的判定。生产调用不要传，
   *   否则等于让调用方决定哪些修订算过期，裁剪边界会失去可预期性。
   */
  async pruneRevisions(
    onWarn?: (message: string) => void,
    aliveOverride?: (archiveId: string) => Promise<boolean>,
  ): Promise<number> {
    const alive = aliveOverride ?? ((archiveId: string) => this.archives.alive(archiveId))
    return await this.facts.pruneRevisions(alive, onWarn)
  }

  // ---- 来源状态 -----------------------------------------------------------

  async readSourceState(sourceId: string): Promise<SourceState | undefined> {
    return await this.states.read(sourceId)
  }

  async writeSourceState(state: SourceState): Promise<void> {
    return await this.states.write(state)
  }

  async diskUsage(): Promise<{ bytes: number; files: number }> {
    return await this.states.diskUsage()
  }

  /**
   * 存储用量总览：整个数据目录（不含 locks/）的字节数，以及 execs / rejects 文件数。
   * facts / revisions / archives 的计数走各自仓的既有方法，这里只补新增的三类。
   */
  async storageOverview(): Promise<{ totalBytes: number; execFiles: number; rejectFiles: number }> {
    const files = await listFiles(this.root, STORE_SCAN_DEPTH)
    let totalBytes = 0
    let execFiles = 0
    let rejectFiles = 0
    for (const file of files) {
      const segments = file.split(sep)
      if (segments.includes('locks')) continue
      totalBytes += (await stat(file)).size
      if (segments.includes('execs')) execFiles += 1
      else if (segments.includes('rejects')) rejectFiles += 1
    }
    return { totalBytes, execFiles, rejectFiles }
  }

  async reset(): Promise<void> {
    // 清空也是一次状态变更，写入代数必须前进（见 facts.ts 的 version 注释）。
    // 注意事实级索引就在数据目录里，会被 resetDataDir 一并删掉，不需要单独处理。
    this.facts.invalidate()
    await resetDataDir(this.root, () => this.init())
  }
  // ---- 内部测试接缝（不是对外契约）----------------------------------------

  /**
   * 进程内写队列与跨进程文件锁。
   *
   * 这两个接口刻意暴露在实例上：锁的行为（超时放弃、不夺锁、陈旧锁回收、队列跑完清理）
   * 只能通过真实持锁来验证，回归测试必须能直接调用它们。
   * 加上 `@internal` 前缀是提醒：业务代码请用 writeFact 等高层方法，别直接碰锁。
   */
  /** @internal */
  get queuesMap(): Map<string, unknown> {
    return this.queueMapView
  }

  /** @internal */
  acquireFileLock(name: string, timeoutMs?: number): Promise<() => Promise<void>> {
    return acquireFileLock(this.root, name, timeoutMs)
  }

  /** @internal */
  withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
    return this.queue.run(name, task)
  }

  /**
   * @internal
   * 归档扫目录（慢路径）。
   *
   * 暴露它是为了能验证「索引路径与扫目录路径结果一致」——
   * 索引只是缓存，一旦两条路径给出不同答案，说明索引已经和磁盘脱节，
   * 而这在正常使用中只会表现为「列表少了几条」，很难被发现。
   */
  scanArchives(limit: number, sourceId?: string): Promise<ArchiveMeta[]> {
    return this.archives.scan(limit, sourceId)
  }

  private get queueMapView(): Map<string, unknown> {
    // KeyedQueue 内部用 Map 保存尾指针；这里透出同一个 Map，测试可检查它是否清空。
    return (this.queue as unknown as { tails: Map<string, unknown> }).tails
  }
}

export function describeStoreError(error: unknown): string {
  return errorMessage(error)
}

export { newExecId }
