/**
 * 来源适配器契约。新增来源只实现此接口，不触碰存储与工具层。
 *
 * 配置类型是**判别联合**：公共字段放 `SourceCommon`，每个 kind 只带自己真正会读的
 * 定位字段。这样做的理由很实在 —— 早先所有 kind 共用一个大而全的接口，
 * `secid` / `klt` / `column` / `reportName` 全都标成可选，于是：
 *   - 给 binance 来源手写 `secid` 编译器不拦，运行时静默忽略，配错了要等到采不到数据才发现；
 *   - `source.endpoint` 在 http-json 里必须存在，却只能是 `string | undefined`，
 *     每个读它的地方都得 `as string` 或再判一次空。
 * 改成联合之后，switch(kind) 一进去字段就自动收窄，多余的字段在配置校验阶段被拒。
 */

import type { CandidateFact, Category } from '../core/contract.ts'
import type { QualityRule } from '../core/quality.ts'

export type SourceKind =
  | 'demo' | 'http-json'
  | 'binance' | 'okx' | 'eastmoney' | 'em-news' | 'em-macro'
  | 'binance-deriv' | 'okx-deriv' | 'em-quote'

/** 所有 kind 共有的字段。 */
export interface SourceCommon {
  id: string
  label: string
  category: Category
  enabled: boolean
  /** 预期数据节奏（分钟），用于缺口提示；0 或缺省表示不判缺口。 */
  expectedIntervalMinutes?: number
  /** 凭据引用名（凭据服务里的键），需要鉴权的来源才用。 */
  credentialRef?: string
  /** 该来源最小请求间隔（毫秒），缺省由适配器给默认值。 */
  minIntervalMs?: number
  /** 该来源响应体字节上限，缺省用全局设置（20 MiB）。 */
  maxBodyBytes?: number
  rules?: QualityRule[]
}

/** 演示来源：内置 fixture，不联网。 */
export interface DemoSource extends SourceCommon {
  kind: 'demo'
}

/** 任意 JSON 接口：endpoint 必填，允许 {from}/{to} 占位符。 */
export interface HttpJsonSource extends SourceCommon {
  kind: 'http-json'
  endpoint: string
}

export interface BinanceSource extends SourceCommon {
  kind: 'binance'
  /** 交易对，如 BTCUSDT。 */
  symbol?: string
  /** 1h / 1d。 */
  interval?: string
  /** 计价/计量单位；省略时按交易对后缀推断。 */
  unit?: string
}

export interface OkxSource extends SourceCommon {
  kind: 'okx'
  /** 实例 id，如 BTC-USDT。 */
  symbol?: string
  /** 1H / 1D。 */
  interval?: string
  unit?: string
}

export interface EastmoneySource extends SourceCommon {
  kind: 'eastmoney'
  /** 市场.代码，如 1.000001（沪）/ 0.000001（深）。 */
  secid?: string
  /** K 线周期：101 日线 / 60 小时线 / 1 分钟。 */
  klt?: number
  /** 计价单位；省略时按 secid 所属市场推断（CNY / HKD / USD）。 */
  unit?: string
}

export interface EmNewsSource extends SourceCommon {
  kind: 'em-news'
  /** 栏目号，如 344。 */
  column?: string
}

export interface EmMacroSource extends SourceCommon {
  kind: 'em-macro'
  /** 东财数据中心报表名，如 RPT_ECONOMY_CPI。 */
  reportName?: string
}

/**
 * 币安合约衍生品：资金费率是 8 小时结算点，持仓量是等间隔采样点。
 * 二者都是「时点值」而非区间 K 线，用 dataset 区分，避免把两种口径塞进同一条自然键。
 */
export interface BinanceDerivSource extends SourceCommon {
  kind: 'binance-deriv'
  /** 合约交易对，如 BTCUSDT。 */
  symbol?: string
  /** 资金费率 / 持仓量历史。 */
  dataset?: 'funding' | 'openInterest'
  /** 持仓量采样周期：5m/15m/30m/1h/2h/4h/6h/12h/1d；资金费率不使用。 */
  interval?: string
  /** 计价币；省略时按合约后缀推断。 */
  unit?: string
}

/** OKX 衍生品： funding-rate-history 返回时点费率，rubik 返回 [时间戳, 持仓量, 成交量] 数组行。 */
export interface OkxDerivSource extends SourceCommon {
  kind: 'okx-deriv'
  /** 实例 id，如 BTC-USDT-SWAP。 */
  symbol?: string
  dataset?: 'funding' | 'openInterest'
  /** 持仓量统计周期（OKX 口径，如 1H）；资金费率不使用。 */
  interval?: string
  unit?: string
}

/** 东财实时快照：一天一条（自然键含交易日），取数时点由 f86 决定。 */
export interface EmQuoteSource extends SourceCommon {
  kind: 'em-quote'
  /** 市场.代码，如 1.000001。 */
  secid?: string
  unit?: string
}

export type SourceConfig =
  | DemoSource
  | HttpJsonSource
  | BinanceSource
  | OkxSource
  | EastmoneySource
  | EmNewsSource
  | EmMacroSource
  | BinanceDerivSource
  | OkxDerivSource
  | EmQuoteSource

/** 按 kind 取对应的配置类型，适配器实现用它声明自己只接受某一种。 */
export type SourceConfigOf<K extends SourceKind> = Extract<SourceConfig, { kind: K }>

/** 某个 kind 的专属字段名（不含公共字段），配置校验用它剔除多余字段。 */
export const KIND_SPECIFIC_FIELDS: Record<SourceKind, readonly string[]> = {
  'demo': [],
  'http-json': ['endpoint'],
  'binance': ['symbol', 'interval', 'unit'],
  'okx': ['symbol', 'interval', 'unit'],
  'eastmoney': ['secid', 'klt', 'unit'],
  'em-news': ['column'],
  'em-macro': ['reportName'],
  'binance-deriv': ['symbol', 'dataset', 'interval', 'unit'],
  'okx-deriv': ['symbol', 'dataset', 'interval', 'unit'],
  'em-quote': ['secid', 'unit'],
}

export const SOURCE_KINDS = Object.keys(KIND_SPECIFIC_FIELDS) as SourceKind[]

export function isSourceKind(value: unknown): value is SourceKind {
  return typeof value === 'string' && (SOURCE_KINDS as string[]).includes(value)
}

export interface FetchContext {
  from: Date
  to: Date
  timeoutMs: number
  retryLimit: number
  signal: AbortSignal
  /** 响应体字节上限；省略时 fetch 层用默认 20 MiB。 */
  maxBodyBytes?: number
  /** HTTP 代理地址（如 http://127.0.0.1:7890）；缺省直连。境外来源在境内必须靠它。 */
  proxyUrl?: string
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
  /**
   * 本次抓取是否覆盖了整个请求窗口。
   *
   * 缺省（undefined）按 true 处理：老适配器没有这个字段，不能因此把它们全判成不完整。
   * 只有当适配器**明确知道**数据不齐时才置 false，例如：
   * 分页翻到上限、接口条数上限截断了窗口、时间切片数超限。
   */
  complete?: boolean
  /** complete === false 时的原因，直接展示给用户，必须是人话。 */
  incompleteReason?: string
}

export interface SourceAdapter {
  readonly source: SourceConfig
  fetchRange(context: FetchContext): Promise<RawFetch>
  parse(body: Buffer, context: ParseContext): CandidateFact[]
  probe?(context: FetchContext): Promise<{ ok: boolean; message?: string; status?: number }>
}
