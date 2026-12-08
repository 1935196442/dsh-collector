/**
 * 采集引擎：执行记录、来源隔离、归档优先、幂等落库、状态与自检。
 * 引擎不解释数据，也不调用任何 LLM。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ArchiveService } from './archive.ts'
import {
  CONTRACT_VERSION, PARSER_VERSION, PLUGIN_VERSION,
  type ArchiveMeta, type Category, type ExecutionRecord, type ExecutionStatus, type FactRecord,
  type SourceExecution, type SourceState, type TriggerKind,
} from './contract.ts'
import { normalizeFact } from './parse.ts'
import { validateFact } from './quality.ts'
import { runQuery, type QueryInput, type QueryResult } from './query.ts'
import { reconcileFacts, type ReconcileReport } from './reconcile.ts'
import { coverageOf, type CoverageReport } from './coverage.ts'
import {
  classifyError, emptyShapeOf, gapHint, healthOf,
  type ConnectivityProbe, type CredentialStatus, type SelfcheckCheck, type SelfcheckReport,
  type SourceStatus, type StatusAlert, type StatusReport,
} from './report.ts'
import { FileStore } from './store.ts'
import {
  DATA_SIZE_WARN_BYTES_DEFAULT, EXEC_RETENTION_DAYS_DEFAULT,
} from './limits.ts'
import type { SourceAdapter, SourceConfig } from '../sources/types.ts'
import {
  CollectorError, ensureDir, errorMessage, newExecId, nowIso, removeTree,
} from './util.ts'

/** 连通性探测缓存时长：5 分钟。够短，坏掉能及时发现；够长，轮询不会把界面卡在超时上。 */
const PROBE_TTL_MS = 5 * 60_000
/** 存储统计缓存兜底时长：factVersion 没变就复用，超过 60 秒强制重扫一次。 */
const STORAGE_CACHE_TTL_MS = 60_000

/**
 * 缓存的全目录用量快照（overThreshold 取决于阈值，不进缓存）。
 *
 * 只缓存「整棵数据目录 walk + 逐文件 stat」这一段；facts / revisions / 归档计数
 * 每次新鲜取 —— 写入代数是按 FileStore 实例计数的，测试与既有代码里存在另一个
 * FileStore 实例直接写库的路径，缓存事实计数会读到陈旧数字。
 */
interface CachedOverview {
  totalBytes: number
  execFiles: number
  rejectFiles: number
}

/** 字节格式化成 GiB 文案，用于磁盘告警。 */
function formatGiB(bytes: number): string {
  return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`
}
/** 归档原文预览上限：64 KiB。够看清结构与前若干条记录，又不至于把面板撑爆。 */
const ARCHIVE_PREVIEW_BYTES = 64 * 1024

/**
 * 判断一条错误信息是否属于「请求没出门」。
 *
 * 只看文本而不看错误对象，是因为 probe 的返回是 `{ ok, message }` 这种脱敏后的形状，
 * 错误码在适配器边界就丢了。这几个关键词对应 fetch.ts 里 BLOCKED 的几种成因。
 *
 * 超时单独归为阻断、不归「来源故障」：境外站点在境内被防火墙丢包时的典型表现就是
 * SYN 发出去没有回音 —— fetch 看到的只是超时，和「对方服务器卡了」在文本上一模一样。
 * 但这两种情况用户动作完全不同：前者要配代理，后者等一会儿就好。
 * 判据是「连不通」而非「慢」，海外域名的超时基本只能是前者。
 * 宁可把偶发的慢判成阻断（界面上仍写清是超时，用户可自行判断），
 * 也不要把「被墙」判成「来源故障」，让用户对着一个永远好不了的红点重试。
 */
function isBlockingMessage(message: string | undefined): boolean {
  if (!message) return false
  return /超时|不可达|解析失败|连接被拒|无法建立|代理|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|fetch failed|EPROTO|ETIMEDOUT|证书|TIMEOUT/.test(message)
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

export interface CollectorSettings {
  enabled: boolean
  intervalMinutes: number
  defaultTimeoutMs: number
  maxConcurrency: number
  retryLimit: number
  maxBackfillDays: number
  archiveRetentionDays: number
  /** 执行记录保留天数；缺省 30 天。对应 rejects 跟随同一生命周期清理。 */
  execRetentionDays?: number
  /** 数据目录磁盘告警阈值（字节）；缺省 2 GiB，0 表示不告警。 */
  dataSizeWarnBytes?: number
  /** 单个响应的最大字节数，防止异常来源把内存打满；缺省 20 MiB。 */
  maxBodyBytes: number
  /** HTTP 代理地址；境外来源（Binance/OKX）在境内只有靠它才能采到。 */
  proxyUrl?: string
  /** 按类别覆盖归档保留天数；未列出的类别沿用 archiveRetentionDays。 */
  archiveRetentionByCategory?: Partial<Record<Category, number>>
  sources: SourceConfig[]
}

export interface EngineRuntime {
  /** 每次任务开始时调用一次，拿到一致的 volatile 配置快照。 */
  settings(): CollectorSettings
  dataDir: string
  logger: Logger
  resolveSecret(ref: string): Promise<string | undefined>
  describeSecret?(ref: string): Promise<CredentialStatus>
  /**
   * 按配置构造来源适配器。必填，必须由装配层（`src/index.ts` 或测试）显式注入。
   *
   * 之所以不允许在 core 内部回落内置 registry：
   *   - core 只依赖 `sources/types` 的类型契约，不静态引用任何具体来源实现，
   *     加新来源不需要改 core；
   *   - 测试可以拿假适配器单独测 core，不会被真实来源实现污染；
   *   - 类型层把工厂钉成必填，typecheck 就能保证装配层不会漏注入；
   *   - 打包时 core 不再把适配器实现静态拖进来，耦合边界在编译期可见。
   */
  createAdapter(source: SourceConfig): SourceAdapter

  /**
   * 切换单个来源的启用状态，返回写入后**重新归一化**的完整来源列表。
   *
   * 刻意做成可选：引擎在测试里被大量直接构造（`CollectorEngine.create(runtime)`），
   * 强制要求提供一个持久化通道会让 20 多个既有用例全部要改。缺省时
   * toggleSource 抛 COLLECTOR_READONLY，界面据此显示为只读 —— 比假装成功要好。
   */
  persistSourceEnabled?(sourceId: string, enabled: boolean): Promise<{ sources: SourceConfig[]; warning?: string }>
}

export interface CollectInput {
  sourceIds?: string[]
  from?: Date
  to?: Date
  trigger: TriggerKind
  signal?: AbortSignal
  maxItemsPerSource?: number
}

// 报告类型与纯函数已抽到 report.ts（契约性质，变动频率与采集流程不同）。
// 这里重新导出，保持 `from './collector.ts'` 的既有引用全部有效。
export type {
  CredentialStatus, SelfcheckCheck, SelfcheckReport, SourceStatus, StatusAlert, StatusReport,
} from './report.ts'

export class CollectorEngine {
  private disposed = false
  /** 正在跑的实采任务；同一时刻只允许一个，见 collect() 的说明。 */
  private inFlight: Promise<ExecutionRecord> | undefined
  /** 连通性探测缓存：状态页每 20 秒轮询，不能每次都打网络。 */
  private readonly probeCache = new Map<string, ConnectivityProbe>()
  /** 全目录用量缓存：以写入代数为失效键 + 60 秒时间兜底。 */
  private storageCache: { epoch: number; at: number; snapshot: CachedOverview } | undefined

  private constructor(
    private readonly runtime: EngineRuntime,
    private readonly store: FileStore,
    private readonly archive: ArchiveService,
  ) {}

  static async create(runtime: EngineRuntime): Promise<CollectorEngine> {
    const store = new FileStore({ root: runtime.dataDir })
    await store.init()
    return new CollectorEngine(runtime, store, new ArchiveService(store))
  }

  dispose(): void {
    this.disposed = true
  }

  /** 数据目录的只读入口：工具与 RPC 要往同一个目录写导出文件。 */
  get dataDir(): string {
    return this.runtime.dataDir
  }

  /** 当前是否有实采任务在跑（重放不算，它不写归档也不发请求）。 */
  get busy(): boolean {
    return this.inFlight !== undefined
  }

  /** 适配器工厂由装配层注入（必填，见 EngineRuntime.createAdapter 的注释）。 */
  private adapterFor(source: SourceConfig): SourceAdapter {
    return this.runtime.createAdapter(source)
  }

  // ---- 采集 ---------------------------------------------------------------

  /**
   * 触发一次实采。
   *
   * 同一时刻只允许一个实采任务：`index.ts` 的调度器有 `running` 标志，但那只护住了调度器自己，
   * collector_run 工具、RPC 的 run 接口、以及外部插件透过 collector 服务都能并发打进来。
   * 两个任务并发会互相踩：同一来源的 sourceState 后写覆盖先写，归档清理重复执行，
   * 幂等落库在同一 naturalKey 上抢锁后被误判成失败。
   *
   * 用已存 Promise 而不是布尔标志：锁的归属和任务的归属是同一个对象，不存在「标志被清掉却还在跑」
   * 的中间态；`finally` 里清锁，抛错、取消、正常结束都走同一条出口。
   */
  async collect(input: CollectInput): Promise<ExecutionRecord> {
    if (this.disposed) throw new CollectorError('COLLECTOR_DISPOSED', '采集引擎已卸载，请重新加载插件')
    if (this.inFlight) {
      throw new CollectorError('COLLECTOR_BUSY', '已有采集任务在运行，请等它结束后再试')
    }
    const task = this.runCollect(input)
    this.inFlight = task
    try {
      return await task
    } finally {
      this.inFlight = undefined
    }
  }

  private async runCollect(input: CollectInput): Promise<ExecutionRecord> {
    const settings = this.runtime.settings()
    if (!settings.enabled && input.trigger !== 'replay') {
      throw new CollectorError('COLLECTOR_PAUSED', '采集已暂停：请在“插件 → 采集插件 → 配置”中启用采集')
    }
    const to = input.to ?? new Date()
    const from = input.from ?? new Date(to.getTime() - 86_400_000)
    if (from.getTime() >= to.getTime()) throw new Error('时间范围无效：from 必须早于 to')
    const windowDays = (to.getTime() - from.getTime()) / 86_400_000
    if (windowDays > settings.maxBackfillDays) {
      throw new Error(`回补窗口 ${windowDays.toFixed(1)} 天超过上限 ${settings.maxBackfillDays} 天`)
    }

    const targets = this.resolveTargets(settings, input.sourceIds)
    const exec = this.newExecution(input, targets, from, to)

    const failed = await this.runAll(exec, targets, settings, { from, to, signal: input.signal, maxItemsPerSource: input.maxItemsPerSource })
    this.finalize(exec, failed)
    await this.store.saveExecution(exec)
    await this.pruneArchives(settings)
    // 必须排在归档清理之后：rejects 去留、revision 行能否裁，都依赖对应归档是否还在。
    await this.pruneExecutionsAndRevisions(settings)

    this.runtime.logger.info('[collector] %s 完成：%s，写入 %d，拒绝 %d', exec.execId, exec.status, exec.counts.written, exec.counts.rejected)
    return exec
  }

  private resolveTargets(settings: CollectorSettings, sourceIds?: string[]): SourceConfig[] {
    const known = new Map(settings.sources.map(source => [source.id, source]))
    for (const id of sourceIds ?? []) {
      if (!known.has(id)) throw new Error(`未知来源：${id}`)
    }
    const picked = (sourceIds && sourceIds.length > 0
      ? sourceIds.map(id => known.get(id) as SourceConfig)
      : settings.sources.filter(source => source.enabled))
      .filter(source => source.enabled)
    if (picked.length === 0) throw new Error('没有启用的采集来源')
    return picked
  }

  private newExecution(input: CollectInput, targets: SourceConfig[], from: Date, to: Date): ExecutionRecord {
    return {
      execId: newExecId(),
      trigger: input.trigger,
      status: 'running',
      request: { sourceIds: targets.map(source => source.id), from: from.toISOString(), to: to.toISOString() },
      startedAt: nowIso(),
      counts: { fetched: 0, parsed: 0, written: 0, failed: 0, rejected: 0, suspicious: 0, archived: 0 },
      sources: [],
      errors: [],
      software: { pluginVersion: PLUGIN_VERSION, contractVersion: CONTRACT_VERSION, parserVersion: PARSER_VERSION },
    }
  }

  private async runAll(
    exec: ExecutionRecord,
    targets: SourceConfig[],
    settings: CollectorSettings,
    options: { from: Date; to: Date; signal?: AbortSignal; maxItemsPerSource?: number },
  ): Promise<number> {
    let cursor = 0
    let failed = 0
    const limit = Math.max(1, Math.min(settings.maxConcurrency, targets.length))
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= targets.length) return
        const result = await this.runSource(exec, targets[index], settings, options)
        if (result.status !== 'success') failed += 1
      }
    }
    await Promise.all(Array.from({ length: limit }, () => worker()))
    return failed
  }

  private async runSource(
    exec: ExecutionRecord,
    source: SourceConfig,
    settings: CollectorSettings,
    options: { from: Date; to: Date; signal?: AbortSignal; maxItemsPerSource?: number },
  ): Promise<SourceExecution> {
    const startedAt = nowIso()
    // 适配器在 try 里构造而不是外面：构造失败（未知 kind、来源实现有 bug）同样算「该来源失败」。
    // 放在 try 外面会让异常冒到 runAll，整次采集一条来源记录都记不上，执行记录还停在 running。
    let adapter: SourceAdapter | undefined
    const record: SourceExecution = {
      sourceId: source.id,
      category: source.category,
      status: 'success',
      startedAt,
      archiveIds: [],
      counts: { fetched: 0, parsed: 0, written: 0, failed: 0 },
      rejected: 0,
      suspicious: 0,
    }
    exec.sources.push(record)

    try {
      adapter = this.adapterFor(source)
      if (options.signal?.aborted) throw new Error('任务已取消')
      const raw = await adapter.fetchRange({
        from: options.from,
        to: options.to,
        timeoutMs: settings.defaultTimeoutMs,
        retryLimit: settings.retryLimit,
        maxBodyBytes: source.maxBodyBytes ?? settings.maxBodyBytes,
        proxyUrl: settings.proxyUrl,
        signal: options.signal ?? new AbortController().signal,
        resolveSecret: this.runtime.resolveSecret,
      })
      record.counts.fetched = 1
      exec.counts.fetched += 1

      // 适配器明确报告数据不齐时记下来，但不判失败：
      // 采到的部分数据是真实且可用的，判失败会让用户丢掉已经拿到的内容。
      if (raw.complete === false) {
        record.incomplete = { reason: raw.incompleteReason ?? '数据可能不完整（原因未说明）' }
        this.runtime.logger.warn('[collector] 来源 %s 数据不完整：%s', source.id, record.incomplete.reason)
      }

      const archived = await this.archive.put({
        sourceId: source.id,
        category: source.category,
        fetchedAt: raw.fetchedAt,
        request: raw.request,
        httpStatus: raw.httpStatus,
        contentType: raw.contentType,
        body: raw.body,
      })
      record.archiveIds.push(archived.meta.archiveId)
      exec.counts.archived += 1

      const candidates = adapter.parse(raw.body, {
        fetchedAt: raw.fetchedAt,
        from: options.from,
        to: options.to,
      })
      const capped = options.maxItemsPerSource
        ? candidates.slice(0, options.maxItemsPerSource)
        : candidates
      record.counts.parsed = capped.length
      exec.counts.parsed += capped.length

      // 零结果不再一律记成功。判据与三种情况的区分见 report.ts 的 emptyShapeOf。
      const emptyShape = emptyShapeOf(capped.length, raw.body.byteLength)
      record.windowEmpty = capped.length === 0
      if (emptyShape) record.emptyShape = emptyShape

      const ingest = await this.ingest(exec, source, capped, archived.meta.archiveId, options.signal)
      record.counts.written = ingest.written
      record.rejected = ingest.rejected
      record.suspicious = ingest.suspicious
      record.counts.failed = ingest.rejected
      exec.counts.written += ingest.written
      exec.counts.rejected += ingest.rejected
      exec.counts.suspicious += ingest.suspicious
      // parsed 只记「真正进了校验流程并落库」的条数：被质量规则拦下的已计入 rejected，
      // 再从 parsed 里扣掉，否则「解析 12 条、写入 0 条、拒绝 12 条」这种全灭看起来像成功了一半。
      exec.counts.parsed -= ingest.rejected
      record.counts.parsed = Math.max(0, record.counts.parsed - ingest.rejected)

      // 响应里有记录却一条都认不出：这是结构漂移，不是「这段时间没数据」。
      // 必须当场判失败，否则状态页会一直显示健康，用户以为在采、其实库里没进东西。
      // 适配器自己抛的「响应缺少 records 数组」也是同一类事：结构变了，不是数据变了。
      // 一并收成 EMPTY_PARSE，界面与告警才能用一个分支处理。
      if (emptyShape) {
        const error = { code: 'EMPTY_PARSE', message: emptyShape.reason }
        record.status = 'failed'
        record.finishedAt = nowIso()
        record.error = error
        exec.errors.push({ code: error.code, message: error.message, sourceId: source.id })
        exec.counts.failed += 1
        await this.updateState(source, { ok: false, execId: exec.execId, at: record.finishedAt, error })
        this.runtime.logger.warn('[collector] 来源 %s 解析为空：%s', source.id, error.message)
        return record
      }

      record.status = 'success'
      record.finishedAt = nowIso()
      await this.updateState(source, {
        ok: true,
        execId: exec.execId,
        at: record.finishedAt,
        latestObservedAt: ingest.latestObservedAt,
        latestPeriod: ingest.latestPeriod,
        // 把本次缺口带到来源状态上：状态页每 20 秒轮询一次，用户不必翻执行记录就能看见。
        incompleteReason: record.incomplete?.reason,
      })
      return record
    } catch (error) {
      const message = errorMessage(error)
      const cancelled = options.signal?.aborted === true || /取消/.test(message)
      record.status = cancelled ? 'cancelled' : 'failed'
      record.finishedAt = nowIso()
      const code = classifyError(message)
      record.error = { code: code === 'PARSE_FAILED' ? 'EMPTY_PARSE' : code, message }
      exec.errors.push({ code: record.error.code, message, sourceId: source.id })
      exec.counts.failed += 1
      await this.updateState(source, { ok: false, execId: exec.execId, at: record.finishedAt, error: record.error })
      this.runtime.logger.warn('[collector] 来源 %s 失败：%s', source.id, message)
      return record
    }
  }

  private async ingest(
    exec: ExecutionRecord,
    source: SourceConfig,
    candidates: ReturnType<SourceAdapter['parse']>,
    archiveId: string,
    signal?: AbortSignal,
  ): Promise<{ written: number; rejected: number; suspicious: number; latestObservedAt?: string; latestPeriod?: string }> {
    let written = 0
    let rejected = 0
    let suspicious = 0
    let latestObservedAt: string | undefined
    let latestPeriod: string | undefined
    const rejects: Record<string, unknown>[] = []
    const collectedAt = nowIso()

    for (const candidate of candidates) {
      if (signal?.aborted) throw new Error('任务已取消')
      let fact
      try {
        fact = normalizeFact(candidate, {
          sourceId: source.id,
          category: source.category,
          collectedAt,
          archiveId,
        })
      } catch (error) {
        rejected += 1
        rejects.push({ code: 'STRUCTURE_INVALID', message: errorMessage(error), naturalKey: candidate.naturalKey, at: nowIso() })
        continue
      }

      const previous = await this.store.latestFact(source.category, candidate.naturalKey)
      const decision = validateFact(candidate, source.rules ?? [], previous?.fields as Record<string, unknown> | undefined)
      if (decision.decision === 'reject') {
        rejected += 1
        rejects.push({
          code: decision.reason?.code ?? 'REJECTED',
          message: decision.reason?.message ?? '被质量规则拒绝',
          rule: decision.reason?.rule,
          value: decision.reason?.value,
          naturalKey: candidate.naturalKey,
          archiveId,
          at: nowIso(),
        })
        continue
      }

      const stored: FactRecord = { ...fact, quality: decision.verdict, keyHash: '', factId: '', revision: 0 }
      const result = await this.store.writeFact(stored)
      if (result.inserted) written += 1
      if (decision.decision === 'suspicious') suspicious += 1
      if (stored.observedAt && (!latestObservedAt || stored.observedAt > latestObservedAt)) {
        latestObservedAt = stored.observedAt
        latestPeriod = stored.period
      }
    }

    await this.store.appendRejects(exec.execId, rejects)
    return { written, rejected, suspicious, latestObservedAt, latestPeriod }
  }

  private async updateState(
    source: SourceConfig,
    update: {
      ok: boolean
      execId: string
      at: string
      error?: { code: string; message: string }
      latestObservedAt?: string
      latestPeriod?: string
      /** 本次是否数据不齐；ok 且未传时清空上一次的缺口标记。 */
      incompleteReason?: string
    },
  ): Promise<void> {
    const current = await this.store.readSourceState(source.id)
    const next: SourceState = {
      sourceId: source.id,
      category: source.category,
      lastAttemptAt: update.at,
      lastSuccessAt: update.ok ? update.at : current?.lastSuccessAt,
      lastFailureAt: update.ok ? current?.lastFailureAt : update.at,
      consecutiveFailures: update.ok ? 0 : (current?.consecutiveFailures ?? 0) + 1,
      lastError: update.ok ? current?.lastError : { ...update.error!, at: update.at },
      latestObservedAt: update.latestObservedAt ?? current?.latestObservedAt,
      latestPeriod: update.latestPeriod ?? current?.latestPeriod,
      lastExecId: update.execId,
      // 数据不齐标记只反映「最近一次成功采集」的口径：
      // 这次不齐就记下来，这次齐了就清掉。失败时保持原值（上次的缺口仍然成立），
      // 否则一次网络故障会把「我知道数据不全」这条信息抹掉。
      incomplete: update.incompleteReason
        ? { reason: update.incompleteReason, at: update.at }
        : update.ok
          ? undefined
          : current?.incomplete,
      updatedAt: update.at,
    }
    await this.store.writeSourceState(next)
  }

  private finalize(exec: ExecutionRecord, failed: number): void {
    const cancelled = exec.sources.some(source => source.status === 'cancelled')
    const succeeded = exec.sources.filter(source => source.status === 'success').length
    let status: ExecutionStatus = 'success'
    if (cancelled) status = 'cancelled'
    else if (failed > 0 && succeeded > 0) status = 'partial'
    else if (failed > 0) status = 'failed'
    exec.status = status
    exec.finishedAt = nowIso()
  }

  private async pruneArchives(settings: CollectorSettings): Promise<void> {
    try {
      const byCategory = settings.archiveRetentionByCategory ?? {}
      const removed = Object.keys(byCategory).length > 0
        ? await this.store.pruneArchivesByCategory(byCategory, settings.archiveRetentionDays)
        : await this.archive.prune(settings.archiveRetentionDays)
      if (removed > 0) this.runtime.logger.info('[collector] 归档保留期清理：删除 %d 个归档', removed)
    } catch (error) {
      this.runtime.logger.warn('[collector] 归档清理失败：%s', errorMessage(error))
    }
  }

  /**
   * 归档清理之后再清理执行记录/拒绝记录与修订流水。
   *
   * 两类清理失败都只 warn 不中断：清理是运维兜底，不能因为文件被占用就让本轮采集报错。
   */
  private async pruneExecutionsAndRevisions(settings: CollectorSettings): Promise<void> {
    const onWarn = (message: string): void => {
      this.runtime.logger.warn('[collector] %s', message)
    }
    try {
      const retention = settings.execRetentionDays ?? EXEC_RETENTION_DAYS_DEFAULT
      const removed = await this.store.pruneExecutions(retention, new Date(), onWarn)
      if (removed.execs > 0 || removed.rejects > 0) {
        this.runtime.logger.info(
          '[collector] 执行记录保留期清理：删除 %d 条执行记录、%d 条拒绝记录',
          removed.execs, removed.rejects,
        )
      }
    } catch (error) {
      this.runtime.logger.warn('[collector] 执行记录清理失败：%s', errorMessage(error))
    }
    try {
      const pruned = await this.store.pruneRevisions(onWarn)
      if (pruned > 0) this.runtime.logger.info('[collector] 修订流水裁剪：移除 %d 条过期修订行', pruned)
    } catch (error) {
      this.runtime.logger.warn('[collector] 修订流水裁剪失败：%s', errorMessage(error))
    }
  }

  // ---- 归档与执行记录（给界面用） -------------------------------------------

  /** 当前配置下的全部来源（只读快照），供诊断与状态页使用。 */
  listSources(): SourceConfig[] {
    return this.runtime.settings().sources
  }

  hasSource(sourceId: string): boolean {
    return this.runtime.settings().sources.some(source => source.id === sourceId)
  }

  async archives(limit = 20): Promise<Awaited<ReturnType<ArchiveService['list']>>> {
    return await this.archive.list(limit)
  }

  async executions(limit = 20): Promise<ExecutionRecord[]> {
    return await this.store.listExecutions(limit)
  }

  /**
   * 清空全部数据。
   *
   * 注意这里**不需要**再做别的清理：事实级索引 `facts/index.ndjson` 就在数据目录里，
   * 随 `store.reset()` 一起被删掉；查询路径也没有进程内缓存。以前这里还得手动清
   * 一次 TTL 缓存，否则刚清空的数据会在页面上又冒出来，现在那种失效模式已不存在。
   */
  async reset(): Promise<void> {
    await this.store.reset()
  }

  // ---- 查询 ---------------------------------------------------------------

  /** 按类别/来源/标的/时间窗查已落库事实，返回最新 revision 与质量状态。 */
  async query(input: QueryInput): Promise<QueryResult> {
    return await runQuery(this.store, input)
  }

  /**
   * 跨源对账：用 query 的同一套筛选取事实，再交给 reconcileFacts 比数值。
   *
   * 为什么独立成方法而不是让调用方自己 query + reconcileFacts：服务面（其他插件）与
   * 采集台 RPC 现在都要这个能力，两处各拼一次的话，symbol / field / thresholdPct /
   * truncated 的取值口径迟早会漂移 —— 尤其 truncated，漏传一次就会把「被 limit 截断的
   * 部分数据」当成完整结论报出去。这里只做一次装配，真实比对逻辑仍然只在
   * core/reconcile.ts，不复制到第二处。
   */
  async reconcile(
    input: QueryInput,
    options: { field?: string; thresholdPct?: number } = {},
  ): Promise<ReconcileReport> {
    const result = await this.query(input)
    return reconcileFacts(result.facts, {
      symbol: input.symbol ?? '',
      ...(options.field === undefined ? {} : { field: options.field }),
      ...(options.thresholdPct === undefined ? {} : { thresholdPct: options.thresholdPct }),
      truncated: result.truncated,
    })
  }

  /**
   * 数据覆盖度：窗口内每个「标的 + 类别」应有多少期、实际采到多少期。
   *
   * 为什么不复用 query 的默认 limit：`QueryInput.limit` 默认 100、硬上限 1000，
   * 而一天的 1 分钟 K 线是 1440 期 —— 用默认值算覆盖度，缺口会被「查不到」伪装成「没采到」，
   * 覆盖率永远偏低且没人看得出原因。这里显式拉满 1000，并把 `truncated` 一起带出去：
   * 一旦命中上限，调用方必须知道这个比率是下界而不是事实。
   *
   * `expectedIntervalMinutes` 不传时按 `input.source` 在配置里的节奏取；来源未配节奏
   * （例如宏观月报表达不出来）就不给 expected，此时只有实际期数，不编造缺口。
   */
  async coverage(
    input: QueryInput,
    options: { expectedIntervalMinutes?: number } = {},
  ): Promise<CoverageReport & { truncated: boolean }> {
    const result = await this.query({ limit: 1000, ...input })
    const configured = options.expectedIntervalMinutes
      ?? (input.source
        ? this.runtime.settings().sources.find(source => source.id === input.source)?.expectedIntervalMinutes
        : undefined)
    const report = coverageOf(result.facts, {
      ...(configured === undefined ? {} : { expectedIntervalMinutes: configured }),
      ...(input.from ? { from: new Date(input.from) } : {}),
      ...(input.to ? { to: new Date(input.to) } : {}),
    })
    return { ...report, truncated: result.truncated }
  }

  // ---- 连通性 -------------------------------------------------------------

  /**
   * 探测来源是否可达。结果缓存 5 分钟，避免状态页轮询把界面卡在超时上。
   *
   * 为什么需要这一层：`health` 只能说「上次采集失败了」，说不出「为什么失败」。
   * 境外来源在境内直连时，失败原因是 DNS/连接被阻断，重试一万次也没用；
   * 而来源返回 500 时，等一会儿再试就好了。两者在旧界面里是同一种红色，用户无从判断。
   */
  async probe(sources: SourceConfig[], force = false): Promise<ConnectivityProbe[]> {
    const now = Date.now()
    const settings = this.runtime.settings()
    const tasks = sources.map(async (source) => {
      const cached = this.probeCache.get(source.id)
      if (!force && cached && now - Date.parse(cached.checkedAt) < PROBE_TTL_MS) return cached
      const checkedAt = nowIso()
      const started = Date.now()
      let result: ConnectivityProbe
      try {
        const adapter = this.adapterFor(source)
        if (!adapter.probe) {
          result = {
            sourceId: source.id, label: source.label, kind: source.kind,
            ok: true, message: '该来源不支持连通性探测（采集时才发请求）', checkedAt, forced: force,
          }
        } else {
          const probed = await adapter.probe({
            from: new Date(now - 3_600_000),
            to: new Date(now),
            timeoutMs: Math.min(settings.defaultTimeoutMs, 8000),
            retryLimit: 0,
            maxBodyBytes: source.maxBodyBytes ?? settings.maxBodyBytes,
            proxyUrl: settings.proxyUrl,
            signal: new AbortController().signal,
            resolveSecret: this.runtime.resolveSecret,
          })
          result = {
            sourceId: source.id, label: source.label, kind: source.kind,
            ok: probed.ok,
            status: probed.status,
            message: probed.message,
            blocking: probed.ok ? undefined : isBlockingMessage(probed.message),
            latencyMs: Date.now() - started,
            checkedAt,
            forced: force,
          }
        }
      } catch (error) {
        const message = errorMessage(error)
        result = {
          sourceId: source.id, label: source.label, kind: source.kind,
          ok: false,
          message,
          blocking: isBlockingMessage(message),
          latencyMs: Date.now() - started,
          checkedAt,
          forced: force,
        }
      }
      this.probeCache.set(source.id, result)
      return result
    })
    return await Promise.all(tasks)
  }

  /**
   * 切换来源开关。
   *
   * 返回**写入后重新归一化**的完整来源列表：调用方（面板）拿它直接刷新界面，
   * 不必再发一次 overview。这也顺带解决一个隐蔽问题 —— 用户可能在别处
   * 改过配置，这里返回的是真实生效的那份，而不是面板自己拼的乐观值。
   */
  async toggleSource(sourceId: string, enabled: boolean): Promise<{ ok: true; sources: SourceConfig[] }> {
    if (!this.runtime.persistSourceEnabled) {
      throw new CollectorError('COLLECTOR_READONLY', '当前环境不支持从采集台写配置，请到插件配置页修改')
    }
    // 未知来源必须在写之前拦（拿当前 settings 比对），不能靠写完之后归一化去丢——
    // 否则用户看到「保存成功」但来源没了。
    const known = new Set(this.runtime.settings().sources.map(source => source.id))
    if (!known.has(sourceId)) throw new Error(`未知来源：${sourceId}`)
    const { sources, warning } = await this.runtime.persistSourceEnabled(sourceId, enabled)
    if (warning) this.runtime.logger.warn(`[collector] 切换 ${sourceId} 后配置告警：${warning}`)
    return { ok: true, sources }
  }

  // ---- 归档原文 -----------------------------------------------------------

  /**
   * 读归档原文：证明「这条数据是从哪个 URL、哪个响应、哪几个字节来的」。
   *
   * 数据早就在盘上（`ArchiveMeta` 有 request / httpStatus / bytes / sha256），
   * 只是从来没对外暴露过，于是用户只能看到「写入 12 条」，看不到 12 条从哪来。
   */
  async archiveDetail(
    archiveId: string,
    maxBytes = ARCHIVE_PREVIEW_BYTES,
  ): Promise<{ meta: ArchiveMeta; preview: string; truncated: boolean; contentType?: string }> {
    const { meta, body } = await this.archive.read(archiveId)
    const limit = Math.max(256, Math.min(Math.floor(maxBytes) || ARCHIVE_PREVIEW_BYTES, ARCHIVE_PREVIEW_BYTES))
    const sliced = body.subarray(0, limit)
    return {
      meta,
      preview: sliced.toString('utf8'),
      truncated: body.byteLength > limit,
      contentType: meta.contentType,
    }
  }

  // ---- 状态 ---------------------------------------------------------------

  async status(): Promise<StatusReport> {
    const settings = this.runtime.settings()
    const sources: SourceStatus[] = []
    for (const source of settings.sources) {
      const state = await this.store.readSourceState(source.id)
      const ageMinutes = state?.latestObservedAt
        ? Math.max(0, Math.round((Date.now() - Date.parse(state.latestObservedAt)) / 60_000))
        : undefined
      const health = healthOf(state, settings.enabled, source.enabled)
      const credential = source.credentialRef
        ? {
            ref: source.credentialRef,
            ...(this.runtime.describeSecret
              ? await this.runtime.describeSecret(source.credentialRef)
              : { configured: false }),
          }
        : undefined

      // 只把「已有缓存」的探测结果带进状态：status() 是轮询接口，绝不能在这里发请求。
      // 没有缓存就不给 blocked，界面显示「未探测」，由用户点按钮或首次采集被动填充。
      const probe = this.probeCache.get(source.id)
      const blocked: SourceStatus['blocked'] = credential && !credential.configured
        ? 'auth'
        : probe && !probe.ok && probe.blocking
          ? 'network'
          : undefined

      sources.push({
        sourceId: source.id,
        label: source.label,
        category: source.category,
        kind: source.kind,
        enabled: source.enabled,
        health,
        lastSuccessAt: state?.lastSuccessAt,
        lastFailureAt: state?.lastFailureAt,
        consecutiveFailures: state?.consecutiveFailures ?? 0,
        lastError: state?.lastError,
        latestObservedAt: state?.latestObservedAt,
        latestAgeMinutes: ageMinutes,
        gapHint: gapHint(source, state, settings.enabled),
        credential,
        blocked,
        blockedDetail: blocked === 'auth'
          ? `凭据 ${credential?.ref ?? ''} 未配置`
          : blocked === 'network'
            ? probe?.message
            : undefined,
        probeAt: probe?.checkedAt,
        // 数据缺口独立透出：来源可以是「健康」且「不完整」，两件事分开表达。
        incomplete: state?.incomplete,
      })
    }

    const executions = await this.store.listExecutions(10)
    const threshold = settings.dataSizeWarnBytes ?? DATA_SIZE_WARN_BYTES_DEFAULT
    const storage = await this.storageSnapshot(threshold)
    // 连续失败 3 次即告警：页面高亮、collector_status 与外部插件都能读到同一份判断。
    const alerts: StatusAlert[] = sources
      .filter(source => source.enabled && source.consecutiveFailures >= 3)
      .map(source => ({
        sourceId: source.sourceId,
        label: source.label,
        consecutiveFailures: source.consecutiveFailures,
        lastError: source.lastError,
      }))
    if (storage.overThreshold) {
      alerts.push({
        sourceId: '__storage__',
        label: '数据目录',
        consecutiveFailures: 0,
        kind: 'storage',
        message: `数据目录已占用 ${formatGiB(storage.totalBytes)}（阈值 ${formatGiB(threshold)}），请清理归档或调整保留期`,
      })
    }
    return {
      generatedAt: nowIso(),
      contractVersion: CONTRACT_VERSION,
      enabled: settings.enabled,
      intervalMinutes: settings.intervalMinutes,
      dataDir: this.runtime.dataDir,
      sources,
      alerts,
      recentExecutions: executions.map(item => ({
        execId: item.execId,
        trigger: item.trigger,
        status: item.status,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
      })),
      storage,
    }
  }

  /**
   * 存储统计快照（全目录用量带缓存）。
   *
   * 状态页每 20 秒轮询一次；整棵数据目录逐文件 stat 最贵，以 `factVersion`
   * （写入代数）为失效键，代数没变就复用上次结果，另有 60 秒时间兜底。
   * facts / revisions / 归档计数保持每次新鲜取（与改造前一致），不进缓存。
   */
  private async storageSnapshot(threshold: number): Promise<StatusReport['storage']> {
    const now = Date.now()
    const epoch = this.store.factVersion
    const cached = this.storageCache
    let overview: CachedOverview
    if (cached && cached.epoch === epoch && now - cached.at < STORAGE_CACHE_TTL_MS) {
      overview = cached.snapshot
    } else {
      overview = await this.store.storageOverview()
      this.storageCache = { epoch, at: now, snapshot: overview }
    }
    const archiveUsage = await this.store.archiveUsage()
    return {
      archiveFiles: archiveUsage.files,
      archiveBytes: archiveUsage.bytes,
      facts: await this.store.factCount(),
      revisions: await this.store.revisionCount(),
      totalBytes: overview.totalBytes,
      execFiles: overview.execFiles,
      rejectFiles: overview.rejectFiles,
      overThreshold: this.overThreshold(overview.totalBytes, threshold),
    }
  }

  /** 阈值 0 表示不告警；其余情况 totalBytes 超过阈值即超阈值。 */
  private overThreshold(totalBytes: number, threshold: number): boolean {
    return threshold > 0 && totalBytes > threshold
  }

  // ---- 自检 ---------------------------------------------------------------

  async selfcheck(mode: 'quick' | 'deep' = 'quick'): Promise<SelfcheckReport> {
    const checks: SelfcheckCheck[] = []
    const settings = this.runtime.settings()

    const duplicateIds = settings.sources.map(source => source.id).filter((id, index, list) => list.indexOf(id) !== index)
    checks.push({
      id: 'config.sources',
      status: settings.sources.length > 0 && duplicateIds.length === 0 ? 'pass' : 'fail',
      detail: settings.sources.length === 0
        ? '没有配置任何来源'
        : duplicateIds.length > 0
          ? `来源 id 重复：${[...new Set(duplicateIds)].join(', ')}`
          : `来源 ${settings.sources.length} 个，id 唯一`,
    })

    const invalidSource = settings.sources.find(source => !source.id || !source.label)
    checks.push({
      id: 'config.required',
      status: invalidSource ? 'fail' : 'pass',
      detail: invalidSource ? `来源缺少 id/label：${JSON.stringify(invalidSource)}` : '关键配置字段齐全',
    })

    try {
      const probe = join(this.runtime.dataDir, '.selfcheck')
      await ensureDir(this.runtime.dataDir)
      const store = new FileStore({ root: this.runtime.dataDir })
      await store.init()
      await removeTree(probe)
      await mkdir(probe, { recursive: true })
      await writeFile(join(probe, 'ok.txt'), 'ok', 'utf8')
      await removeTree(probe)
      checks.push({ id: 'storage.writable', status: 'pass', detail: `数据目录可写：${this.runtime.dataDir}` })
    } catch (error) {
      checks.push({ id: 'storage.writable', status: 'fail', detail: `数据目录不可写：${errorMessage(error)}` })
    }

    checks.push({
      id: 'contract.version',
      status: CONTRACT_VERSION === 'collector.fact/v1' ? 'pass' : 'warn',
      detail: `契约 ${CONTRACT_VERSION}，解析器 ${PARSER_VERSION}`,
    })

    const usage = await this.store.archiveUsage()
    checks.push({
      id: 'archive.usage',
      status: usage.bytes > 1024 * 1024 * 1024 ? 'warn' : 'pass',
      detail: `归档 ${usage.files} 个文件，${(usage.bytes / 1024 / 1024).toFixed(2)} MiB`,
    })

    const executions = await this.store.listExecutions(5)
    const failedRecent = executions.filter(item => item.status === 'failed' || item.status === 'partial')
    checks.push({
      id: 'executions.recent',
      status: failedRecent.length === 0 ? 'pass' : 'warn',
      detail: executions.length === 0
        ? '还没有执行记录'
        : `最近 ${executions.length} 次执行中 ${failedRecent.length} 次失败或部分成功`,
    })

    if (mode === 'deep') {
      for (const source of settings.sources.filter(item => item.enabled)) {
        if (!settings.enabled) {
          checks.push({ id: `source.${source.id}`, status: 'warn', detail: '采集已暂停，跳过连通性检查' })
          continue
        }
        try {
          const adapter = this.adapterFor(source)
          if (!adapter.probe) {
            checks.push({ id: `source.${source.id}`, status: 'warn', detail: '该来源没有连通性检查' })
            continue
          }
          const result = await adapter.probe({
            from: new Date(Date.now() - 3_600_000),
            to: new Date(),
            timeoutMs: Math.min(settings.defaultTimeoutMs, 8000),
            retryLimit: 0,
            maxBodyBytes: source.maxBodyBytes ?? settings.maxBodyBytes,
        proxyUrl: settings.proxyUrl,
            signal: new AbortController().signal,
            resolveSecret: this.runtime.resolveSecret,
          })
          checks.push({
            id: `source.${source.id}`,
            status: result.ok ? 'pass' : 'fail',
            detail: result.ok ? `连通（HTTP ${result.status ?? 'n/a'}）` : `不可用：${result.message ?? '未知原因'}`,
          })
        } catch (error) {
          checks.push({ id: `source.${source.id}`, status: 'fail', detail: `探测失败：${errorMessage(error)}` })
        }
      }
    }

    return {
      ok: checks.every(check => check.status !== 'fail'),
      mode,
      checkedAt: nowIso(),
      checks,
    }
  }

  // ---- 重放 ---------------------------------------------------------------

  async replay(archiveId: string, signal?: AbortSignal): Promise<ExecutionRecord> {
    const stored = await this.archive.read(archiveId)
    const settings = this.runtime.settings()
    const source = settings.sources.find(item => item.id === stored.meta.sourceId)
    if (!source) throw new Error(`归档 ${archiveId} 的来源 ${stored.meta.sourceId} 已不在配置中`)
    const adapter = this.adapterFor(source)
    const candidates = adapter.parse(stored.body, { fetchedAt: stored.meta.fetchedAt })

    const exec: ExecutionRecord = {
      execId: newExecId(),
      trigger: 'replay',
      status: 'running',
      request: { sourceIds: [source.id] },
      startedAt: nowIso(),
      counts: { fetched: 0, parsed: candidates.length, written: 0, failed: 0, rejected: 0, suspicious: 0, archived: 0 },
      sources: [],
      errors: [],
      software: { pluginVersion: PLUGIN_VERSION, contractVersion: CONTRACT_VERSION, parserVersion: PARSER_VERSION },
    }
    const record: SourceExecution = {
      sourceId: source.id,
      category: source.category,
      status: 'success',
      startedAt: exec.startedAt,
      archiveIds: [archiveId],
      counts: { fetched: 0, parsed: candidates.length, written: 0, failed: 0 },
      rejected: 0,
      suspicious: 0,
    }
    exec.sources.push(record)
    try {
      const ingest = await this.ingest(exec, source, candidates, archiveId, signal)
      record.counts.written = ingest.written
      record.counts.failed = ingest.rejected
      record.rejected = ingest.rejected
      record.suspicious = ingest.suspicious
      exec.counts.written = ingest.written
      exec.counts.rejected = ingest.rejected
      exec.counts.suspicious = ingest.suspicious
      record.finishedAt = nowIso()
    } catch (error) {
      record.status = 'failed'
      record.finishedAt = nowIso()
      record.error = { code: classifyError(errorMessage(error)), message: errorMessage(error) }
      exec.errors.push({ code: record.error.code, message: record.error.message, sourceId: source.id })
    }
    exec.status = record.status === 'success' ? 'success' : 'failed'
    exec.finishedAt = nowIso()
    await this.store.saveExecution(exec)
    return exec
  }
}
