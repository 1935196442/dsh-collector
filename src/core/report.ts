/**
 * 引擎对外报告的类型定义，以及只依赖数据的纯函数。
 *
 * 从 collector.ts 抽出来的原因：这些类型是 RPC 与工具层的**契约**，
 * 客户端、测试、外部插件都按它取字段，但它们的变更频率与采集流程完全不同。
 * 混在一个 700 行的文件里，改一个字段名要在采集逻辑中间翻半天。
 *
 * 这里只放「数据形状」和「纯函数」，不放任何 IO —— 便于单独阅读和复用。
 */

import type { Category, SourceState } from './contract.ts'
import type { SourceConfig } from '../sources/types.ts'

export interface CredentialStatus {
  configured: boolean
  source?: string
  writable?: boolean
}

export interface SourceStatus {
  sourceId: string
  label: string
  category: Category
  kind: string
  enabled: boolean
  health: 'ok' | 'degraded' | 'failing' | 'unknown' | 'paused'
  lastSuccessAt?: string
  lastFailureAt?: string
  consecutiveFailures: number
  lastError?: { code: string; message: string; at: string }
  latestObservedAt?: string
  latestAgeMinutes?: number
  gapHint?: string
  credential?: { ref: string } & CredentialStatus
}

export interface StatusAlert {
  sourceId: string
  label: string
  consecutiveFailures: number
  lastError?: { code: string; message: string; at: string }
}

export interface StatusReport {
  generatedAt: string
  contractVersion: string
  enabled: boolean
  intervalMinutes: number
  dataDir: string
  sources: SourceStatus[]
  /** 连续失败达阈值的来源，供页面高亮与外部插件告警。 */
  alerts: StatusAlert[]
  recentExecutions: { execId: string; trigger: string; status: string; startedAt: string; finishedAt?: string }[]
  storage: { archiveFiles: number; archiveBytes: number; facts: number; revisions: number }
}

export interface SelfcheckCheck {
  id: string
  status: 'pass' | 'warn' | 'fail'
  detail: string
}

export interface SelfcheckReport {
  ok: boolean
  mode: 'quick' | 'deep'
  checkedAt: string
  checks: SelfcheckCheck[]
}

/** 健康度判定：暂停 > 无记录 > 按连续失败次数分级。 */
export function healthOf(
  state: SourceState | undefined,
  collectionEnabled: boolean,
  sourceEnabled: boolean,
): SourceStatus['health'] {
  if (!collectionEnabled || !sourceEnabled) return 'paused'
  if (!state) return 'unknown'
  if (state.consecutiveFailures === 0) return 'ok'
  if (state.consecutiveFailures < 3) return 'degraded'
  return 'failing'
}

/** 数据缺口提示：实际间隔超过预期节奏 3 倍时提醒，避免把「来源延迟」误读成「采集失败」。 */
export function gapHint(source: SourceConfig, state: SourceState | undefined, enabled: boolean): string | undefined {
  if (!enabled || !source.enabled) return undefined
  if (!state?.latestObservedAt) return '尚无已观测数据'
  const expected = source.expectedIntervalMinutes
  if (!expected || expected <= 0) return undefined
  const ageMinutes = (Date.now() - Date.parse(state.latestObservedAt)) / 60_000
  if (ageMinutes > expected * 3) {
    return `最新数据距今 ${Math.round(ageMinutes)} 分钟，超过预期节奏 ${expected} 分钟的 3 倍，可能存在缺口或来源延迟`
  }
  return undefined
}

/** 失败原因归类：把自然语言错误收敛成稳定的错误码，供状态页与告警使用。 */
export function classifyError(message: string): string {
  if (/超时|TIMEOUT|timeout/i.test(message)) return 'TIMEOUT'
  if (/取消/.test(message)) return 'CANCELLED'
  if (/归档/.test(message)) return 'ARCHIVE_FAILED'
  if (/凭据/.test(message)) return 'CREDENTIAL_MISSING'
  if (/返回 \d{3}/.test(message)) return 'HTTP_STATUS'
  if (/网络/.test(message)) return 'NETWORK'
  if (/JSON|解析|自然键|必需字段|不是数值/.test(message)) return 'PARSE_FAILED'
  return 'UNKNOWN'
}
