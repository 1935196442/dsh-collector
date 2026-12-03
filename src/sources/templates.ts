/**
 * 预置来源模板：默认全部关闭，用户按需启用。
 * 自然键口径见 v2-接口契约 §2；K 线规则至少保证 close 为正 + 跳变保护。
 */

import type { QualityRule } from '../core/quality.ts'
import type { SourceConfig } from './types.ts'

const klineRules: QualityRule[] = [
  { id: 'close-must-be-positive', kind: 'range', field: 'close', min: 0.000001 },
  { id: 'close-jump-guard', kind: 'jump', field: 'close', maxJumpPct: 20 },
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
]
