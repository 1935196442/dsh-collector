/**
 * 数据浏览用的纯函数与配色：不依赖 DOM / React / Canvas，可离线单测。
 *
 * 从 data-browse.tsx 拆出来的理由：组件文件里一半是状态与布局，一半是可独立验证的
 * 数值逻辑，混在一起改动时看不出哪部分有测试保护。
 */

// ---- 配色：中国股市惯例，涨红跌绿 ------------------------------------------

export const CANDLE_UP_COLOR = '#e04b4b'
export const CANDLE_DOWN_COLOR = '#2fa36b'

// ---- 对外形状 ---------------------------------------------------------------

/** 一条事实里绘图需要的最小信息集；QueryFactView 结构上兼容它。 */
export interface FactLike {
  category: string
  sourceId: string
  symbol?: string
  unit?: string
  naturalKey: string
  observedAt?: string
  period?: string
  publishedAt?: string
  collectedAt: string
  fields: Record<string, unknown>
}

export interface Candle {
  time: string
  open: number
  high: number
  low: number
  close: number
}

export interface SeriesPoint {
  time: string
  value: number
}

export interface SeriesGroup {
  key: string
  label: string
  unit?: string
  points: SeriesPoint[]
}

// ---- 数值工具 ---------------------------------------------------------------

/** 取有限数值；非数值、NaN、Infinity 一律返回 null。 */
export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** K 线阴阳：收 ≥ 开 为上涨（红），否则下跌（绿）。 */
export function candleTone(open: number, close: number): 'up' | 'down' {
  return close >= open ? 'up' : 'down'
}

export function candleColor(open: number, close: number): string {
  return candleTone(open, close) === 'up' ? CANDLE_UP_COLOR : CANDLE_DOWN_COLOR
}

/**
 * 相对前值涨跌幅（百分比）。前值缺失/为 0、单点、latest 缺失都返回 null，
 * 调用方据此走“持平/单点”展示，绝不除零。
 */
export function pctChange(latest: number | null, prev: number | null): number | null {
  if (latest === null || prev === null) return null
  if (!Number.isFinite(latest) || !Number.isFinite(prev)) return null
  if (prev === 0) return null
  return ((latest - prev) / prev) * 100
}

/** 数值序列的最小/最大范围；空序列给 null；单点向两侧各扩 1 避免压成一条线。 */
export function computeRange(values: number[]): { min: number; max: number } | null {
  if (values.length === 0) return null
  let min = Infinity
  let max = -Infinity
  for (const value of values) {
    if (!Number.isFinite(value)) continue
    if (value < min) min = value
    if (value > max) max = value
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null
  if (min === max) {
    const pad = Math.abs(min) * 0.05 || 1
    min -= pad
    max += pad
  }
  return { min, max }
}

export interface Ohlc {
  open: number
  high: number
  low: number
  close: number
}

/** 一条事实是否带完整 OHLC 且四个值都是有限数值。 */
export function ohlcOf(fact: FactLike): Ohlc | null {
  const open = toFiniteNumber(fact.fields.open)
  const high = toFiniteNumber(fact.fields.high)
  const low = toFiniteNumber(fact.fields.low)
  const close = toFiniteNumber(fact.fields.close)
  if (open === null || high === null || low === null || close === null) return null
  return { open, high, low, close }
}

/** 折线序列取值：优先 close，其次 value（宏观指标/指数）。 */
export function seriesValue(fact: FactLike): number | null {
  return toFiniteNumber(fact.fields.close) ?? toFiniteNumber(fact.fields.value)
}

// ---- 格式化 -----------------------------------------------------------------

export function fmtNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return value.toFixed(value >= 1000 || value <= -1000 ? 2 : 4)
}

export function fmtTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function fmtShort(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function factTime(fact: FactLike): string {
  return fact.observedAt ?? fact.publishedAt ?? fact.collectedAt ?? ''
}
