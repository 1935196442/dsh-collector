/**
 * 数据浏览的子区块：筛选栏、序列卡片、新闻时间线、明细表+分页。
 * 只负责渲染给定的数据，查询与状态留在 DataBrowse 里。
 */

import { CANDLE_DOWN_COLOR, CANDLE_UP_COLOR, fmtNumber, fmtTime, pctChange, type SeriesGroup } from './model.ts'
import { LineChart, Sparkline } from './charts.tsx'
import type { Translate } from '../locales.ts'

export const CATEGORIES = ['market', 'news', 'macro', 'holdings', 'derivatives'] as const
export const DAY_OPTIONS = [1, 7, 30, 90]
export const LIMIT_OPTIONS = [50, 100, 200, 500]
export const PAGE_SIZE = 20

export interface BrowseFilters {
  category: string
  symbol: string
  source: string
  days: number
  limit: number
}

export function FilterBar(props: {
  t: Translate
  value: BrowseFilters
  sources: { sourceId: string; label: string }[]
  loading: boolean
  onChange: (patch: Partial<BrowseFilters>) => void
  onSubmit: () => void
}) {
  const { t, value, sources, loading, onChange, onSubmit } = props
  return (
    <div className="browse-filters">
      <label className="browse-field">
        <span>{t('browse.filter.category')}</span>
        <select value={value.category} onChange={event => onChange({ category: event.target.value })}>
          <option value="">{t('browse.category.all')}</option>
          {CATEGORIES.map(item => (
            <option key={item} value={item}>{t(`browse.category.${item}`)}</option>
          ))}
        </select>
      </label>
      <label className="browse-field">
        <span>{t('browse.filter.symbol')}</span>
        <input value={value.symbol} placeholder="BTCUSDT" onChange={event => onChange({ symbol: event.target.value })} />
      </label>
      <label className="browse-field" title={t('browse.filter.source.hint')}>
        <span>{t('browse.filter.source')}</span>
        <select value={value.source} onChange={event => onChange({ source: event.target.value })}>
          <option value="">{t('browse.source.all')}</option>
          {sources.map(item => (
            <option key={item.sourceId} value={item.sourceId}>{item.label}</option>
          ))}
        </select>
      </label>
      <label className="browse-field">
        <span>{t('browse.filter.days')}</span>
        <select value={value.days} onChange={event => onChange({ days: Number(event.target.value) })}>
          {DAY_OPTIONS.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      <label className="browse-field">
        <span>{t('browse.filter.limit')}</span>
        <select value={value.limit} onChange={event => onChange({ limit: Number(event.target.value) })}>
          {LIMIT_OPTIONS.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      <button className="dcx-btn dcx-btn-primary" type="button" disabled={loading} onClick={onSubmit}>
        {loading ? t('browse.loading') : t('browse.query')}
      </button>
    </div>
  )
}

export function SeriesCard(props: { t: Translate; group: SeriesGroup }) {
  const { t, group } = props
  const points = group.points
  const latest = points[points.length - 1]?.value ?? null
  const prev = points.length > 1 ? points[points.length - 2]?.value ?? null : null
  const change = pctChange(latest, prev)
  const changeTone = change === null ? 'flat' : change >= 0 ? 'up' : 'down'
  const lineColor = changeTone === 'up'
    ? CANDLE_UP_COLOR
    : changeTone === 'down' ? CANDLE_DOWN_COLOR : 'rgba(127,127,137,.7)'

  return (
    <section className="browse-card">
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
}

export interface DivergenceRow {
  key: string
  /** 标的；界面用它区分不同 symbol 的同周期分歧。 */
  label: string
  category: string
  period: string
  spreadPct: number
  observations: { sourceId: string; value: number }[]
}

/**
 * 对账阈值可选项（%）。
 * 0.5 用来抓「同一口径的取整差异」，10 只留明显错价 —— 中间的档位覆盖常见数据源的报价间隔。
 */
const THRESHOLD_OPTIONS = [0.5, 1, 2, 5, 10]

export function DivergenceCard(props: {
  t: Translate
  rows: DivergenceRow[]
  compared: number
  divergentCount: number
  /** 报告自己的阈值：文案里的 {p} 只能用它，否则新档位配旧数据会自相矛盾。 */
  thresholdPct: number
  /**
   * 用户刚选中的档位（可能还没有对应报告）。
   * 只驱动下拉的显示，避免「改了档位但下拉不动」，也不许污染文案口径。
   */
  selectedThreshold?: number
  /**
   * 改阈值只管重新对账，不能让父组件重查事实：这条回调只上抛数值，
   * 发请求的守卫（复用上一次 payload）留在 DataBrowse 里。
   */
  onThresholdChange?: (next: number) => void
}) {
  const { t, rows, compared, divergentCount, thresholdPct, selectedThreshold, onThresholdChange } = props
  // 只有一个来源时 compared=0，说明本次结果里根本没有可对账的多源数据，不占版面。
  if (compared === 0) return null
  // rows 只带前 N 条（满屏风险），头部计数仍是全量 —— 差额必须自己说出来，
  // 否则用户会以为「一共就这几条分歧」。
  const hidden = divergentCount - rows.length
  const selected = selectedThreshold ?? thresholdPct
  // 服务端可能带着列表外的阈值回来（旧报告 / 配置改过），补一条当前值，
  // 否则下拉会落到空选项上，用户反而看不到自己正在用哪个口径。
  const options = THRESHOLD_OPTIONS.includes(selected)
    ? THRESHOLD_OPTIONS
    : [...THRESHOLD_OPTIONS, selected].sort((a, b) => a - b)
  return (
    <section className="browse-card browse-reconcile">
      <div className="browse-card-head">
        <h2>{t('browse.reconcile.title')}</h2>
        <div className="browse-reconcile-meta">
          <span className={divergentCount > 0 ? 'browse-reconcile-bad' : 'browse-reconcile-ok'}>
            {divergentCount > 0
              ? t('browse.reconcile.divergent', { n: divergentCount, c: compared, p: thresholdPct })
              : t('browse.reconcile.ok', { c: compared, p: thresholdPct })}
          </span>
          <label className="browse-reconcile-threshold">
            <span>{t('browse.reconcile.threshold')}</span>
            <select
              className="browse-reconcile-threshold-select"
              value={String(selected)}
              disabled={!onThresholdChange}
              onChange={event => onThresholdChange?.(Number(event.target.value))}
            >
              {options.map(value => <option key={value} value={String(value)}>{value}%</option>)}
            </select>
          </label>
        </div>
      </div>
      {rows.length > 0 && (
        <div className="browse-reconcile-rows">
          {rows.map(row => (
            <div className="browse-reconcile-row browse-reconcile-row-bad" key={row.key}>
              <span className="dcx-mono browse-reconcile-period" title={`${row.category} · ${row.period}`}>
                {row.label ? `${row.label} · ` : ''}{row.period}
              </span>
              <span className="browse-reconcile-values">
                {row.observations.map(observation => (
                  <span className="browse-reconcile-source" key={observation.sourceId}>
                    <em>{observation.sourceId}</em>
                    <b className="dcx-mono">{fmtNumber(observation.value)}</b>
                  </span>
                ))}
              </span>
              <span className="dcx-mono browse-reconcile-spread">{row.spreadPct.toFixed(2)}%</span>
            </div>
          ))}
          {hidden > 0 && <p className="dcx-muted">{t('browse.reconcile.more', { n: hidden })}</p>}
        </div>
      )}
    </section>
  )
}

export interface NewsRow {
  id: string
  title: string
  media: string
  time?: string
}

export function NewsTimeline(props: { t: Translate; rows: NewsRow[] }) {
  const { t, rows } = props
  if (rows.length === 0) return null
  return (
    <section className="browse-card">
      <div className="browse-card-head"><h2>{t('browse.timeline')}</h2></div>
      <ol className="browse-timeline">
        {rows.map(row => (
          <li className="browse-timeline-item" key={row.id}>
            <span className="browse-timeline-dot" />
            <div className="browse-timeline-main">
              <span className="browse-timeline-title" title={row.title}>{row.title}</span>
              <span className="browse-timeline-meta">
                <span className="dcx-mono">{fmtTime(row.time)}</span>
                <span className="dcx-tag">{row.media}</span>
              </span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}

export interface TableRow {
  factId: string
  category: string
  sourceId: string
  symbol?: string
  observedAt?: string
  period?: string
  qualityStatus: 'ok' | 'suspicious'
  fields: Record<string, unknown>
}

export function FactTable(props: {
  t: Translate
  rows: TableRow[]
  total: number
  page: number
  pageCount: number
  expanded: Record<string, boolean>
  onToggle: (factId: string) => void
  onPage: (page: number) => void
}) {
  const { t, rows, total, page, pageCount, expanded, onToggle, onPage } = props
  return (
    <section className="browse-card">
      <div className="browse-card-head">
        <h2>{t('browse.table')}</h2>
        <span className="dcx-muted">{total}</span>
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
        {rows.map(row => {
          const suspicious = row.qualityStatus === 'suspicious'
          const isOpen = !!expanded[row.factId]
          return (
            <div className="browse-row" key={row.factId}>
              <div className="browse-cell"><span className="dcx-tag">{row.category}</span></div>
              <div className="browse-cell"><span className="dcx-mono">{row.sourceId}</span></div>
              <div className="browse-cell"><span className="dcx-mono">{row.symbol ?? '—'}</span></div>
              <div className="browse-cell"><span className="dcx-mono">{fmtTime(row.observedAt)}</span></div>
              <div className="browse-cell"><span className="dcx-mono">{row.period ?? '—'}</span></div>
              <div className="browse-cell">
                <span className={`dcx-badge ${suspicious ? 'dcx-bad' : 'dcx-ok'}`} data-quality={row.qualityStatus}>
                  {t(`quality.${row.qualityStatus}`)}
                </span>
              </div>
              <button className="browse-expand" type="button" onClick={() => onToggle(row.factId)}>
                {isOpen ? t('browse.table.collapse') : t('browse.table.expand')}
              </button>
              {isOpen && (
                <div className="browse-fields">
                  {Object.entries(row.fields).map(([key, value]) => (
                    <span className="browse-field-item" key={key}>
                      <code>{key}</code><span>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</span>
                    </span>
                  ))}
                  {Object.keys(row.fields).length === 0 && <span className="dcx-muted">{t('browse.noSeries')}</span>}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className="browse-pager">
        <button type="button" className="dcx-btn dcx-btn-sm" disabled={page <= 0} onClick={() => onPage(page - 1)}>
          {t('browse.table.prev')}
        </button>
        <span className="dcx-muted">{t('browse.table.page', { page: page + 1, pages: pageCount })}</span>
        <button type="button" className="dcx-btn dcx-btn-sm" disabled={page >= pageCount - 1} onClick={() => onPage(page + 1)}>
          {t('browse.table.next')}
        </button>
      </div>
    </section>
  )
}
