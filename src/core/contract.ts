/** 数据契约：版本号、类别、事实记录与执行记录。下游只读这些字段。 */

export const CONTRACT_VERSION = 'collector.fact/v1' as const
export const PLUGIN_VERSION = '1.0.0'
export const PARSER_VERSION = '1.0.0'

export const CATEGORIES = ['market', 'news', 'macro', 'holdings', 'derivatives'] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABELS: Record<Category, string> = {
  market: '行情',
  news: '新闻',
  macro: '宏观指标',
  holdings: '持仓',
  derivatives: '衍生品指标',
}

export type QualityStatus = 'ok' | 'suspicious'

export interface QualityVerdict {
  status: QualityStatus
  /** 命中的规则 id；empty 表示走默认结构检查。 */
  rules: string[]
}

/** 一条标准事实。业务字段放 fields，通用追溯信息是显式列。 */
export interface FactRecord {
  contractVersion: typeof CONTRACT_VERSION
  parserVersion: string
  category: Category
  sourceId: string
  /** 自然键的稳定序列化，供审计复现。 */
  naturalKey: string
  keyHash: string
  factId: string
  revision: number
  symbol?: string
  unit?: string
  /** 事实发生/观测时间，UTC。 */
  observedAt?: string
  /** 来源原文时间，保留原始语义。 */
  sourceTime?: string
  publishedAt?: string
  /** 统计期、报告期、交易日或 K 线区间，来源原生口径。 */
  period?: string
  collectedAt: string
  ingestedAt: string
  rawArchiveId: string
  quality: QualityVerdict
  fields: Record<string, unknown>
}

/** 适配器解析出的候选事实，尚未带 revision/factId。 */
export interface CandidateFact {
  naturalKey: string
  symbol?: string
  unit?: string
  observedAt?: string
  sourceTime?: string
  publishedAt?: string
  period?: string
  fields: Record<string, unknown>
}

export interface SourceCounters {
  fetched: number
  parsed: number
  written: number
  failed: number
}

export type ExecutionStatus = 'running' | 'success' | 'partial' | 'failed' | 'cancelled'
export type TriggerKind = 'manual' | 'schedule' | 'replay' | 'selfcheck'

export interface SourceExecution {
  sourceId: string
  category: Category
  status: 'success' | 'failed' | 'skipped' | 'cancelled'
  startedAt: string
  finishedAt?: string
  archiveIds: string[]
  counts: SourceCounters
  rejected: number
  suspicious: number
  error?: { code: string; message: string }
}

export interface ExecutionRecord {
  execId: string
  trigger: TriggerKind
  status: ExecutionStatus
  request: { sourceIds: string[]; from?: string; to?: string }
  startedAt: string
  finishedAt?: string
  counts: SourceCounters & { rejected: number; suspicious: number; archived: number }
  sources: SourceExecution[]
  errors: { code: string; message: string; sourceId?: string }[]
  software: { pluginVersion: string; contractVersion: string; parserVersion: string }
}

export interface SourceState {
  sourceId: string
  category: Category
  lastAttemptAt?: string
  lastSuccessAt?: string
  lastFailureAt?: string
  consecutiveFailures: number
  lastError?: { code: string; message: string; at: string }
  latestObservedAt?: string
  latestPeriod?: string
  lastExecId?: string
  updatedAt: string
}

export interface ArchiveMeta {
  archiveId: string
  sourceId: string
  category: Category
  fetchedAt: string
  request: { method: string; url: string; params?: Record<string, unknown> }
  httpStatus?: number
  contentType?: string
  bytes: number
  sha256: string
  parserVersion: string
  contractVersion: typeof CONTRACT_VERSION
}
