/**
 * 采集台 RPC：挂在 DSH 的 connection 通道 `/collector` 上，仅接受 owner Peer。
 * 返回值按 { ok, value | error } 信封约定，客户端只认这一种形状。
 */

import type { CollectorEngine } from '../core/collector.ts'
import { errorMessage } from '../core/util.ts'

export interface UiRpcDeps {
  engine: () => Promise<CollectorEngine>
  version: string
  logger: { warn(message: string): void }
}

type Peer = { principal?: { kind?: string }; kind?: string } | undefined
type Payload = Record<string, unknown>

interface RpcFailure {
  ok: false
  error: { code: string; message: string; details: Record<string, unknown> }
}

function failure(code: string, message: string): RpcFailure {
  return { ok: false, error: { code: `collector/${code}`, message, details: {} } }
}

function isOwner(peer: Peer): boolean {
  return peer === undefined || peer?.principal?.kind === 'owner' || peer?.kind === 'owner'
}

function boundedDays(value: unknown): number {
  const days = Number(value)
  if (!Number.isFinite(days)) return 1
  return Math.max(1, Math.min(365, Math.round(days)))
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
      return failure('failed', errorMessage(error))
    }
  }
}
