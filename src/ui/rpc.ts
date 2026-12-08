/**
 * 采集台 RPC：挂在 DSH 的 connection 通道 `/collector` 上，仅接受 owner Peer。
 * 返回值按 { ok, value | error } 信封约定，客户端只认这一种形状。
 */

import type { CollectorEngine } from '../core/collector.ts'
import { buildCsv, buildJson } from '../core/export.ts'
import type { QueryInput } from '../core/query.ts'
import { CollectorError, errorMessage } from '../core/util.ts'

export interface UiRpcDeps {
  engine: () => Promise<CollectorEngine>
  version: string
  logger: { warn(message: string): void }
}

type Peer = { principal?: { kind?: string }; kind?: string } | null | undefined
type Payload = Record<string, unknown>

interface RpcFailure {
  ok: false
  error: { code: string; message: string; details: Record<string, unknown> }
}

function failure(code: string, message: string): RpcFailure {
  return { ok: false, error: { code: `collector/${code}`, message, details: {} } }
}

/**
 * 只放行明确的 owner。
 *
 * 早先是 `peer === undefined || ...`，等于把「取不到连接身份」当成「是主人」：
 * 任何没带 peer 的调用方（未认证连接、上游中间件转发丢失 peer、脚本直连通道）
 * 都能读写采集台，包括触发采集和导出落盘。
 * 权限判断必须默认拒绝（fail-closed）：身份缺失就是无权，不是有权。
 */
function isOwner(peer: Peer): boolean {
  if (peer === undefined || peer === null) return false
  return peer.principal?.kind === 'owner' || peer.kind === 'owner'
}

function boundedDays(value: unknown): number {
  const days = Number(value)
  if (!Number.isFinite(days)) return 1
  return Math.max(1, Math.min(365, Math.round(days)))
}

const CATEGORY_SET = new Set(['market', 'news', 'macro', 'holdings', 'derivatives'])

/** 页面传来的筛选条件：类别走白名单，limit 上限 1000，时间交给查询层校验。 */
function queryInput(payload: Payload): QueryInput {
  const category = typeof payload.category === 'string' && CATEGORY_SET.has(payload.category)
    ? payload.category as QueryInput['category']
    : undefined
  const symbol = typeof payload.symbol === 'string' && payload.symbol.trim() !== '' ? payload.symbol.trim() : undefined
  const source = typeof payload.source === 'string' && payload.source.trim() !== '' ? payload.source.trim() : undefined
  const from = typeof payload.from === 'string' && payload.from !== '' ? payload.from : undefined
  const to = typeof payload.to === 'string' && payload.to !== '' ? payload.to : undefined
  const limitRaw = Number(payload.limit)
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(1000, Math.floor(limitRaw)) : undefined
  const order = payload.order === 'asc' ? 'asc' : 'desc'
  return { category, symbol, source, from, to, limit, order }
}

export type CollectorRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal?: AbortSignal,
  peer?: Peer,
) => Promise<unknown>

export function createCollectorRpc(deps: UiRpcDeps): CollectorRpcHandler {
  const routes: Record<string, (payload: Payload, signal?: AbortSignal) => Promise<unknown>> = {
    async overview(): Promise<unknown> {
      const engine = await deps.engine()
      const status = await engine.status()
      return {
        status,
        archives: await engine.archives(20),
        executions: await engine.executions(20),
        ui: { version: deps.version, dataDir: status.dataDir },
      }
    },

    async run(payload, signal): Promise<unknown> {
      const engine = await deps.engine()
      const source = typeof payload.source === 'string' && payload.source !== '' ? payload.source : undefined
      if (source && !engine.hasSource(source)) throw new Error(`未知来源：${source}`)
      const days = boundedDays(payload.days)
      const to = new Date()
      return await engine.collect({
        sourceIds: source ? [source] : undefined,
        from: new Date(to.getTime() - days * 86_400_000),
        to,
        trigger: 'manual',
        signal,
      })
    },

    async replay(payload, signal): Promise<unknown> {
      const archiveId = typeof payload.archiveId === 'string' ? payload.archiveId : ''
      if (!archiveId) throw new Error('缺少 archiveId')
      const engine = await deps.engine()
      return await engine.replay(archiveId, signal)
    },

    async selfcheck(payload): Promise<unknown> {
      const engine = await deps.engine()
      return await engine.selfcheck(payload.deep === true ? 'deep' : 'quick')
    },

    /**
     * 连通性诊断：真正打一次网络，判断「每个来源现在能不能到达」。
     *
     * 与 overview 分开的理由：overview 每 20 秒被轮询一次，而这里每个来源最坏要等 8 秒超时。
     * 塞进 overview 就等于把面板钉在超时上。用户点「诊断」才走这条，结果缓存 5 分钟。
     */
    async diagnose(payload): Promise<unknown> {
      const engine = await deps.engine()
      const sources = engine.listSources()
      const only = typeof payload.source === 'string' && payload.source !== '' ? payload.source : undefined
      const targets = only ? sources.filter(source => source.id === only) : sources
      if (targets.length === 0) throw new Error(`未知来源：${only ?? '(全部)'}`)
      return { probes: await engine.probe(targets, true), dataDir: engine.dataDir }
    },

    /** 归档原文：把「数据从哪来」摊开给用户看。 */
    async archiveDetail(payload): Promise<unknown> {
      const archiveId = typeof payload.archiveId === 'string' ? payload.archiveId.trim() : ''
      if (!archiveId) throw new Error('缺少 archiveId')
      const engine = await deps.engine()
      const maxBytes = Number(payload.maxBytes)
      return await engine.archiveDetail(
        archiveId,
        Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : undefined,
      )
    },

    /**
     * 切换来源开关。
     *
     * 刻意只接受 (source, enabled) 两个字段：不接受整份 sources 数组。
     * 接受整份数组看起来更灵活，实际是把「配置合并」这件危险的事交给了浏览器，
     * 两次并发请求就会互相覆盖。单个来源、单个布尔值，写入语义是幂等的。
     * 浏览器侧传 sourceId，旧调用方/验收用例可能传 source，两种键都认。
     */
    async toggleSource(payload): Promise<unknown> {
      const rawId = typeof payload.sourceId === 'string' ? payload.sourceId : payload.source
      const sourceId = typeof rawId === 'string' ? rawId.trim() : ''
      if (!sourceId) throw new Error('缺少 source')
      if (typeof payload.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
      const engine = await deps.engine()
      return await engine.toggleSource(sourceId, payload.enabled)
    },

    async query(payload): Promise<unknown> {
      const engine = await deps.engine()
      return await engine.query(queryInput(payload))
    },

    /**
     * 跨源对账：把「同标的、同类别、同统计期」的多来源数值放在一起比。
     *
     * 为什么单独一条路由而不是塞进 query 的返回值：`QueryResult` 有契约守卫
     * （`test/regression-contract.ts` 断言键集合与契约完全一致，多带一个键就报错），
     * 而 client 又不允许 `import` core 的运行时值（会把 Node 依赖打进浏览器 bundle），
     * 所以计算只能留在宿主侧、用独立路由回传。
     *
     * 复用 `queryInput` 的解析：筛选条件与 query 完全同源，窗口/limit/类别口径不会漂。
     * 查询与比对都交给 `engine.reconcile`：服务面（其他插件）走的是同一个方法，
     * 口径只维护一份；这里只剩参数解析与信封包装。
     */
    async reconcile(payload): Promise<unknown> {
      const engine = await deps.engine()
      const field = typeof payload.field === 'string' && payload.field.trim() !== ''
        ? payload.field.trim()
        : undefined
      const thresholdRaw = Number(payload.thresholdPct)
      const thresholdPct = Number.isFinite(thresholdRaw) ? Math.max(0, thresholdRaw) : undefined
      return engine.reconcile(queryInput(payload), {
        ...(field ? { field } : {}),
        ...(thresholdPct === undefined ? {} : { thresholdPct }),
      })
    },

    /**
     * 数据覆盖度：窗口内每个「标的 + 类别」应有多少期、实到多少期。
     *
     * 与 reconcile 同源：都用 `queryInput` 解析筛选条件，计算都留在宿主侧的
     * `engine.coverage`，client 只拿结果（core 的运行时值不能进浏览器 bundle）。
     */
    async coverage(payload): Promise<unknown> {
      const engine = await deps.engine()
      const intervalRaw = Number(payload.expectedIntervalMinutes)
      const expectedIntervalMinutes = Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : undefined
      return await engine.coverage(queryInput(payload), {
        ...(expectedIntervalMinutes === undefined ? {} : { expectedIntervalMinutes }),
      })
    },

    async export(payload): Promise<unknown> {
      const engine = await deps.engine()
      const result = await engine.query(queryInput(payload))
      return payload.format === 'json' ? buildJson(result) : buildCsv(result)
    },
  }

  return async (endpoint, payload, signal, peer) => {
    if (!isOwner(peer)) return failure('forbidden', '当前连接无权访问采集台')
    const route = Object.hasOwn(routes, endpoint) ? routes[endpoint] : undefined
    if (!route) return failure('unknown-endpoint', `未知接口：${endpoint}`)
    try {
      const value = await route(payload && typeof payload === 'object' ? payload as Payload : {}, signal)
      return { ok: true, value: value ?? null }
    } catch (error) {
      if (signal?.aborted) throw error
      deps.logger.warn(`[collector] 采集台接口 ${endpoint} 失败：${errorMessage(error)}`)
      // 并发冲突是页面上的正常情形（用户连点、定时任务撞上手动触发），给独立错误码让前端安静提示，
      // 而不是和其它失败一样弹红条、还写一条 warn 日志。
      if (error instanceof CollectorError && error.code === 'COLLECTOR_BUSY') {
        return failure('busy', error.message)
      }
      if (error instanceof CollectorError && error.code === 'COLLECTOR_READONLY') {
        return failure('readonly', error.message)
      }
      if (error instanceof CollectorError && error.code === 'COLLECTOR_CONFLICT') {
        return failure('conflict', error.message)
      }
      // 配置里的来源 kind 不被识别：这是配置错误，不是运行时故障，给独立码便于前端引导去改配置。
      if (error instanceof CollectorError && error.code === 'COLLECTOR_UNKNOWN_KIND') {
        return failure('unknown-kind', error.message)
      }
      return failure('failed', errorMessage(error))
    }
  }
}
