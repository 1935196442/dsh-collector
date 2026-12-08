/**
 * 预置来源模板：默认全部关闭，用户按需启用。
 * 自然键口径见 v2-接口契约 §2；K 线规则至少保证 close 为正 + 跳变保护 + OHLC 内部自洽。
 */

import type { QualityRule } from '../core/quality.ts'
import type { SourceConfig } from './types.ts'

/**
 * OHLC 内部约束：low ≤ open,close ≤ high。
 *
 * 这几条不是「可疑」而是「不可能」——high < low 的记录连自洽都做不到，留着只会污染区间统计，
 * 所以走 invariant（拒收）。字段缺失时 validateFact 会跳过（「必须有值」是 required 的职责），
 * 将来把别的来源挂上这套规则也不会被整批拒收。
 */
const klineRules: QualityRule[] = [
  { id: 'close-must-be-positive', kind: 'range', field: 'close', min: 0.000001 },
  { id: 'close-jump-guard', kind: 'jump', field: 'close', maxJumpPct: 20 },
  { id: 'high-not-below-low', kind: 'invariant', field: 'high', other: 'low', op: 'gte' },
  { id: 'high-not-below-open', kind: 'invariant', field: 'high', other: 'open', op: 'gte' },
  { id: 'high-not-below-close', kind: 'invariant', field: 'high', other: 'close', op: 'gte' },
  { id: 'low-not-above-open', kind: 'invariant', field: 'low', other: 'open', op: 'lte' },
  { id: 'low-not-above-close', kind: 'invariant', field: 'low', other: 'close', op: 'lte' },
]

/** 资金费率理论上限 ±0.75%；给到 ±5% 只用来挡明显错位（单位混用、小数点丢位）。 */
const fundingRules: QualityRule[] = [
  { id: 'funding-rate-must-be-present', kind: 'required', field: 'fundingRate' },
  { id: 'funding-rate-sane-range', kind: 'range', field: 'fundingRate', min: -0.05, max: 0.05 },
]

/** 持仓量必须是正数：0 或负数只可能是接口字段错位。 */
const openInterestRules: QualityRule[] = [
  { id: 'open-interest-must-be-present', kind: 'required', field: 'openInterest' },
  { id: 'open-interest-positive', kind: 'range', field: 'openInterest', min: 0 },
]

/** 实时快照：同一套自洽约束，但不加跳变保护——快照间隔不受控，日间跳空是常态。 */
const snapshotRules: QualityRule[] = [
  { id: 'snapshot-close-positive', kind: 'range', field: 'close', min: 0.000001 },
  { id: 'snapshot-high-not-below-low', kind: 'invariant', field: 'high', other: 'low', op: 'gte' },
]

export const DEFAULT_SOURCES: SourceConfig[] = [
  {
    id: 'binance-btc-1h',
    label: 'Binance BTC 1小时 K线',
    kind: 'binance',
    category: 'market',
    enabled: false,
    expectedIntervalMinutes: 60,
    symbol: 'BTCUSDT',
    interval: '1h',
    minIntervalMs: 1000,
    rules: klineRules,
  },
  {
    id: 'okx-btc-1h',
    label: 'OKX BTC 1小时 K线（备用双源）',
    kind: 'okx',
    category: 'market',
    enabled: false,
    expectedIntervalMinutes: 60,
    symbol: 'BTC-USDT',
    interval: '1H',
    minIntervalMs: 1000,
    rules: klineRules,
  },
  {
    id: 'em-index-000001',
    label: '上证指数日线',
    kind: 'eastmoney',
    category: 'market',
    enabled: false,
    expectedIntervalMinutes: 1440,
    secid: '1.000001',
    klt: 101,
    minIntervalMs: 1500,
    rules: klineRules,
  },
  {
    id: 'em-stock-000001-pa',
    label: '平安银行日线',
    kind: 'eastmoney',
    category: 'holdings',
    enabled: false,
    expectedIntervalMinutes: 1440,
    secid: '0.000001',
    klt: 101,
    minIntervalMs: 1500,
    rules: klineRules,
  },
  {
    id: 'em-news-caijing',
    label: '财经新闻',
    kind: 'em-news',
    category: 'news',
    enabled: false,
    expectedIntervalMinutes: 30,
    column: '344',
    minIntervalMs: 1500,
    rules: [
      { id: 'title-must-be-present', kind: 'required', field: 'title' },
    ],
  },
  {
    id: 'em-macro-cpi',
    label: 'CPI 月度指标',
    kind: 'em-macro',
    category: 'macro',
    enabled: false,
    // 月度指标不按分钟节奏判缺口：归一化边界上限是 1440 分钟（一天），月度节奏表达不出来，
    // 故留空（缺省即不判缺口），避免把正常的月度间隔误报成缺口。
    reportName: 'RPT_ECONOMY_CPI',
    minIntervalMs: 1500,
    rules: [
      { id: 'cpi-value-must-be-present', kind: 'required', field: 'NATIONAL_SAME' },
    ],
  },
  {
    id: 'em-macro-ppi',
    label: 'PPI 月度指标',
    kind: 'em-macro',
    category: 'macro',
    enabled: false,
    reportName: 'RPT_ECONOMY_PPI',
    minIntervalMs: 1500,
    rules: [
      { id: 'ppi-value-must-be-present', kind: 'required', field: 'NATIONAL_SAME' },
    ],
  },
  {
    id: 'em-macro-gdp',
    label: 'GDP 季度指标',
    kind: 'em-macro',
    category: 'macro',
    enabled: false,
    reportName: 'RPT_ECONOMY_GDP',
    minIntervalMs: 1500,
    rules: [
      { id: 'gdp-value-must-be-present', kind: 'required', field: 'DOMESTICL_PRODUCT_BASE' },
    ],
  },
  {
    id: 'em-macro-pmi',
    label: 'PMI 月度指标',
    kind: 'em-macro',
    category: 'macro',
    enabled: false,
    reportName: 'RPT_ECONOMY_PMI',
    minIntervalMs: 1500,
    rules: [
      { id: 'pmi-value-must-be-present', kind: 'required', field: 'MAKE_INDEX' },
      // 官方 PMI 以 50 为荣枯线，越界只可能是字段错位（例如把同比当指数）。
      { id: 'pmi-plausible-range', kind: 'range', field: 'MAKE_INDEX', min: 0, max: 100 },
    ],
  },
  // ---- 衍生品：资金费率 8 小时一个结算点，持仓量按小时级采样 ----
  {
    id: 'binance-funding-btc',
    label: 'Binance BTC 资金费率',
    kind: 'binance-deriv',
    category: 'derivatives',
    enabled: false,
    expectedIntervalMinutes: 480,
    symbol: 'BTCUSDT',
    dataset: 'funding',
    minIntervalMs: 1000,
    rules: fundingRules,
  },
  {
    id: 'okx-funding-btc',
    label: 'OKX BTC 资金费率（备用双源）',
    kind: 'okx-deriv',
    category: 'derivatives',
    enabled: false,
    expectedIntervalMinutes: 480,
    symbol: 'BTC-USDT-SWAP',
    dataset: 'funding',
    minIntervalMs: 1000,
    rules: fundingRules,
  },
  {
    id: 'binance-oi-btc-1h',
    label: 'Binance BTC 持仓量 1小时',
    kind: 'binance-deriv',
    category: 'derivatives',
    enabled: false,
    expectedIntervalMinutes: 60,
    symbol: 'BTCUSDT',
    dataset: 'openInterest',
    interval: '1h',
    minIntervalMs: 1000,
    rules: openInterestRules,
  },
  {
    id: 'okx-oi-btc-1h',
    label: 'OKX BTC 持仓量 1小时（备用双源）',
    kind: 'okx-deriv',
    category: 'derivatives',
    enabled: false,
    expectedIntervalMinutes: 60,
    symbol: 'BTC-USDT-SWAP',
    dataset: 'openInterest',
    interval: '1H',
    minIntervalMs: 1000,
    rules: openInterestRules,
  },
  // ---- 实时快照：一天一条，与同标的日线 K 线按 tradingDay 对齐 ----
  {
    id: 'em-quote-000001',
    label: '上证指数实时快照',
    kind: 'em-quote',
    category: 'market',
    enabled: false,
    // 日粒度快照一天只该有一条；与日线模板同节奏，便于跨源对账。
    expectedIntervalMinutes: 1440,
    secid: '1.000001',
    minIntervalMs: 1500,
    rules: snapshotRules,
  },
  {
    id: 'em-quote-000001-pa',
    label: '平安银行实时快照',
    kind: 'em-quote',
    category: 'holdings',
    enabled: false,
    expectedIntervalMinutes: 1440,
    secid: '0.000001',
    minIntervalMs: 1500,
    rules: snapshotRules,
  },
]
