/** 来源适配器契约。新增来源只实现此接口，不触碰存储与工具层。 */

import type { CandidateFact, Category } from '../core/contract.ts'
import type { QualityRule } from '../core/quality.ts'

export type SourceKind = 'demo' | 'http-json'

export interface SourceConfig {
  id: string
  label: string
  kind: SourceKind
  category: Category
  enabled: boolean
  expectedIntervalMinutes?: number
  credentialRef?: string
  /** http-json：允许 {from}/{to} 占位符的地址。 */
  endpoint?: string
  rules?: QualityRule[]
}

export interface FetchContext {
  from: Date
  to: Date
  timeoutMs: number
  retryLimit: number
  signal: AbortSignal
  resolveSecret: (ref: string) => Promise<string | undefined>
}

export interface RawFetch {
  request: { method: string; url: string; params?: Record<string, unknown> }
  httpStatus?: number
  contentType?: string
  body: Buffer
  fetchedAt: string
}

export interface SourceAdapter {
  readonly source: SourceConfig
  fetchRange(context: FetchContext): Promise<RawFetch>
  parse(body: Buffer, context: { fetchedAt: string }): CandidateFact[]
  probe?(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }>
}
