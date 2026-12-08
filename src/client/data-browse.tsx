/**
 * 「数据浏览」面板：按契约 §3 的 QueryInput/QueryResult 查询事实，
 * 用原生 Canvas + 内联 SVG/HTML 渲染 K 线、折线、数据卡片、新闻时间线与明细表。
 * 不引入任何图表库；绘图上下文在测试/无 Canvas 环境下整体空安全跳过。
 *
 * 结构：
 * - core/queryContract.ts  契约形状（**唯一一份**，前端只 `import type`）
 * - browse/model.ts        绘图用纯函数 + `FactLike`（QueryFactView 的结构化子集）
 * - browse/charts.tsx      Canvas 绘图与三个图表组件
 * - browse/sections.tsx    筛选栏、序列卡片、时间线、明细表
 * - 本文件只保留查询状态与装配
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CANDLE_DOWN_COLOR, CANDLE_UP_COLOR, factTime, ohlcOf, seriesValue, type Candle, type FactLike, type SeriesGroup } from './browse/model.ts'
import { CandleChart } from './browse/charts.tsx'
import {
  FilterBar, FactTable, NewsTimeline, PAGE_SIZE, SeriesCard, DivergenceCard,
  type BrowseFilters, type DivergenceRow, type NewsRow, type TableRow,
} from './browse/sections.tsx'
// 只引类型：对账计算在宿主侧（/collector reconcile），client 不能 import core 的运行时值。
import type { ReconcileReport } from '../core/reconcile.ts'
import { getTranslate, type Translate } from './locales.ts'

// 绘图纯函数统一从 browse/model.ts 再导出，既有引用路径保持不变。
export {
  CANDLE_DOWN_COLOR, CANDLE_UP_COLOR, candleColor, candleTone, computeRange,
  fmtNumber, fmtShort, fmtTime, ohlcOf, pctChange, seriesValue, toFiniteNumber,
} from './browse/model.ts'
export type { Candle, SeriesGroup, SeriesPoint } from './browse/model.ts'

// ---- 契约形状（docs/v2-接口契约.md §3）--------------------------------------
//
// 从 core/queryContract.ts 引用**唯一一份**定义，不再在这里手抄。
// 手抄副本已经漂移过三处：category 退化成 string、filters 退化成 Record、source 整个缺失。
// `import type` 在构建时被擦除，不会把 Node 依赖带进浏览器 bundle。
import type { QueryResult } from '../core/queryContract.ts'
export type { QueryFactView, QueryPath, QueryQuality, QueryResult } from '../core/queryContract.ts'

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
  /**
   * 下钻入口带的预设条件。
   *
   * 为什么不复用 BrowseFilters：面板只知道「来源 id 和类别」，
   * 不知道「看几天、看多少条」。硬塞一个完整的 BrowseFilters 进来，
   * 面板就得复制一份默认值常量 —— 而那份常量一改两边就不同步。
   * 只在首次挂载时生效（useState 惰性初始化），用户随后改筛选不会被父组件重渲染打回。
   */
  preset?: { sourceId?: string; category?: string; symbol?: string; days?: number }
  /** 顶部提示条：告诉用户「你现在看的是这一个来源」，并给一个「看全部」的出口。 */
  scopeLabel?: string
  onClearScope?: () => void
}

interface BrowseSource {
  sourceId: string
  label: string
  category: string
  /** 该来源最新事实的观测时间；空状态时用来判断「有数据但在窗口外」。 */
  latestObservedAt?: string
}

interface OverviewLike {
  status: { sources: BrowseSource[] }
}

// ---- 主组件 -----------------------------------------------------------------

export function DataBrowse(props: DataBrowseProps) {
  const t = props.t ?? getTranslate()
  const rpc = props.rpc

  const [filters, setFilters] = useState<BrowseFilters>(() => ({
    category: props.preset?.category ?? '',
    symbol: props.preset?.symbol ?? '',
    source: props.preset?.sourceId ?? '',
    days: props.preset?.days ?? 7,
    limit: 100,
  }))
  const [result, setResult] = useState<QueryResult | null>(null)
  /** 跨源对账结果：由宿主侧 `/collector reconcile` 算好回传（client 不引 core 运行时值）。 */
  const [reconcile, setReconcile] = useState<ReconcileReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [sources, setSources] = useState<BrowseSource[]>([])
  /**
   * 对账阈值（%）：用户选中后会话内保持，切筛选重查也沿用，不回到 1。
   * ref 是给 `runQuery` 读最新值的 —— 把 thresholdPct 列进 runQuery 的依赖，
   * 每次拖动阈值都会触发整次事实查询（表格/K 线全部重拉），而这里只需要重算对账。
   */
  const [thresholdPct, setThresholdPct] = useState(1)
  const thresholdRef = useRef(1)
  /**
   * 本次事实查询实际使用的 payload（from/to 是查询那一刻算出来的）。
   * 改阈值时必须原样复用：若在回调里重新算时间窗口，对账范围会随秒级时间漂移，
   * 与屏幕上那张表格对不上。
   */
  const lastPayloadRef = useRef<Record<string, unknown> | null>(null)
  const alive = useRef(true)
  // 查询序号：filters 一变就自动重查，旧请求晚返回时用序号丢弃过期结果，
  // 避免「筛选栏是 B、图表却被后到的 A 覆盖」的竞态。
  const querySeq = useRef(0)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  // 来源下拉复用 overview 的 status.sources（含未启用的）；拿不到就退化成只显示「全部」，
  // 不阻断查询 —— 这是辅助筛选项，不是查询的前置条件。
  useEffect(() => {
    if (!rpc) return
    let alive2 = true
    void (async () => {
      try {
        const res = await rpc.call<OverviewLike>('/collector', 'overview', { limit: 1 })
        if (!alive2 || res?.ok !== true) return
        setSources(res.value?.status.sources ?? [])
      } catch {
        // 下拉拿不到来源清单时保留「全部来源」一项即可。
      }
    })()
    return () => { alive2 = false }
  }, [rpc])

  /**
   * 发一次对账请求。`seq` 是发起时的事实查询序号：阈值变更复用当前序号，
   * 因此「筛选已切走但旧对账晚到」仍会被 `seq !== querySeq.current` 挡掉。
   * 阈值显式放进 payload —— 不依赖服务端默认值，切换档位才可预测、可测。
   */
  const loadReconcile = useCallback(async (
    payload: Record<string, unknown>,
    seq: number,
    threshold: number,
  ): Promise<void> => {
    if (!rpc) return
    try {
      const report = await rpc.call<ReconcileReport>('/collector', 'reconcile', { ...payload, thresholdPct: threshold })
      if (!alive.current || seq !== querySeq.current) return
      setReconcile(report?.ok === true ? report.value ?? null : null)
    } catch {
      // 对账是增强信息：失败就不显示这张卡，不影响主查询结果。
      if (alive.current && seq === querySeq.current) setReconcile(null)
    }
  }, [rpc])

  const runQuery = useCallback(async (): Promise<void> => {
    if (!rpc) {
      setError(`${t('browse.error')}：${t('dash.loading')}`)
      return
    }
    const seq = ++querySeq.current
    setLoading(true)
    setError(null)
    setReconcile(null)

    const to = new Date()
    const from = new Date(to.getTime() - filters.days * 86_400_000)
    const payload: Record<string, unknown> = {
      from: from.toISOString(),
      to: to.toISOString(),
      limit: filters.limit,
      order: 'desc',
    }
    if (filters.category) payload.category = filters.category
    const symbolTrim = filters.symbol.trim()
    if (symbolTrim) payload.symbol = symbolTrim
    const sourceTrim = filters.source.trim()
    if (sourceTrim) payload.source = sourceTrim

    // 先记下 payload 再发请求：即便查询在途时用户改阈值，重算对账用的也是这一份窗口。
    lastPayloadRef.current = payload

    try {
      const res = await rpc.call<QueryResult>('/collector', 'query', payload)
      // 过期结果直接丢：只允许最新一次查询写结果、翻页与展开状态。
      if (!alive.current || seq !== querySeq.current) return
      if (!res || res.ok !== true) {
        throw new Error(res?.error?.message ?? 'RPC failed')
      }
      setResult(res.value ?? null)
      setPage(0)
      setExpanded({})
      // 跨源对账：与主查询共用同一套筛选条件（服务端复用 queryInput 解析），
      // 但走独立路由 —— `QueryResult` 有「不得多带键」的契约守卫，不能塞进返回值。
      // 只有一个来源时不可能有跨源分歧，直接跳过这次查询。
      if ((res.value?.quality.sources.length ?? 0) > 1) {
        void loadReconcile(payload, seq, thresholdRef.current)
      }
    } catch (cause) {
      if (!alive.current || seq !== querySeq.current) return
      setError(`${t('browse.error')}：${(cause as Error).message}`)
    } finally {
      // 只有最新请求能关 loading；旧请求返回不得提前结束加载态。
      if (alive.current && seq === querySeq.current) setLoading(false)
    }
  }, [rpc, filters, t, loadReconcile])

  useEffect(() => {
    void runQuery()
  }, [runQuery])

  /**
   * 改阈值只重算对账：事实、K 线、series 全部沿用上一次查询结果。
   * 因此这里绝不能碰 filters / runQuery —— 组件重渲染就够了，数据不动。
   */
  const changeThreshold = useCallback((next: number) => {
    if (!Number.isFinite(next) || next <= 0) return
    thresholdRef.current = next
    setThresholdPct(next)
    const payload = lastPayloadRef.current
    if (payload) void loadReconcile(payload, querySeq.current, next)
  }, [loadReconcile])

  const facts = result?.facts ?? []

  /**
   * 空状态区分「真的没有」和「有数据但在时间窗外」。
   * 依据来自 overview 的 latestObservedAt（status 已有字段，不发新请求）。
   *
   * 只在「按来源看、且没有额外标的筛选」时提示：latestObservedAt 是来源级的，
   * 若用户还筛了 symbol，来源有数据不代表该标的有数据，此时提示会把「这个标的从未采到」
   * 误说成「只是时间窗太小」。宁可少提示，也不能给错归因。
   */
  const outsideWindow = (() => {
    if (!filters.source || filters.symbol.trim() || !result) return undefined
    const entry = sources.find(item => item.sourceId === filters.source)
    if (!entry?.latestObservedAt) return undefined
    const at = Date.parse(entry.latestObservedAt)
    const from = Date.parse(result.filters.from ?? '')
    if (!Number.isFinite(at) || !Number.isFinite(from) || at >= from) return undefined
    return entry.latestObservedAt
  })()

  // 一个标的一根 K 线序列。不同标的的价格量级差几个数量级（BTC 五万级、个股十几块），
  // 混在同一个坐标系里会把小值全压成一条线，所以按 symbol + sourceId 分组，各自成图。
  const candleSeries = useMemo(() => {
    const map = new Map<string, { key: string; label: string; unit?: string; candles: Candle[] }>()
    for (const fact of facts) {
      const ohlc = ohlcOf(fact as FactLike)
      if (!ohlc) continue
      const key = `${fact.symbol ?? ''}|${fact.sourceId}`
      const existing = map.get(key)
      const candle: Candle = { time: factTime(fact as FactLike) || fact.period || '', ...ohlc }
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
      const value = seriesValue(fact as FactLike)
      if (value === null) continue
      const key = fact.symbol || fact.category || fact.sourceId
      const existing = map.get(key)
      const point = { time: factTime(fact as FactLike), value }
      if (existing) existing.points.push(point)
      else map.set(key, { key, label: fact.symbol ?? fact.category, unit: fact.unit, points: [point] })
    }
    for (const group of map.values()) {
      group.points.sort((a, b) => a.time.localeCompare(b.time))
    }
    return [...map.values()]
  }, [facts])

  /**
   * 分歧行：只把「超过阈值」的组摊到界面上。
   * 一致的分组不占版面 —— 用户要看的是「哪几条对不上」，而不是把对得上的也念一遍。
   *
   * 上限 8 行：一条查询最多 1000 条事实，若全表分歧，卡片会撑满整屏。
   * 被截掉的行数由 summarise 的 divergentCount 如实告知，不会静默丢失。
   */
  const divergenceRows: DivergenceRow[] = useMemo(() => {
    if (!reconcile) return []
    return reconcile.groups
      .filter(group => group.divergent)
      .slice(0, 8)
      .map(group => ({
        key: `${group.symbol}\u0000${group.category}\u0000${group.period}`,
        label: group.symbol || group.category,
        category: group.category,
        period: group.period,
        spreadPct: group.spreadPct,
        observations: group.observations.map(item => ({ sourceId: item.sourceId, value: item.value })),
      }))
  }, [reconcile])

  const news: NewsRow[] = useMemo(() => {
    const rows = facts.filter(fact => fact.category === 'news' || typeof fact.fields.title === 'string')
    return rows
      .slice()
      .sort((a, b) => {
        const at = a.publishedAt ?? a.observedAt ?? ''
        const bt = b.publishedAt ?? b.observedAt ?? ''
        return bt.localeCompare(at)
      })
      .map(fact => ({
        id: fact.factId,
        title: String(fact.fields.title ?? fact.fields.summary ?? fact.naturalKey),
        media: String(fact.fields.mediaName ?? fact.sourceId),
        time: fact.publishedAt ?? fact.observedAt,
      }))
  }, [facts])

  const tableRows: TableRow[] = useMemo(
    () => facts.map(fact => ({
      factId: fact.factId,
      category: fact.category,
      sourceId: fact.sourceId,
      symbol: fact.symbol,
      observedAt: fact.observedAt,
      period: fact.period,
      qualityStatus: fact.quality?.status ?? 'ok',
      fields: fact.fields,
    })),
    [facts],
  )

  const pageCount = Math.max(1, Math.ceil(tableRows.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const pageRows = tableRows.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  const toggleExpand = (factId: string) => {
    setExpanded(prev => ({ ...prev, [factId]: !prev[factId] }))
  }

  const patchFilters = (patch: Partial<BrowseFilters>) => {
    setFilters(prev => ({ ...prev, ...patch }))
  }

  return (
    <div className="browse-root">
      <div className="browse-head">
        <h2>{t('browse.title')}</h2>
        <p className="dcx-muted">{t('browse.subtitle')}</p>
      </div>
      <FilterBar
        t={t}
        value={filters}
        sources={sources}
        loading={loading}
        onChange={patchFilters}
        onSubmit={() => { void runQuery() }}
      />

      {error && <p className="dcx-banner dcx-banner-bad" role="alert">{error}</p>}
      {loading && !result && <p className="dcx-muted">{t('browse.loading')}</p>}

      {result && !loading && facts.length === 0 && (
        <div className="browse-empty">
          <p className="dcx-muted">
            {filters.source
              ? t('browse.emptyForSource', { s: filters.source, d: filters.days })
              : t('browse.empty')}
          </p>
          {outsideWindow && (
            <p className="dcx-warn-text" role="status">
              {t('browse.emptyOutsideWindow', { s: filters.source, at: outsideWindow, d: filters.days })}
            </p>
          )}
        </div>
      )}

      {result && facts.length > 0 && (
        <>
          <div className="browse-summary">
            <span>{t('browse.summary.total')}：{result.total}</span>
            <span>{t('browse.summary.returned')}：{result.returned}</span>
            {result.truncated && <span className="browse-truncated">{t('browse.summary.truncated')}</span>}
            <span>{t('quality.ok')} {result.quality?.ok ?? 0}</span>
            <span className="browse-suspicious-inline">{t('quality.suspicious')} {result.quality?.suspicious ?? 0}</span>
            {/*
              查询路径提示。只有回退到扫目录时才显示 —— 走索引是常态，不必占位。
              显示它的理由：索引有四条退化路径（文件不存在/落后/损坏行过多/无有效行），
              任意一条触发查询都**正常返回正确结果**，只慢 18 倍。不显示的话，
              用户只会觉得「插件越来越慢」，而这恰恰是最难归因的一类问题。
            */}
            {result.source === 'scan' && (
              <span className="browse-degraded" title={t('browse.summary.degradedHint')}>
                {t('browse.summary.degraded')}
              </span>
            )}
          </div>

          {reconcile && (
            <DivergenceCard
              t={t}
              rows={divergenceRows}
              compared={reconcile.compared}
              divergentCount={reconcile.divergentCount}
              // 文案口径跟报告走、下拉跟用户选择走：切换在途期两者不同是事实，
              // 硬凑成一个值就会让「偏差超过 5%」去描述按 1% 算出来的数据。
              thresholdPct={reconcile.thresholdPct}
              selectedThreshold={thresholdPct}
              onThresholdChange={changeThreshold}
            />
          )}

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

          {groups.map(group => <SeriesCard key={group.key} t={t} group={group} />)}

          <NewsTimeline t={t} rows={news} />

          <FactTable
            t={t}
            rows={pageRows}
            total={tableRows.length}
            page={safePage}
            pageCount={pageCount}
            expanded={expanded}
            onToggle={toggleExpand}
            onPage={setPage}
          />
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
.browse-empty { display: flex; flex-direction: column; gap: 4px; }
.browse-empty p { margin: 0; }
.browse-truncated { color: var(--dcx-warn, #d59a35); }
.browse-degraded { color: var(--dcx-warn, #d59a35); cursor: help; }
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
.browse-reconcile-rows { display: flex; flex-direction: column; gap: 6px; }
.browse-reconcile-row { display: grid; grid-template-columns: 1fr 2fr auto; gap: 10px; align-items: center; padding: 6px 8px; border-radius: 8px; background: rgba(224,91,91,.07); }
.browse-reconcile-period { font-size: 12px; opacity: .8; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.browse-reconcile-values { display: flex; gap: 12px; flex-wrap: wrap; }
.browse-reconcile-source { display: inline-flex; align-items: baseline; gap: 4px; font-size: 12px; }
.browse-reconcile-source em { font-style: normal; opacity: .6; }
.browse-reconcile-spread { font-size: 12px; color: var(--dcx-bad, #e05b5b); text-align: right; }
.browse-reconcile-bad { font-size: 12px; color: var(--dcx-bad, #e05b5b); }
.browse-reconcile-ok { font-size: 12px; color: var(--dcx-ok, #2fa36b); }
.browse-reconcile-meta { display: inline-flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.browse-reconcile-threshold { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; opacity: .85; }
.browse-reconcile-threshold select { padding: 3px 6px; border-radius: 8px; border: 1px solid var(--dcx-line, rgba(127,127,137,.22)); background: transparent; color: inherit; font: inherit; font-size: 12px; }
@media (max-width: 980px) {
  .browse-row { grid-template-columns: 90px 120px 100px 90px; }
  .browse-row .browse-cell:nth-child(5), .browse-row .browse-cell:nth-child(6) { display: none; }
  .browse-row-head { display: none; }
}
`
