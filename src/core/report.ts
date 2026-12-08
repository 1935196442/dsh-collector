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
  /**
   * 能力性阻断：与「这次采集成不成」正交。
   *
   * `network` = 请求根本没出门（DNS/连接/代理），用户唯一有效的动作是改网络配置；
   * `auth`    = 凭据缺失或失效，动作是补凭据；
   * `config`  = 配置本身需要用户修正。
   * 这三类都不该靠「等一会儿重试」解决，所以必须和 `failing` 分开显示。
   */
  blocked?: 'network' | 'auth' | 'config'
  /** 阻断的具体原因（脱敏后的错误信息），直接展示给用户。 */
  blockedDetail?: string
  /** 探测结果的时间；界面据此说明「这条判断是什么时候得出的」。 */
  probeAt?: string
  /**
   * 最近一次成功采集的数据缺口。
   *
   * 来源可以是 health === 'ok' 同时带 incomplete：采到的东西都是真的，只是窗口内本该更多。
   * 界面用黄色徽标单独表达，不与红/绿健康状态混为一谈。
   */
  incomplete?: { reason: string; at: string }
}

/**
 * 连通性探测结果。
 *
 * 单独一组数据而不是塞进 SourceStatus：探测要打网络，状态页每 20 秒轮询一次，
 * 绝不能每次都去撞一次 6 秒超时。探测走独立缓存（默认 5 分钟），
 * 只有用户点「重新诊断」才强制刷新。
 */
export interface ConnectivityProbe {
  sourceId: string
  label: string
  kind: string
  ok: boolean
  status?: number
  /** 失败时的脱敏说明；`blocking` 为 true 表示请求没出门。 */
  message?: string
  blocking?: boolean
  latencyMs?: number
  checkedAt: string
  /** true 表示这次是用户手动触发的强制刷新。 */
  forced?: boolean
}

export interface StatusAlert {
  sourceId: string
  label: string
  consecutiveFailures: number
  lastError?: { code: string; message: string; at: string }
  /**
   * 告警种类。不传 / 'source' 即「来源连续失败」，既有语义不变；
   * 'storage' 为磁盘用量告警，不绑定来源，说明文案走 `message`。
   * 刻意做成可选字段：旧的读取方只认来源告警字段，不会因多出一类告警而崩。
   */
  kind?: 'source' | 'storage'
  /** 非来源告警（如磁盘超阈值）的完整说明；来源告警沿用 lastError.message。 */
  message?: string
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
  storage: {
    archiveFiles: number
    archiveBytes: number
    facts: number
    revisions: number
    /** 整个数据目录的字节数（不含 locks/）。 */
    totalBytes: number
    /** 执行记录文件数（execs/**.json）。 */
    execFiles: number
    /** 拒绝记录文件数（rejects/*.ndjson）。 */
    rejectFiles: number
    /** totalBytes 是否超过 dataSizeWarnBytes 阈值。 */
    overThreshold: boolean
  }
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
  if (/解析不出|没解析出来|响应结构/.test(message)) return 'EMPTY_PARSE'
  if (/网络|不可达|解析失败|连接|代理/.test(message)) return 'NETWORK'
  if (/JSON|解析|自然键|必需字段|不是数值|缺少 .*数组|响应缺少/.test(message)) return 'PARSE_FAILED'
  return 'UNKNOWN'
}

/**
 * 判定「响应有内容，但一条都没解析出来」。
 *
 * 这是采集插件最致命的静默失败：适配器的 `continue` 跳过无效行，`parse` 返回空数组，
 * 上层看到「没抛异常」就当成功，`lastSuccessAt` 被刷新，界面上这个来源一直显示健康，
 * 而库里一条新数据都没有。等到用户发现图表不更新，已经是几天后了。
 *
 * 区分三种「0 条」，因为它们的动作完全不同：
 *   - 解析出 N 条、窗口过滤后 0 条 → 正常（整点前几十秒采小时线就会这样）→ windowEmpty
 *   - 解析 0 条、响应是空数组/空列表 → 来源这段时间真的没数据 → 成功但 windowEmpty
 *   - 解析 0 条、响应里明明有记录（body 不小、结构齐全）→ 适配器认不出新结构 → 必须判失败
 *
 * 「响应里有记录」的判据取 `bodyBytes`：小于 64 字节的 JSON 不可能是「一堆记录」，
 * （`[]`、`{"data":[]}`、`{"code":"0","data":[]}` 都在这个量级以下）而真正的行情响应
 * 动辄几 KB 到几 MB。这个阈值粗糙但可靠 —— 它不依赖任何具体来源的字段名，
 * 加了新 kind 也不用回来改这里。
 */
export const SUSPICIOUS_EMPTY_BODY_BYTES = 64

export function emptyShapeOf(parsedCount: number, bodyBytes: number): { reason: string; bodyBytes: number } | undefined {
  if (parsedCount > 0) return undefined
  if (bodyBytes <= SUSPICIOUS_EMPTY_BODY_BYTES) return undefined
  return {
    reason: `响应 ${bodyBytes} 字节，但一条记录都没解析出来：适配器可能已与来源当前结构不符`,
    bodyBytes,
  }
}
