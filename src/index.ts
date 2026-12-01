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
  maxBodyBytes: VolatileLike<number>
  archiveRetentionByCategory?: VolatileLike<Partial<Record<Category, number>>>
  dataDir?: string
  sources: VolatileLike<SourceConfig[]>
}

const retention = (min: number) => z.number().step(1).min(min).max(3650)

export const Config = z.object({
  enabled: z.boolean().default(false).volatile(),
  intervalMinutes: z.number().step(1).min(0).max(1440).default(0).volatile(),
  defaultTimeoutMs: z.number().step(500).min(1000).max(120000).default(10000).volatile(),
  maxConcurrency: z.number().step(1).min(1).max(8).default(2).volatile(),
  retryLimit: z.number().step(1).min(0).max(5).default(2).volatile(),
  maxBackfillDays: z.number().step(1).min(1).max(365).default(7).volatile(),
  archiveRetentionDays: retention(1).default(90).volatile(),
  // 单响应上限，防止异常/被投毒的来源把进程内存打满。默认 20 MiB。
  maxBodyBytes: z.number().step(1024 * 1024).min(1024 * 1024).max(512 * 1024 * 1024).default(20 * 1024 * 1024).volatile(),
  archiveRetentionByCategory: z.object({
    market: retention(1),
    news: retention(1),
    macro: retention(1),
    holdings: retention(1),
    derivatives: retention(1),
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

function settingsOf(config: CollectorConfig, normalize = normalizeSources): CollectorSettings {
  const byCategory = read<Partial<Record<Category, number>>>(config.archiveRetentionByCategory as VolatileLike<Partial<Record<Category, number>>>, {})
  return {
    enabled: read(config.enabled, false),
    intervalMinutes: read(config.intervalMinutes, 0),
    defaultTimeoutMs: read(config.defaultTimeoutMs, 10000),
    maxConcurrency: read(config.maxConcurrency, 2),
    retryLimit: read(config.retryLimit, 2),
    maxBackfillDays: read(config.maxBackfillDays, 7),
    archiveRetentionDays: read(config.archiveRetentionDays, 90),
    maxBodyBytes: read(config.maxBodyBytes, 20 * 1024 * 1024),
    archiveRetentionByCategory: byCategory && typeof byCategory === 'object' ? byCategory : {},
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
  const dataDir = resolveDataDir(config)
  const controller = new AbortController()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false

  // 凭据服务不一定存在，也可能未被 inject；用 ctx.get 读取，避免触发 cordis 的 inject 校验。
  const credentialsOf = (): CredentialsLike | undefined => serviceOf<CredentialsLike>(ctx, 'credentials')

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
    return process.env[ref]
  }

  const describeSecret = async (ref: string): Promise<CredentialStatus> => {
    try {
      const credentials = credentialsOf()
      if (credentials?.describe) return await credentials.describe(ref)
      if (credentials) {
        const hit = await credentials.resolve(ref)
        return { configured: Boolean(hit?.value) }
      }
    } catch {
      // 凭据服务不可用时只报告“未确认”，不阻断采集配置页。
    }
    return { configured: Boolean(process.env[ref]) }
  }

  const runtime = {
    settings: () => settingsOf(config, normalizeSourcesWithLog),
    dataDir,
    logger,
    resolveSecret,
    describeSecret,
    createAdapter,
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
      status: () => engine.status(),
      collect: (input: Parameters<CollectorEngine['collect']>[0]) => engine.collect(input),
      selfcheck: (mode: 'quick' | 'deep' = 'quick') => engine.selfcheck(mode),
      archives: (limit = 20) => engine.archives(limit),
      executions: (limit = 20) => engine.executions(limit),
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
      const settings = settingsOf(config, normalizeSourcesWithLog)
      const minutes = settings.enabled && settings.intervalMinutes > 0 ? settings.intervalMinutes : 0
      const delayMs = (minutes > 0 ? minutes : 15) * 60_000
      timer = setTimeout(tick, delayMs)
      timer.unref?.()
    }
    const tick = async (): Promise<void> => {
      if (disposed) return
      const settings = settingsOf(config, normalizeSourcesWithLog)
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
