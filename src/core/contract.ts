/** 数据契约：版本号、类别、事实记录与执行记录。下游只读这些字段。 */

export const CONTRACT_VERSION = 'collector.fact/v1' as const
export const PLUGIN_VERSION = '2.0.0'
export const PARSER_VERSION = '2.0.0'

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
  /**
   * 本次「响应里确实有记录、但一条都没能解析出来」。
   *
   * 单独立字段而不是塞进 error：error 表示请求链断了，emptyShape 表示对方换了结构。
   * 后者是最危险的一类故障 —— 早先它被判成 success，界面上显示健康，实际一条数据没进。
   * 保留在成功记录里也方便对比「上一次有数据是什么时候」。
   */
  emptyShape?: { reason: string; bodyBytes: number }
  /** 本次解析正常、但落在请求窗口内的记录为 0（如整点前几十秒采小时线）。正常情况，不算失败。 */
  windowEmpty?: boolean
  /**
   * 本次抓取数据不齐（分页触顶、接口截断等）。
   *
   * 与 emptyShape 的区别：emptyShape 是「有响应但解析不出东西」（结构漂移）；
   * incomplete 是「解析出来了，但窗口内应该有更多」（数据缺口）。
   * 二者都为真时，说明既有缺口又有漂移，界面优先显示 emptyShape。
   */
  incomplete?: { reason: string }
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
  /**
   * 最近一次采集「数据不齐」的标记：那次确实采到了数据，但窗口内应该有更多。
   *
   * 与 lastError 正交：lastError 表示这次没采成，incomplete 表示采成了但不全。
   * 来源可以同时是「健康」且「不完整」——例如分页触顶，采到的部分完全真实可用。
   * 下次采集且数据完整时清空，避免旧缺口一直挂在界面上。
   */
  incomplete?: { reason: string; at: string }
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
