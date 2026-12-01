/** 来源适配器契约。新增来源只实现此接口，不触碰存储与工具层。 */

import type { CandidateFact, Category } from '../core/contract.ts'
import type { QualityRule } from '../core/quality.ts'

export type SourceKind =
  | 'demo' | 'http-json'
  | 'binance' | 'okx' | 'eastmoney' | 'em-news' | 'em-macro'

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
  /** binance 交易对，如 BTCUSDT；okx 实例，如 BTC-USDT。 */
  symbol?: string
  /** 计价/计量单位，如 CNY / HKD / USD / USDT；省略时由适配器按市场推断。 */
  unit?: string
  /** binance: 1h / 1d；okx: 1H / 1D。 */
  interval?: string
  /** eastmoney：市场.代码，如 1.000001（沪）/ 0.000001（深）。 */
  secid?: string
  /** eastmoney K 线周期：101 日线 / 60 小时线 / 1 分钟。 */
  klt?: number
  /** em-news：栏目号，如 344。 */
  column?: string
  /** em-macro：东财数据中心报表名，如 RPT_ECONOMY_CPI。 */
  reportName?: string
  /** 该来源最小请求间隔（毫秒），缺省由适配器给默认值。 */
  minIntervalMs?: number
  /** 该来源响应体字节上限，缺省用全局设置（20 MiB）。 */
  maxBodyBytes?: number
  rules?: QualityRule[]
}

export interface FetchContext {
  from: Date
  to: Date
  timeoutMs: number
  retryLimit: number
  signal: AbortSignal
  /** 响应体字节上限；省略时 fetch 层用默认 20 MiB。 */
  maxBodyBytes?: number
  resolveSecret: (ref: string) => Promise<string | undefined>
}

/** 解析上下文；from/to 仅在调用方需要窗口过滤时提供，纯函数不得联网或读文件。 */
export interface ParseContext {
  fetchedAt: string
  from?: Date
  to?: Date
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
  parse(body: Buffer, context: ParseContext): CandidateFact[]
  probe?(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }>
}
