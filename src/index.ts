/**
 * 采集插件 Host 半侧入口。
 *
 * 只做接入与装配：声明 Config、创建引擎、注册工具、托管调度器与清理。
 * 采集业务在 core/ 与 sources/ 中，不依赖其它业务插件，也不调用 LLM。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  CollectorEngine, type CollectorSettings, type CredentialStatus, type Logger,
} from './core/collector.ts'
import { PLUGIN_VERSION } from './core/contract.ts'
import {
  DATA_SIZE_WARN_BYTES_DEFAULT, DATA_SIZE_WARN_BYTES_MAX, DATA_SIZE_WARN_BYTES_MIN,
  EXEC_RETENTION_DAYS_DEFAULT, MAX_BODY_BYTES_MAX, MAX_BODY_BYTES_MIN,
  RETENTION_DAYS_MAX, RETENTION_DAYS_MIN,
} from './core/limits.ts'
import type { QueryInput, QueryResult } from './core/query.ts'
import { CollectorError, errorMessage } from './core/util.ts'
import { registerCollectorTools } from './tools.ts'
import { createCollectorRpc } from './ui/rpc.ts'
import { normalizeSources as normalizeSourcesImpl } from './core/settings.ts'
import { DEFAULT_SOURCES } from './sources/templates.ts'
import { createAdapter } from './sources/registry.ts'
import type { SourceConfig } from './sources/types.ts'
import type { Category } from './core/contract.ts'

export const name = 'dsh-collector'
export const inject = ['tools']

type VolatileLike<T> = Volatile<T> | T

export interface CollectorConfig {
  enabled: VolatileLike<boolean>
  intervalMinutes: VolatileLike<number>
  defaultTimeoutMs: VolatileLike<number>
  maxConcurrency: VolatileLike<number>
  retryLimit: VolatileLike<number>
  maxBackfillDays: VolatileLike<number>
  archiveRetentionDays: VolatileLike<number>
  execRetentionDays: VolatileLike<number>
  dataSizeWarnBytes: VolatileLike<number>
  maxBodyBytes: VolatileLike<number>
  /** HTTP 代理；境外来源在境内必须靠它。 */
  proxyUrl?: VolatileLike<string>
  archiveRetentionByCategory?: VolatileLike<Partial<Record<Category, number>>>
  /** 凭据服务未命中时，是否允许回退读取 DSH_COLLECTOR_<ref> 环境变量；默认关闭。 */
  allowEnvFallback?: VolatileLike<boolean>
  dataDir?: string
  sources: VolatileLike<SourceConfig[]>
}

// 归档保留天数（全局 + 按类别）：上下限取自 core/limits.ts，与 settingsOf 里的二次保护
// 共用同一份常量；step(1) 只是表单步进粒度，不是边界，不要按边界去改。
const retention = () => z.number().step(1).min(RETENTION_DAYS_MIN).max(RETENTION_DAYS_MAX)

export const Config = z.object({
  enabled: z.boolean().default(false).volatile(),
  intervalMinutes: z.number().step(1).min(0).max(1440).default(0).volatile(),
  defaultTimeoutMs: z.number().step(500).min(1000).max(120000).default(10000).volatile(),
  maxConcurrency: z.number().step(1).min(1).max(8).default(2).volatile(),
  retryLimit: z.number().step(1).min(0).max(5).default(2).volatile(),
  maxBackfillDays: z.number().step(1).min(1).max(365).default(7).volatile(),
  archiveRetentionDays: retention().default(90).volatile(),
  // 执行记录保留天数：纯运维记录，删掉不影响事实；rejects 跟随对应 execs 一起清理。
  execRetentionDays: retention().default(EXEC_RETENTION_DAYS_DEFAULT).volatile(),
  // 数据目录磁盘告警阈值（字节）；默认 2 GiB，0 表示不告警。step 取 1 MiB 表单步进粒度。
  dataSizeWarnBytes: z.number().step(1024 * 1024).min(DATA_SIZE_WARN_BYTES_MIN).max(DATA_SIZE_WARN_BYTES_MAX).default(DATA_SIZE_WARN_BYTES_DEFAULT).volatile(),
  // 单响应上限，防止异常/被投毒的来源把进程内存打满。默认 20 MiB。
  maxBodyBytes: z.number().step(1024 * 1024).min(MAX_BODY_BYTES_MIN).max(MAX_BODY_BYTES_MAX).default(20 * 1024 * 1024).volatile(),
  // 境外来源（Binance / OKX）在境内直连普遍超时，必须给一个出口。
  // 留空表示直连；只在配置里出现，不读环境变量里的 HTTP_PROXY —— 宿主进程的代理
  // 往往是内部 RPC 通道，拿去访问公网只会 502，反而把「不通」伪装成「通」。
  proxyUrl: z.string().description('代理地址，如 http://127.0.0.1:7890（HTTP）或 socks5://127.0.0.1:7891（SOCKS5）；留空直连').default('').volatile(),
  // 环境变量回退默认关闭：开启后凭据服务未命中才读 DSH_COLLECTOR_<ref>，且只认带前缀的名字。
  allowEnvFallback: z.boolean().default(false).description('凭据服务未命中时，回退读取 DSH_COLLECTOR_<ref> 环境变量').volatile(),
  archiveRetentionByCategory: z.object({
    market: retention(),
    news: retention(),
    macro: retention(),
    holdings: retention(),
    derivatives: retention(),
  }).default({}).volatile(),
  dataDir: z.string().description('数据目录；省略时用 $DSH_HOME/collector'),
  sources: z.array(z.object({
    id: z.string().required(),
    label: z.string().required(),
    kind: z.string().required(),
    category: z.string().required(),
    enabled: z.boolean().default(false),
    expectedIntervalMinutes: z.number(),
    credentialRef: z.string(),
    endpoint: z.string(),
    // 真实来源的定位字段：只来自配置，工具参数不能传。
    symbol: z.string(),
    unit: z.string(),
    interval: z.string(),
    // 衍生品用 dataset 区分资金费率与持仓量；settings.ts 会按 kind 剔除不适用字段。
    dataset: z.string(),
    secid: z.string(),
    klt: z.number(),
    column: z.string(),
    reportName: z.string(),
    minIntervalMs: z.number(),
    maxBodyBytes: z.number(),
    rules: z.array(z.object({
      id: z.string().required(),
      kind: z.string().required(),
      field: z.string(),
      min: z.number(),
      max: z.number(),
      maxJumpPct: z.number(),
      // invariant 的右操作数与该比较方向（gte/lte/gt/lt）。
      other: z.string(),
      op: z.string(),
    })),
  })).default(DEFAULT_SOURCES).volatile(),
})

function read<T>(value: VolatileLike<T>, fallback: T): T {
  if (value && typeof (value as Volatile<T>).get === 'function') return (value as Volatile<T>).get() as T
  return (value as T) ?? fallback
}

function resolveDataDir(config: CollectorConfig): string {
  if (config.dataDir && config.dataDir.trim() !== '') return config.dataDir
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'collector')
}

function normalizeSources(value: SourceConfig[]): SourceConfig[] {
  return normalizeSourcesImpl(value).sources
}

/**
 * 来源配置归一化，并把告警打到日志。
 *
 * settingsOf 每次读配置都会跑一遍归一化，但告警按「内容」去重，
 * 同一句告警在整个插件生命周期里只输出一次 —— 否则定时器每 15 分钟 tick 一次就刷一遍。
 */
function makeSourceNormalizer(logger: Logger): (value: SourceConfig[]) => SourceConfig[] {
  const seen = new Set<string>()
  return (value: SourceConfig[]): SourceConfig[] => {
    const { sources, warnings } = normalizeSourcesImpl(value)
    for (const warning of warnings) {
      if (seen.has(warning)) continue
      seen.add(warning)
      logger.warn(`[collector] 来源配置：${warning}`)
    }
    return sources
  }
}

/**
 * 归档保留天数的二次保护：schema 之外仍可能有「绕过 schema 直接构造 settings」的路径
 * （旧配置、测试装配、其他插件直接调引擎），越界天数会让归档清理的 cutoff 算飞。
 * 钳到 RETENTION 边界；告警按内容去重，整个生命周期只打一次 —— settingsOf 每个 tick
 * 都会跑一遍，不能每 15 分钟刷同一行警告。默认值 90 不变，这里只兜越界值。
 */
function makeRetentionClamp(logger: Logger): (days: number, label?: string) => number {
  const seen = new Set<string>()
  return (days: number, label = 'archiveRetentionDays'): number => {
    const finite = Number.isFinite(days) ? days : RETENTION_DAYS_MIN
    if (finite >= RETENTION_DAYS_MIN && finite <= RETENTION_DAYS_MAX) return finite
    const clamped = Math.min(RETENTION_DAYS_MAX, Math.max(RETENTION_DAYS_MIN, finite))
    const warning = `[collector] ${label}=${days} 超出允许范围 [${RETENTION_DAYS_MIN}, ${RETENTION_DAYS_MAX}]，已钳制为 ${clamped}`
    if (!seen.has(warning)) {
      seen.add(warning)
      logger.warn(warning)
    }
    return clamped
  }
}

/** 按类别保留期同样要扛住“绕过 schema 直接构造 settings”的路径；未知类别直接丢弃。 */
const RETENTION_CATEGORIES: ReadonlySet<string> = new Set<Category>(['market', 'news', 'macro', 'holdings', 'derivatives'])

function clampRetentionByCategory(
  raw: Partial<Record<Category, number>>,
  clamp: (days: number, label?: string) => number,
): Partial<Record<Category, number>> {
  const out: Partial<Record<Category, number>> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, value] of Object.entries(raw)) {
    if (!RETENTION_CATEGORIES.has(key)) continue
    const days = Number(value)
    if (!Number.isFinite(days)) continue
    out[key as Category] = clamp(days, `archiveRetentionByCategory.${key}`)
  }
  return out
}

export function settingsOf(
  config: CollectorConfig,
  normalize = normalizeSources,
  clampRetention: (days: number, label?: string) => number = (days) => days,
): CollectorSettings {
  const byCategory = read<Partial<Record<Category, number>>>(config.archiveRetentionByCategory as VolatileLike<Partial<Record<Category, number>>>, {})
  return {
    enabled: read(config.enabled, false),
    intervalMinutes: read(config.intervalMinutes, 0),
    defaultTimeoutMs: read(config.defaultTimeoutMs, 10000),
    maxConcurrency: read(config.maxConcurrency, 2),
    retryLimit: read(config.retryLimit, 2),
    maxBackfillDays: read(config.maxBackfillDays, 7),
    archiveRetentionDays: clampRetention(read(config.archiveRetentionDays, 90)),
    execRetentionDays: read(config.execRetentionDays, EXEC_RETENTION_DAYS_DEFAULT),
    dataSizeWarnBytes: read(config.dataSizeWarnBytes, DATA_SIZE_WARN_BYTES_DEFAULT),
    maxBodyBytes: read(config.maxBodyBytes, 20 * 1024 * 1024),
    proxyUrl: (read<string>(config.proxyUrl as VolatileLike<string>, '') ?? '').trim() || undefined,
    archiveRetentionByCategory: clampRetentionByCategory(byCategory, clampRetention),
    sources: normalize(read(config.sources, [])),
  }
}

/** 按名字取服务，不经过 ctx 的属性代理，因此不要求 inject 声明。 */
function serviceOf<T>(ctx: Context, name: string): T | undefined {
  const get = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  try {
    return ((get.call(ctx, name) as T | undefined) ?? undefined)
  } catch {
    return undefined
  }
}

function loggerOf(ctx: Context): Logger {
  const emit = (level: 'debug' | 'info' | 'warn' | 'error') => (message: string, ...args: unknown[]) => {
    const text = args.length > 0
      ? `${message} ${args.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join(' ')}`
      : message
    const channel = serviceOf<Record<string, (msg: string) => void>>(ctx, 'logger')
    if (channel && typeof channel[level] === 'function') channel[level](text)
  }
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') }
}

interface CredentialsLike {
  resolve(ref: string): Promise<{ value?: string } | undefined>
  describe?(ref: string): Promise<CredentialStatus>
}

export function apply(ctx: Context, config: CollectorConfig): void {
  const logger = loggerOf(ctx)
  const normalizeSourcesWithLog = makeSourceNormalizer(logger)
  const clampRetention = makeRetentionClamp(logger)
  const dataDir = resolveDataDir(config)
  const controller = new AbortController()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false

  // 凭据服务不一定存在，也可能未被 inject；用 ctx.get 读取，避免触发 cordis 的 inject 校验。
  const credentialsOf = (): CredentialsLike | undefined => serviceOf<CredentialsLike>(ctx, 'credentials')

  /**
   * 环境变量回退前缀。早先是 `process.env[ref]` —— ref 来自配置，等于允许配置作者
   * 读取宿主进程的任意环境变量（包括别的插件的密钥）。改成前缀白名单后，
   * ref 必须写成 `DSH_COLLECTOR_XXX` 才能命中，且回退本身要在配置里显式开启。
   */
  const ENV_PREFIX = 'DSH_COLLECTOR_'

  const resolveSecret = async (ref: string): Promise<string | undefined> => {
    try {
      const credentials = credentialsOf()
      if (credentials) {
        const hit = await credentials.resolve(ref)
        if (hit?.value) return hit.value
      }
    } catch (error) {
      logger.warn(`[collector] 凭据 ${ref} 解析失败：${errorMessage(error)}`)
    }
    // 回退只在配置显式开启时生效，且只读带前缀的变量名。
    const allowFallback = read(config.allowEnvFallback as VolatileLike<boolean>, false)
    if (!allowFallback) return undefined
    return process.env[`${ENV_PREFIX}${ref}`]
  }

  const describeSecret = async (ref: string): Promise<CredentialStatus> => {
    let serviceStatus: CredentialStatus | undefined
    try {
      const credentials = credentialsOf()
      if (credentials) {
        if (credentials.describe) serviceStatus = await credentials.describe(ref)
        else {
          const hit = await credentials.resolve(ref)
          serviceStatus = { configured: Boolean(hit?.value) }
        }
      }
    } catch {
      // 凭据服务抛错：落到 env 回退判断，不阻断配置页。
    }

    // 服务明确给出已配置 → 原样保留 describe 返回的 source / writable 等字段。
    if (serviceStatus?.configured) return serviceStatus

    // 服务未给出值（describe 说 false / resolve 未命中 / 服务抛错）→ 继续走 env 回退，
    // 与 resolveSecret 口径一致；回退关闭时仍为 configured=false，不改动 source/writable。
    const allowFallback = read(config.allowEnvFallback as VolatileLike<boolean>, false)
    const envConfigured = allowFallback && Boolean(process.env[`${ENV_PREFIX}${ref}`])
    return { ...(serviceStatus ?? {}), configured: envConfigured }
  }

  // ---- 来源开关写通道（settings 服务的 volatile mutate） ----------------------

  interface SettingsMutateOp {
    op: 'set' | 'unset'
    path: string[]
    value?: unknown
  }

  interface SettingsServiceLike {
    describe?: () => Array<{ ns: string; revision?: number }>
    mutate?: (ns: string, ops: SettingsMutateOp[], expectedRevision?: number) => Promise<void>
  }

  /**
   * 本插件在 settings 里的命名空间：即 profile 里的 entry id。
   * cordis-plugin-loader 给 Fiber 补了 entry 字段，类型上不一定可见，这里防御性读取。
   */
  function pluginNs(): string | undefined {
    const fiber = (ctx as unknown as { fiber?: { entry?: { id?: string } } }).fiber
    const id = fiber?.entry?.id
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  const settingsService = serviceOf<SettingsServiceLike>(ctx, 'settings')
  // 判定时只看服务上是否存在 mutate 函数；调用时必须走属性访问（settingsService.mutate(...)），
  // 保留接收者 this —— SettingsForms.mutate 内部依赖 this.write(...)，摘出方法引用会丢 this 抛 TypeError。
  const persistSourceEnabled = typeof settingsService?.mutate === 'function' && pluginNs()
    ? async (sourceId: string, enabled: boolean): Promise<{ sources: SourceConfig[]; warning?: string }> => {
        const ns = pluginNs() as string
        // 必须在最新配置里找下标：volatile 字段随时可能被别人改，用面板发来的下标去写，
        // 等于把「过期位置」当成「当前位置」，会改错来源。
        const current = normalizeSourcesImpl(read(config.sources, [])).sources
        const index = current.findIndex(source => source.id === sourceId)
        if (index < 0) throw new Error(`未知来源：${sourceId}`)

        let expectedRevision: number | undefined
        try {
          const described = typeof settingsService!.describe === 'function' ? settingsService!.describe() : []
          expectedRevision = described.find(item => item.ns === ns)?.revision
        } catch {
          expectedRevision = undefined
        }

        try {
          await settingsService!.mutate!(ns, [
            { op: 'set', path: ['sources', String(index), 'enabled'], value: enabled },
          ], expectedRevision)
        } catch (error) {
          // 不是「失败」，是「有人先改了」。让用户重试一次即可，不要惊吓式红条。
          if ((error as { code?: string } | undefined)?.code === 'SETTINGS_CONFLICT') {
            throw new CollectorError('COLLECTOR_CONFLICT', '配置已被其他页面修改，请刷新后重试')
          }
          throw error
        }

        // mutate 之后 volatile 值可能尚未反映；照实返回重新归一化读到的那份，不造假。
        const normalized = normalizeSourcesImpl(read(config.sources, []))
        return {
          sources: normalized.sources,
          warning: normalized.warnings.length > 0 ? normalized.warnings.join('；') : undefined,
        }
      }
    : undefined

  const runtime = {
    settings: () => settingsOf(config, normalizeSourcesWithLog, clampRetention),
    dataDir,
    logger,
    resolveSecret,
    describeSecret,
    createAdapter,
    ...(persistSourceEnabled ? { persistSourceEnabled } : {}),
  }

  ctx.effect(() => () => {
    disposed = true
    controller.abort()
    if (timer) clearTimeout(timer)
  }, 'collector: lifetime')

  const engineReady = CollectorEngine.create(runtime)

  /** 提供给其他插件的服务面：只暴露读与受控触发，不暴露存储与适配器。 */
  function provideService(engine: CollectorEngine): void {
    const service = {
      version: PLUGIN_VERSION,
      dataDir,
      query: (input: QueryInput): Promise<QueryResult> => engine.query(input),
      /** 跨源对账：与 RPC 的 reconcile 路由共用引擎方法，避免两处口径漂移。 */
      reconcile: (input: QueryInput, options: { field?: string; thresholdPct?: number } = {}) => engine.reconcile(input, options),
      /** 覆盖度：窗口内应采期数与实采期数，含 truncated 标记（被 limit 截断时比率为下界）。 */
      coverage: (input: QueryInput, options: { expectedIntervalMinutes?: number } = {}) => engine.coverage(input, options),
      status: () => engine.status(),
      collect: (input: Parameters<CollectorEngine['collect']>[0]) => engine.collect(input),
      selfcheck: (mode: 'quick' | 'deep' = 'quick') => engine.selfcheck(mode),
      archives: (limit = 20) => engine.archives(limit),
      executions: (limit = 20) => engine.executions(limit),
      /** 读归档原文：外部插件要复核「这条事实来自哪个响应」时用。 */
      archiveDetail: (archiveId: string, maxBytes?: number) => engine.archiveDetail(archiveId, maxBytes),
      /** 连通性探测：结果同样走 5 分钟缓存，force 可强制刷新。 */
      probe: (force = false) => engine.probe(engine.listSources(), force),
    }
    try {
      // cordis 4：provide 归当前 fiber 所有，插件卸载时自动撤销。
      ctx.provide('collector', service)
      logger.info('[collector] 已提供 collector 服务：其他插件可用 ctx.get("collector") 读取')
    } catch (error) {
      logger.warn(`[collector] collector 服务注册失败：${errorMessage(error)}`)
    }
  }

  engineReady.then((engine) => {
    if (disposed) {
      engine.dispose()
      return
    }
    provideService(engine)
    const registry = (ctx as unknown as { tools?: { register(definition: unknown): unknown } }).tools
    if (!registry) {
      logger.error('[collector] 未找到 tools 服务，插件未完成装配')
      return
    }
    registerCollectorTools(registry, engine)
    startScheduler(engine)
    logger.info(`[collector] 已就绪，数据目录 ${dataDir}`)
  }).catch((error: unknown) => {
    logger.error(`[collector] 初始化失败：${errorMessage(error)}`)
  })

  registerUiRpc(ctx, engineReady)

  function registerUiRpc(target: Context, ready: Promise<CollectorEngine>): void {
    // register() 内部会用 owner.webServer 挂前缀路由，所以两个服务都要 inject，缺一个会退化成 404/405。
    target.inject(['connection', 'webServer'], (connectionCtx) => {
      const connection = serviceOf<{
        register?: (ctx: unknown, channel: string, handler: unknown) => unknown
        rpc?: { handle?: (channel: string, handler: unknown) => unknown }
      }>(connectionCtx, 'connection')
      if (!connection) {
        logger.warn('[collector] 未找到 connection 服务，采集台不可用')
        return
      }
      if (!serviceOf(connectionCtx, 'webServer')) {
        logger.warn('[collector] 未找到 webServer 服务，/collector 路由无法挂载')
        return
      }
      const handler = createCollectorRpc({ engine: () => ready, version: PLUGIN_VERSION, logger })
      connectionCtx.effect(() => {
        if (typeof connection.register === 'function') {
          const disposer = connection.register(connectionCtx, '/collector', handler)
          return typeof disposer === 'function' ? disposer as () => void : () => {}
        }
        if (typeof connection.rpc?.handle === 'function') {
          const disposer = connection.rpc.handle('/collector', handler)
          return typeof disposer === 'function' ? disposer as () => void : () => {}
        }
        logger.warn('[collector] connection 未提供 RPC 注册接口，采集台不可用')
        return () => {}
      }, 'collector: ui rpc')
    })
  }

  function startScheduler(engine: CollectorEngine): void {
    const scheduleNext = (): void => {
      if (disposed) return
      const settings = settingsOf(config, normalizeSourcesWithLog, clampRetention)
      const minutes = settings.enabled && settings.intervalMinutes > 0 ? settings.intervalMinutes : 0
      const delayMs = (minutes > 0 ? minutes : 15) * 60_000
      timer = setTimeout(tick, delayMs)
      timer.unref?.()
    }
    const tick = async (): Promise<void> => {
      if (disposed) return
      const settings = settingsOf(config, normalizeSourcesWithLog, clampRetention)
      if (!settings.enabled || settings.intervalMinutes <= 0) {
        scheduleNext()
        return
      }
      if (running) {
        scheduleNext()
        return
      }
      running = true
      try {
        await engine.collect({ trigger: 'schedule', signal: controller.signal })
      } catch (error) {
        // 引擎层的互斥是权威锁：手动采集正在跑时定时任务被拒是正常安排，静默跳过即可，不算失败。
        if (error instanceof CollectorError && error.code === 'COLLECTOR_BUSY') {
          logger.debug('[collector] 定时采集跳过：已有任务在运行')
        } else {
          logger.warn(`[collector] 定时采集失败：${errorMessage(error)}`)
        }
      } finally {
        running = false
        scheduleNext()
      }
    }
    ctx.effect(() => {
      scheduleNext()
      return () => {
        if (timer) clearTimeout(timer)
      }
    }, 'collector: scheduler')
  }
}

export { CollectorEngine } from './core/collector.ts'
export { CONTRACT_VERSION, PARSER_VERSION, PLUGIN_VERSION } from './core/contract.ts'
export { DEFAULT_SOURCES } from './sources/templates.ts'
export { runQuery } from './core/query.ts'
export { buildCsv, buildJson } from './core/export.ts'
