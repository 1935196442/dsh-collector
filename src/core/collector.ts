/**
 * 采集引擎：执行记录、来源隔离、归档优先、幂等落库、状态与自检。
 * 引擎不解释数据，也不调用任何 LLM。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ArchiveService } from './archive.ts'
import {
  CONTRACT_VERSION, PARSER_VERSION, PLUGIN_VERSION,
  type Category, type ExecutionRecord, type ExecutionStatus, type FactRecord,
  type SourceExecution, type SourceState, type TriggerKind,
} from './contract.ts'
import { normalizeFact } from './parse.ts'
import { validateFact } from './quality.ts'
import { runQuery, type QueryInput, type QueryResult } from './query.ts'
import {
  classifyError, gapHint, healthOf,
  type CredentialStatus, type SelfcheckCheck, type SelfcheckReport, type SourceStatus, type StatusAlert, type StatusReport,
} from './report.ts'
import { FileStore } from './store.ts'
import type { SourceAdapter, SourceConfig } from '../sources/types.ts'
// 只为「运行时没注入工厂」的兜底路径保留；正常装配由 index.ts 注入，core 与 sources 无静态耦合。
import { createAdapter } from '../sources/registry.ts'
import {
  CollectorError, ensureDir, errorMessage, newExecId, nowIso, removeTree,
} from './util.ts'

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
  /** 单个响应的最大字节数，防止异常来源把内存打满；缺省 20 MiB。 */
  maxBodyBytes: number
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
   * 按配置构造来源适配器。
   * 由装配层注入而不是在 core 里 import registry：core 只依赖 `sources/types` 的类型契约，
   * 不依赖任何具体来源实现。加新来源不需要改 core，也就能拿假适配器单独测 core。
   * 缺省时回落到内置 registry，仅为兼容既有测试装配。
   */
  createAdapter?(source: SourceConfig): SourceAdapter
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

  /** 适配器工厂：装配层注入优先，缺省回落到内置 registry。 */
  private adapterFor(source: SourceConfig): SourceAdapter {
    return this.runtime.createAdapter
      ? this.runtime.createAdapter(source)
      : createAdapter(source)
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
        signal: options.signal ?? new AbortController().signal,
        resolveSecret: this.runtime.resolveSecret,
      })
      record.counts.fetched = 1
      exec.counts.fetched += 1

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

      const ingest = await this.ingest(exec, source, capped, archived.meta.archiveId, options.signal)
      record.counts.written = ingest.written
      record.rejected = ingest.rejected
      record.suspicious = ingest.suspicious
      record.counts.failed = ingest.rejected
      exec.counts.written += ingest.written
      exec.counts.rejected += ingest.rejected
      exec.counts.suspicious += ingest.suspicious

      record.status = 'success'
      record.finishedAt = nowIso()
      await this.updateState(source, {
        ok: true,
        execId: exec.execId,
        at: record.finishedAt,
        latestObservedAt: ingest.latestObservedAt,
        latestPeriod: ingest.latestPeriod,
      })
      return record
    } catch (error) {
      const message = errorMessage(error)
      const cancelled = options.signal?.aborted === true || /取消/.test(message)
      record.status = cancelled ? 'cancelled' : 'failed'
      record.finishedAt = nowIso()
      record.error = { code: classifyError(message), message }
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

  // ---- 归档与执行记录（给界面用） -------------------------------------------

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
      })
    }

    const executions = await this.store.listExecutions(10)
    const archiveUsage = await this.store.archiveUsage()
    // 连续失败 3 次即告警：页面高亮、collector_status 与外部插件都能读到同一份判断。
    const alerts: StatusAlert[] = sources
      .filter(source => source.enabled && source.consecutiveFailures >= 3)
      .map(source => ({
        sourceId: source.sourceId,
        label: source.label,
        consecutiveFailures: source.consecutiveFailures,
        lastError: source.lastError,
      }))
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
      storage: {
        archiveFiles: archiveUsage.files,
        archiveBytes: archiveUsage.bytes,
        facts: await this.store.factCount(),
        revisions: await this.store.revisionCount(),
      },
    }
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
