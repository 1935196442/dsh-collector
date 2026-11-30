/**
 * 「数据浏览」面板：按契约 §3 的 QueryInput/QueryResult 查询事实，
 * 用原生 Canvas + 内联 SVG/HTML 渲染 K 线、折线、数据卡片、新闻时间线与明细表。
 * 不引入任何图表库；绘图上下文在测试/无 Canvas 环境下整体空安全跳过。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getTranslate, type Translate } from './locales.ts'

// ---- 契约形状（docs/v2-接口契约.md §3），字段一一对应，不自造字段 -------------

export interface QueryQuality {
  status: 'ok' | 'suspicious'
  rules: string[]
}

export interface QueryFactView {
  factId: string
  revision: number
  category: string
  sourceId: string
  symbol?: string
  unit?: string
  naturalKey: string
  observedAt?: string
  period?: string
  publishedAt?: string
  collectedAt: string
  ingestedAt: string
  rawArchiveId: string
  quality: QueryQuality
  fields: Record<string, unknown>
}

export interface QueryResult {
  generatedAt: string
  filters: Record<string, unknown>
  total: number
  returned: number
  truncated: boolean
  order: 'asc' | 'desc'
  fields: string[]
  quality: { ok: number; suspicious: number; sources: string[]; spanFrom?: string; spanTo?: string }
  facts: QueryFactView[]
}

interface RpcResult<T> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string }
}

interface Rpc {
  call<T = unknown>(channel: string, method: string, payload?: unknown): Promise<RpcResult<T>>
}

export interface DataBrowseProps {
  rpc?: Rpc
  t?: Translate
}

// ---- 配色：中国股市惯例，涨红跌绿 ------------------------------------------

export const CANDLE_UP_COLOR = '#e04b4b'
export const CANDLE_DOWN_COLOR = '#2fa36b'

// ---- 纯函数工具（导出供离线单测，不依赖 DOM/Canvas） ------------------------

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

/** 一条事实是否带完整 OHLC 且四个值都是有限数值。 */
export function ohlcOf(fact: QueryFactView): { open: number; high: number; low: number; close: number } | null {
  const open = toFiniteNumber(fact.fields.open)
  const high = toFiniteNumber(fact.fields.high)
  const low = toFiniteNumber(fact.fields.low)
  const close = toFiniteNumber(fact.fields.close)
  if (open === null || high === null || low === null || close === null) return null
  return { open, high, low, close }
}

/** 折线序列取值：优先 close，其次 value（宏观指标/指数）。 */
export function seriesValue(fact: QueryFactView): number | null {
  return toFiniteNumber(fact.fields.close) ?? toFiniteNumber(fact.fields.value)
}

function fmtNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return value.toFixed(value >= 1000 || value <= -1000 ? 2 : 4)
}

function fmtTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fmtShort(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function factTime(fact: QueryFactView): string {
  return fact.observedAt ?? fact.publishedAt ?? fact.collectedAt ?? ''
}

interface Candle {
  time: string
  open: number
  high: number
  low: number
  close: number
}

interface SeriesPoint {
  time: string
  value: number
}

interface SeriesGroup {
  key: string
  label: string
  unit?: string
  points: SeriesPoint[]
}

const CATEGORIES = ['market', 'news', 'macro', 'holdings', 'derivatives'] as const
const DAY_OPTIONS = [1, 7, 30, 90]
const LIMIT_OPTIONS = [50, 100, 200, 500]
const PAGE_SIZE = 20

// ---- Canvas 上下文准备：DPR 缩放 + 空安全 ---------------------------------

interface PreparedCanvas {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  dpr: number
}

function prepareCanvas(
  canvas: HTMLCanvasElement | null,
  fallbackWidth: number,
  height: number,
): PreparedCanvas | null {
  if (!canvas) return null
  if (typeof canvas.getContext !== 'function') return null
  let ctx: CanvasRenderingContext2D | null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    return null
  }
  if (!ctx || typeof ctx !== 'object') return null

  const measured = typeof canvas.clientWidth === 'number' && canvas.clientWidth > 0
    ? canvas.clientWidth
    : fallbackWidth
  const width = Number.isFinite(measured) && measured > 0 ? Math.floor(measured) : fallbackWidth
  const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
    ? Math.min(2, window.devicePixelRatio)
    : 1

  try {
    canvas.width = Math.floor(width * dpr)
    canvas.height = Math.floor(height * dpr)
    if (typeof canvas.style === 'object' && canvas.style !== null) {
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
  } catch {
    return null
  }
  return { ctx, width, height, dpr }
}

// ---- 绘图：K 线 -----------------------------------------------------------

function drawCandles(ctx: CanvasRenderingContext2D, candles: Candle[], width: number, height: number): void {
  const range = computeRange(candles.map(c => Math.max(c.high, c.low)))
  if (!range) return

  const padTop = 18
  const padBottom = 22
  const padX = 10
  const plotW = Math.max(1, width - padX * 2)
  const plotH = Math.max(1, height - padTop - padBottom)
  const span = range.max - range.min || 1
  const y = (value: number) => padTop + ((range.max - value) / span) * plotH

  const n = candles.length
  const slot = plotW / Math.max(1, n)
  const bodyW = Math.max(2, Math.min(14, slot * 0.6))

  let highest = -Infinity
  let lowest = Infinity
  let latest = candles[n - 1]

  candles.forEach((candle, index) => {
    if (candle.high > highest) highest = candle.high
    if (candle.low < lowest) lowest = candle.low
    const x = padX + slot * index + slot / 2
    const tone = candleTone(candle.open, candle.close)
    const color = tone === 'up' ? CANDLE_UP_COLOR : CANDLE_DOWN_COLOR
    try {
      ctx.strokeStyle = color
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, y(candle.high))
      ctx.lineTo(x, y(candle.low))
      ctx.stroke()

      const top = y(Math.max(candle.open, candle.close))
      const bottom = y(Math.min(candle.open, candle.close))
      ctx.fillStyle = color
      ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(1, bottom - top))
    } catch {
      // 桩环境缺少 2d 方法时静默跳过，不影响页面其余部分。
    }
  })

  // 右侧/顶部标注：最高、最低、最新收盘。
  try {
    ctx.font = '10px ui-monospace, Menlo, Consolas, monospace'
    ctx.fillStyle = 'rgba(127,127,137,.85)'
    ctx.fillText(`H ${fmtNumber(highest)}`, padX, 12)
    ctx.fillText(`L ${fmtNumber(lowest)}`, padX + plotW * 0.32, 12)
    ctx.fillText(`C ${fmtNumber(latest.close)}`, padX + plotW * 0.62, 12)

    // 时间轴刻度：首、中、尾三根。
    ctx.fillStyle = 'rgba(127,127,137,.6)'
    const tickIndexes = n <= 1 ? [0] : [0, Math.floor(n / 2), n - 1]
    for (const index of tickIndexes) {
      const x = padX + slot * index + slot / 2
      ctx.fillText(fmtShort(candles[index].time), Math.min(x - 24, width - 56), height - 6)
    }
  } catch {
    // 文本绘制在桩环境可能不可用，忽略。
  }
}

// ---- 绘图：折线 -------------------------------------------------------------

function drawLine(ctx: CanvasRenderingContext2D, points: SeriesPoint[], width: number, height: number, color: string): void {
  const range = computeRange(points.map(p => p.value))
  if (!range) return
  const padTop = 10
  const padBottom = 16
  const padX = 8
  const plotW = Math.max(1, width - padX * 2)
  const plotH = Math.max(1, height - padTop - padBottom)
  const span = range.max - range.min || 1
  const x = (index: number) => padX + (points.length === 1 ? plotW / 2 : (index / (points.length - 1)) * plotW)
  const y = (value: number) => padTop + ((range.max - value) / span) * plotH

  try {
    ctx.strokeStyle = color
    ctx.lineWidth = 1.6
    ctx.beginPath()
    points.forEach((point, index) => {
      if (index === 0) ctx.moveTo(x(index), y(point.value))
      else ctx.lineTo(x(index), y(point.value))
    })
    ctx.stroke()
    const last = points[points.length - 1]
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(x(points.length - 1), y(last.value), 3, 0, Math.PI * 2)
    ctx.fill()
  } catch {
    // 桩环境跳过。
  }
}

// ---- 子组件 -----------------------------------------------------------------

function CandleChart({ candles }: { candles: Candle[] }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const prepared = prepareCanvas(ref.current, 680, 220)
    if (!prepared) return
    drawCandles(prepared.ctx, candles, prepared.width, prepared.height)
  }, [candles])
  if (candles.length === 0) return null
  return <canvas ref={ref} className="browse-canvas" data-kind="candles" aria-label="candles" />
}

function LineChart({ points, color }: { points: SeriesPoint[]; color: string }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const prepared = prepareCanvas(ref.current, 680, 160)
    if (!prepared) return
    drawLine(prepared.ctx, points, prepared.width, prepared.height, color)
  }, [points, color])
  if (points.length === 0) return null
  return <canvas ref={ref} className="browse-canvas browse-canvas-line" data-kind="line" aria-label="line" />
}

function Sparkline({ points }: { points: SeriesPoint[] }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const prepared = prepareCanvas(ref.current, 96, 28)
    if (!prepared) return
    const last = points[points.length - 1]?.value ?? null
    const first = points[0]?.value ?? null
    const color = pctChange(last, first) === null
      ? 'rgba(127,127,137,.7)'
      : (pctChange(last, first) as number) >= 0 ? CANDLE_UP_COLOR : CANDLE_DOWN_COLOR
    drawLine(prepared.ctx, points, prepared.width, prepared.height, color)
  }, [points])
  if (points.length === 0) return null
  return <canvas ref={ref} className="browse-spark" data-kind="sparkline" aria-label="sparkline" />
}

// ---- 主组件 -----------------------------------------------------------------

export function DataBrowse(props: DataBrowseProps) {
  const t = props.t ?? getTranslate()
  const rpc = props.rpc

  const [category, setCategory] = useState('')
  const [symbol, setSymbol] = useState('')
  const [source, setSource] = useState('')
  const [days, setDays] = useState(7)
  const [limit, setLimit] = useState(100)

  const [result, setResult] = useState<QueryResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const runQuery = useCallback(async (): Promise<void> => {
    if (!rpc) {
      setError(`${t('browse.error')}：${t('dash.loading')}`)
      return
    }
    setLoading(true)
    setError(null)

    const to = new Date()
    const from = new Date(to.getTime() - days * 86_400_000)
    const payload: Record<string, unknown> = {
      from: from.toISOString(),
      to: to.toISOString(),
      limit,
      order: 'desc',
    }
    if (category) payload.category = category
    const symbolTrim = symbol.trim()
    if (symbolTrim) payload.symbol = symbolTrim
    const sourceTrim = source.trim()
    if (sourceTrim) payload.source = sourceTrim

    try {
      const res = await rpc.call<QueryResult>('/collector', 'query', payload)
      if (!alive.current) return
      if (!res || res.ok !== true) {
        throw new Error(res?.error?.message ?? 'RPC failed')
      }
      setResult(res.value ?? null)
      setPage(0)
      setExpanded({})
    } catch (cause) {
      if (!alive.current) return
      setError(`${t('browse.error')}：${(cause as Error).message}`)
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [rpc, category, symbol, source, days, limit, t])

  useEffect(() => {
    void runQuery()
  }, [runQuery])

  const facts = useMemo(() => result?.facts ?? [], [result])

  // 一个标的一根 K 线序列。不同标的的价格量级差几个数量级（BTC 五万级、个股十几块），
  // 混在同一个坐标系里会把小值全压成一条线，所以按 symbol + sourceId 分组，各自成图。
  const candleSeries: Array<{ key: string; label: string; unit?: string; candles: Candle[] }> = useMemo(() => {
    const map = new Map<string, { key: string; label: string; unit?: string; candles: Candle[] }>()
    for (const fact of facts) {
      const ohlc = ohlcOf(fact)
      if (!ohlc) continue
      const key = `${fact.symbol ?? ''}|${fact.sourceId}`
      const existing = map.get(key)
      const candle: Candle = { time: factTime(fact) || fact.period || '', ...ohlc }
      if (existing) existing.candles.push(candle)
      else {
        map.set(key, {
          key,
          label: fact.symbol ?? `${fact.sourceId}`,
          unit: fact.unit,
          candles: [candle],
        })
      }
    }
    for (const series of map.values()) {
      series.candles.sort((a, b) => a.time.localeCompare(b.time))
    }
    return [...map.values()]
      .sort((a, b) => b.candles.length - a.candles.length)
      .slice(0, 4)
      .map(series => ({ ...series, candles: series.candles.slice(-60) }))
  }, [facts])

  const groups: SeriesGroup[] = useMemo(() => {
    const map = new Map<string, SeriesGroup>()
    for (const fact of facts) {
      const value = seriesValue(fact)
      if (value === null) continue
      const key = fact.symbol || fact.category || fact.sourceId
      const existing = map.get(key)
      const point: SeriesPoint = { time: factTime(fact), value }
      if (existing) existing.points.push(point)
      else map.set(key, { key, label: fact.symbol ?? fact.category, unit: fact.unit, points: [point] })
    }
    for (const group of map.values()) {
      group.points.sort((a, b) => a.time.localeCompare(b.time))
    }
    return [...map.values()]
  }, [facts])

  const news: QueryFactView[] = useMemo(() => {
    const rows = facts.filter(fact => fact.category === 'news' || typeof fact.fields.title === 'string')
    return rows.sort((a, b) => {
      const at = a.publishedAt ?? a.observedAt ?? ''
      const bt = b.publishedAt ?? b.observedAt ?? ''
      return bt.localeCompare(at)
    })
  }, [facts])

  const pageCount = Math.max(1, Math.ceil(facts.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const pageRows = facts.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  const toggleExpand = (factId: string) => {
    setExpanded(prev => ({ ...prev, [factId]: !prev[factId] }))
  }

  return (
    <div className="browse-root">
      <div className="browse-head">
        <h2>{t('browse.title')}</h2>
        <p className="dcx-muted">{t('browse.subtitle')}</p>
      </div>
      <div className="browse-filters">
        <label className="browse-field">
          <span>{t('browse.filter.category')}</span>
          <select value={category} onChange={event => setCategory(event.target.value)}>
            <option value="">{t('browse.category.all')}</option>
            {CATEGORIES.map(item => (
              <option key={item} value={item}>{t(`browse.category.${item}`)}</option>
            ))}
          </select>
        </label>
        <label className="browse-field">
          <span>{t('browse.filter.symbol')}</span>
          <input value={symbol} placeholder="BTCUSDT" onChange={event => setSymbol(event.target.value)} />
        </label>
        <label className="browse-field">
          <span>{t('browse.filter.source')}</span>
          <input value={source} placeholder="source-id" onChange={event => setSource(event.target.value)} />
        </label>
        <label className="browse-field">
          <span>{t('browse.filter.days')}</span>
          <select value={days} onChange={event => setDays(Number(event.target.value))}>
            {DAY_OPTIONS.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <label className="browse-field">
          <span>{t('browse.filter.limit')}</span>
          <select value={limit} onChange={event => setLimit(Number(event.target.value))}>
            {LIMIT_OPTIONS.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <button className="dcx-btn dcx-btn-primary" type="button" disabled={loading} onClick={() => { void runQuery() }}>
          {loading ? t('browse.loading') : t('browse.query')}
        </button>
      </div>

      {error && <p className="dcx-banner dcx-banner-bad" role="alert">{error}</p>}
      {loading && !result && <p className="dcx-muted">{t('browse.loading')}</p>}

      {result && !loading && facts.length === 0 && (
        <p className="dcx-muted">{t('browse.empty')}</p>
      )}

      {result && facts.length > 0 && (
        <>
          <div className="browse-summary">
            <span>{t('browse.summary.total')}：{result.total}</span>
            <span>{t('browse.summary.returned')}：{result.returned}</span>
            {result.truncated && <span className="browse-truncated">{t('browse.summary.truncated')}</span>}
            <span>{t('quality.ok')} {result.quality?.ok ?? 0}</span>
            <span className="browse-suspicious-inline">{t('quality.suspicious')} {result.quality?.suspicious ?? 0}</span>
          </div>

          {candleSeries.map((series, index) => (
            <section className="browse-card" key={series.key}>
              <div className="browse-card-head">
                <h2>
                  {index === 0 ? `${t('browse.candles')} · ` : ''}
                  {series.label}{series.unit ? ` · ${series.unit}` : ''}
                </h2>
                <div className="browse-legend">
                  <span className="browse-swatch" style={{ background: CANDLE_UP_COLOR }} />
                  <span>{t('browse.legend.up')}</span>
                  <span className="browse-swatch" style={{ background: CANDLE_DOWN_COLOR }} />
                  <span>{t('browse.legend.down')}</span>
                </div>
              </div>
              <CandleChart candles={series.candles} />
            </section>
          ))}

          {groups.map(group => {
            const points = group.points
            const latest = points[points.length - 1]?.value ?? null
            const prev = points.length > 1 ? points[points.length - 2]?.value ?? null : null
            const change = pctChange(latest, prev)
            const changeTone = change === null ? 'flat' : change >= 0 ? 'up' : 'down'
            const lineColor = changeTone === 'up' ? CANDLE_UP_COLOR : changeTone === 'down' ? CANDLE_DOWN_COLOR : 'rgba(127,127,137,.7)'
            return (
              <section className="browse-card" key={group.key}>
                <div className="browse-card-head">
                  <h2>{group.label}{group.unit ? ` · ${group.unit}` : ''}</h2>
                  <div className="browse-card-stats">
                    <span className="browse-card-latest">{fmtNumber(latest)}</span>
                    <span className={`browse-change browse-change-${changeTone}`}>
                      {change === null ? t('browse.flat') : `${change >= 0 ? '+' : ''}${change.toFixed(2)}%`}
                    </span>
                    <Sparkline points={points} />
                  </div>
                </div>
                {points.length > 1 && <LineChart points={points} color={lineColor} />}
                {points.length === 1 && <p className="dcx-muted">{t('browse.singlePoint')}</p>}
              </section>
            )
          })}

          {news.length > 0 && (
            <section className="browse-card">
              <div className="browse-card-head"><h2>{t('browse.timeline')}</h2></div>
              <ol className="browse-timeline">
                {news.map(fact => {
                  const title = String(fact.fields.title ?? fact.fields.summary ?? fact.naturalKey)
                  const media = String(fact.fields.mediaName ?? fact.sourceId)
                  return (
                    <li className="browse-timeline-item" key={fact.factId}>
                      <span className="browse-timeline-dot" />
                      <div className="browse-timeline-main">
                        <span className="browse-timeline-title" title={title}>{title}</span>
                        <span className="browse-timeline-meta">
                          <span className="dcx-mono">{fmtTime(fact.publishedAt ?? fact.observedAt)}</span>
                          <span className="dcx-tag">{media}</span>
                        </span>
                      </div>
                    </li>
                  )
                })}
              </ol>
            </section>
          )}

          <section className="browse-card">
            <div className="browse-card-head">
              <h2>{t('browse.table')}</h2>
              <span className="dcx-muted">{facts.length}</span>
            </div>
            <div className="browse-table">
              <div className="browse-row browse-row-head">
                <div className="browse-cell">{t('col.category')}</div>
                <div className="browse-cell">{t('col.sourceId')}</div>
                <div className="browse-cell">{t('col.symbol')}</div>
                <div className="browse-cell">{t('col.observedAt')}</div>
                <div className="browse-cell">{t('col.period')}</div>
                <div className="browse-cell">{t('col.quality')}</div>
              </div>
              {pageRows.map(fact => {
                const suspicious = fact.quality?.status === 'suspicious'
                const isOpen = !!expanded[fact.factId]
                return (
                  <div className="browse-row" key={fact.factId}>
                    <div className="browse-cell"><span className="dcx-tag">{fact.category}</span></div>
                    <div className="browse-cell"><span className="dcx-mono">{fact.sourceId}</span></div>
                    <div className="browse-cell"><span className="dcx-mono">{fact.symbol ?? '—'}</span></div>
                    <div className="browse-cell"><span className="dcx-mono">{fmtTime(fact.observedAt)}</span></div>
                    <div className="browse-cell"><span className="dcx-mono">{fact.period ?? '—'}</span></div>
                    <div className="browse-cell">
                      <span className={`dcx-badge ${suspicious ? 'dcx-bad' : 'dcx-ok'}`} data-quality={fact.quality?.status ?? 'ok'}>
                        {t(`quality.${fact.quality?.status ?? 'ok'}`)}
                      </span>
                    </div>
                    <button className="browse-expand" type="button" onClick={() => toggleExpand(fact.factId)}>
                      {isOpen ? t('browse.table.collapse') : t('browse.table.expand')}
                    </button>
                    {isOpen && (
                      <div className="browse-fields">
                        {Object.entries(fact.fields).map(([key, value]) => (
                          <span className="browse-field-item" key={key}>
                            <code>{key}</code><span>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</span>
                          </span>
                        ))}
                        {Object.keys(fact.fields).length === 0 && <span className="dcx-muted">{t('browse.noSeries')}</span>}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
            <div className="browse-pager">
              <button type="button" className="dcx-btn dcx-btn-sm" disabled={safePage <= 0} onClick={() => setPage(safePage - 1)}>
                {t('browse.table.prev')}
              </button>
              <span className="dcx-muted">{t('browse.table.page', { page: safePage + 1, pages: pageCount })}</span>
              <button type="button" className="dcx-btn dcx-btn-sm" disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)}>
                {t('browse.table.next')}
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  )
}

export const BROWSE_CSS = `
.browse-root { display: flex; flex-direction: column; gap: 14px; }
.browse-head { display: flex; flex-direction: column; gap: 2px; }
.browse-head h2 { margin: 0; font-size: 18px; font-weight: 620; letter-spacing: -.01em; }
.browse-head p { margin: 0; }
.browse-filters { display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; padding: 14px 16px; border: 1px solid var(--dcx-line, rgba(127,127,137,.22)); border-radius: 14px; background: rgba(127,127,137,.03); }
.browse-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; opacity: .85; }
.browse-field select, .browse-field input { padding: 6px 8px; border-radius: 8px; border: 1px solid var(--dcx-line, rgba(127,127,137,.22)); background: transparent; color: inherit; font: inherit; min-width: 110px; }
.browse-field input { min-width: 130px; }
.browse-summary { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; opacity: .8; }
.browse-truncated { color: var(--dcx-warn, #d59a35); }
.browse-suspicious-inline { color: var(--dcx-bad, #e05b5b); }
.browse-card { display: flex; flex-direction: column; gap: 10px; padding: 16px 16px 14px; border: 1px solid var(--dcx-line, rgba(127,127,137,.22)); border-radius: 14px; background: rgba(127,127,137,.03); }
.browse-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.browse-card-head h2 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: .01em; opacity: .75; }
.browse-card-stats { display: flex; align-items: center; gap: 10px; }
.browse-card-latest { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 15px; font-weight: 600; }
.browse-change { font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.browse-change-up { color: #e04b4b; }
.browse-change-down { color: #2fa36b; }
.browse-change-flat { color: rgba(127,127,137,.7); }
.browse-legend { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; opacity: .8; }
.browse-swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
.browse-canvas { display: block; width: 100%; height: 220px; border-radius: 10px; background: var(--dcx-soft, rgba(127,127,137,.07)); }
.browse-canvas-line { height: 160px; }
.browse-spark { display: block; width: 96px; height: 28px; }
.browse-timeline { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.browse-timeline-item { display: flex; gap: 10px; align-items: flex-start; }
.browse-timeline-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dcx-accent, #5b8cff); margin-top: 6px; flex: none; }
.browse-timeline-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.browse-timeline-title { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 560px; }
.browse-timeline-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.browse-table { display: flex; flex-direction: column; }
.browse-row { display: grid; grid-template-columns: 90px 130px 110px 130px 110px 90px auto; gap: 10px; align-items: center; padding: 9px 4px; border-top: 1px solid var(--dcx-line, rgba(127,127,137,.22)); }
.browse-row:first-child { border-top: 0; }
.browse-row-head { padding: 4px 4px 6px; border-top: 0; border-bottom: 1px solid var(--dcx-line, rgba(127,127,137,.22)); font-size: 11px; letter-spacing: .08em; text-transform: uppercase; opacity: .55; }
.browse-cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.browse-expand { border: 0; background: none; color: var(--dcx-accent, #5b8cff); font: inherit; font-size: 12px; cursor: pointer; padding: 2px 4px; }
.browse-fields { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 8px 16px; padding: 8px 4px; }
.browse-field-item { display: inline-flex; gap: 6px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; opacity: .8; }
.browse-field-item code { opacity: .55; }
.browse-pager { display: flex; align-items: center; gap: 12px; justify-content: flex-end; padding-top: 6px; }
@media (max-width: 980px) {
  .browse-row { grid-template-columns: 90px 120px 100px 90px; }
  .browse-row .browse-cell:nth-child(5), .browse-row .browse-cell:nth-child(6) { display: none; }
  .browse-row-head { display: none; }
}
`
