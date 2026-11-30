/**
 * 采集台：常驻主面板 + 左侧栏入口。
 * 数据只走 Host 的 /collector RPC；页面不发网络请求，也不接触文件系统。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { getTranslate, type Translate } from './locales.ts'
import { DataBrowse } from './data-browse.tsx'

interface RpcResult<T> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string }
}

interface Rpc {
  call<T = unknown>(channel: string, method: string, payload?: unknown): Promise<RpcResult<T>>
}

interface SourceStatus {
  sourceId: string
  label: string
  category: string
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
  credential?: { ref: string; configured: boolean; source?: string }
}

interface StatusReport {
  generatedAt: string
  contractVersion: string
  enabled: boolean
  intervalMinutes: number
  dataDir: string
  sources: SourceStatus[]
  recentExecutions: { execId: string; trigger: string; status: string; startedAt: string; finishedAt?: string }[]
  storage: { archiveFiles: number; archiveBytes: number; facts: number; revisions: number }
}

interface ArchiveMeta {
  archiveId: string
  sourceId: string
  category: string
  fetchedAt: string
  bytes: number
  httpStatus?: number
}

interface ExecutionRecord {
  execId: string
  trigger: string
  status: string
  startedAt: string
  finishedAt?: string
  counts: { written: number; rejected: number; suspicious: number; archived: number; parsed: number; failed: number }
  errors?: { code: string; message: string; sourceId?: string }[]
}

interface Overview {
  status: StatusReport
  archives: ArchiveMeta[]
  executions: ExecutionRecord[]
  ui: { version: string; dataDir: string }
}

interface SelfcheckReport {
  ok: boolean
  mode: string
  checkedAt: string
  checks: { id: string; status: 'pass' | 'warn' | 'fail'; detail: string }[]
}

export interface DashboardProps {
  rpc?: Rpc
  t?: Translate
  /** 预览/测试用：预置一份快照，避免首帧只有加载态。 */
  initial?: Overview
}

const CATEGORY: Record<string, string> = {
  market: '行情',
  news: '新闻',
  macro: '宏观',
  holdings: '持仓',
  derivatives: '衍生品',
}

const HEALTH_TONE: Record<SourceStatus['health'], string> = {
  ok: 'ok',
  degraded: 'warn',
  failing: 'bad',
  unknown: 'muted',
  paused: 'muted',
}

const EXEC_TONE: Record<string, string> = {
  success: 'ok',
  partial: 'warn',
  failed: 'bad',
  cancelled: 'muted',
  running: 'accent',
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
}

function fmtTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function shortId(value: string, head = 12, tail = 6): string {
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

export function CollectorIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <ellipse cx="8" cy="4" rx="5.2" ry="2.2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.8 4v3.2c0 1.2 2.3 2.2 5.2 2.2s5.2-1 5.2-2.2V4" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.8 7.2v3.2c0 1.2 2.3 2.2 5.2 2.2s5.2-1 5.2-2.2V7.2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M11.4 11.6 13 13.2l2-2.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function CollectorDashboard(props: DashboardProps) {
  const t = props.t ?? getTranslate()
  const rpc = props.rpc

  const [data, setData] = useState<Overview | null>(props.initial ?? null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(!props.initial)
  const [busy, setBusy] = useState<string | null>(null)
  const [days, setDays] = useState(1)
  const [checks, setChecks] = useState<SelfcheckReport | null>(null)
  const [tab, setTab] = useState<'collect' | 'browse'>('collect')
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const call = useCallback(async <T,>(method: string, payload?: unknown): Promise<T> => {
    if (!rpc) throw new Error('connection unavailable')
    const result = await rpc.call<T>('/collector', method, payload)
    if (!result || result.ok !== true) throw new Error(result?.error?.message ?? 'RPC failed')
    return result.value as T
  }, [rpc])

  const load = useCallback(async (quiet = false): Promise<void> => {
    if (!quiet) setLoading(true)
    try {
      const next = await call<Overview>('overview', { limit: 20 })
      if (!alive.current) return
      setData(next)
      setError(null)
    } catch (cause) {
      if (!alive.current) return
      setError(`${t('error.load')}：${(cause as Error).message}`)
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [call, t])

  useEffect(() => {
    void load()
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void load(true)
    }, 20_000)
    return () => clearInterval(timer)
  }, [load])

  const act = async (kind: string, task: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(kind)
    setNotice(null)
    setError(null)
    try {
      await task()
    } catch (cause) {
      if (alive.current) setError(`${t(`error.${kind}`)}：${(cause as Error).message}`)
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const runAll = (): Promise<void> => act('run', async () => {
    const bounded = Math.max(1, Math.min(365, Math.round(days || 1)))
    const result = await call<ExecutionRecord>('run', { days: bounded })
    await load(true)
    if (alive.current) {
      setNotice(t('notice.runDone', { n: result.counts.written, r: result.counts.rejected }))
    }
  })

  const runSource = (sourceId: string): Promise<void> => act('run', async () => {
    const bounded = Math.max(1, Math.min(365, Math.round(days || 1)))
    const result = await call<ExecutionRecord>('run', { source: sourceId, days: bounded })
    await load(true)
    if (alive.current) {
      setNotice(t('notice.runDone', { n: result.counts.written, r: result.counts.rejected }))
    }
  })

  const replay = (archiveId: string): Promise<void> => act('replay', async () => {
    if (typeof window !== 'undefined' && !window.confirm(t('confirm.replay'))) return
    const result = await call<ExecutionRecord>('replay', { archiveId })
    await load(true)
    if (alive.current) {
      setNotice(t('notice.replayDone', { n: result.counts.written, r: result.counts.rejected }))
    }
  })

  const selfcheck = (deep: boolean): Promise<void> => act('selfcheck', async () => {
    const report = await call<SelfcheckReport>('selfcheck', { deep })
    if (alive.current) setChecks(report)
  })

  const status = data?.status
  const sources = status?.sources ?? []
  const healthy = sources.filter(source => source.health === 'ok').length
  const enabledSources = sources.filter(source => source.enabled).length
  const lastRun = data?.executions?.[0]

  return (
    <div className="dcx-page">
      <header className="dcx-hero">
        <div className="dcx-hero-text">
          <span className="dcx-eyebrow">COLLECTOR</span>
          <h1 className="dcx-title">{t('dash.title')}</h1>
          <p className="dcx-sub">{t('dash.subtitle')}</p>
        </div>
        <div className="dcx-hero-actions">
          <span className={`dcx-chip ${status?.enabled ? 'dcx-chip-on' : 'dcx-chip-off'}`}>
            {status?.enabled ? t('dash.enabled') : t('dash.paused')}
          </span>
          <label className="dcx-days">
            <span>{t('dash.backfill')}</span>
            <input
              type="number"
              min={1}
              max={365}
              value={days}
              disabled={busy !== null}
              onChange={(event) => setDays(Number(event.target.value))}
            />
          </label>
          <button className="dcx-btn" type="button" disabled={busy !== null} onClick={() => { void load() }}>
            {t('dash.refresh')}
          </button>
          <button
            className="dcx-btn dcx-btn-primary"
            type="button"
            disabled={busy !== null || status?.enabled === false}
            onClick={() => { void runAll() }}
          >
            {busy === 'run' ? t('dash.running') : t('dash.runAll')}
          </button>
        </div>
      </header>

      <nav className="dcx-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'collect'}
          className={`dcx-tab ${tab === 'collect' ? 'dcx-tab-on' : ''}`}
          onClick={() => setTab('collect')}
        >
          {t('browse.tab.collect')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'browse'}
          className={`dcx-tab ${tab === 'browse' ? 'dcx-tab-on' : ''}`}
          onClick={() => setTab('browse')}
        >
          {t('browse.tab.browse')}
        </button>
      </nav>

      {tab === 'collect' && (
      <>
      {error && <p className="dcx-banner dcx-banner-bad" role="alert">{error}</p>}
      {notice && <p className="dcx-banner dcx-banner-ok">{notice}</p>}
      {status?.enabled === false && <p className="dcx-banner dcx-banner-hint">{t('dash.configHint')}</p>}

      {loading && !data && <p className="dcx-muted">{t('dash.loading')}</p>}

      {data && status && (
        <>
          <section className="dcx-kpis">
            <div className="dcx-kpi">
              <span className="dcx-kpi-label">{t('kpi.sources')}</span>
              <strong className="dcx-kpi-value">{healthy}<em>/{sources.length}</em></strong>
              <span className="dcx-kpi-foot">{t('dash.enabledCount', { n: enabledSources })}</span>
            </div>
            <div className="dcx-kpi">
              <span className="dcx-kpi-label">{t('kpi.facts')}</span>
              <strong className="dcx-kpi-value">{status.storage.facts}</strong>
              <span className="dcx-kpi-foot">{t('kpi.revisionsValue', { n: status.storage.revisions })}</span>
            </div>
            <div className="dcx-kpi">
              <span className="dcx-kpi-label">{t('kpi.archive')}</span>
              <strong className="dcx-kpi-value">{status.storage.archiveFiles}</strong>
              <span className="dcx-kpi-foot">{fmtBytes(status.storage.archiveBytes)}</span>
            </div>
            <div className="dcx-kpi">
              <span className="dcx-kpi-label">{t('kpi.lastRun')}</span>
              <strong className="dcx-kpi-value dcx-kpi-small">
                {lastRun ? t(`exec.${lastRun.status}`) : t('dash.empty')}
              </strong>
              <span className="dcx-kpi-foot">{fmtTime(lastRun?.startedAt)}</span>
            </div>
          </section>

          <div className="dcx-grid">
            <section className="dcx-card dcx-card-wide">
              <div className="dcx-card-head">
                <h2>{t('kpi.sources')}</h2>
                <span className="dcx-muted">{status.intervalMinutes > 0 ? t('dash.everyMinutes', { n: status.intervalMinutes }) : t('dash.manualOnly')}</span>
              </div>
              {sources.length === 0 && <p className="dcx-muted">{t('sources.none')}</p>}
              <div className="dcx-table">
                {sources.length > 0 && (
                  <div className="dcx-row dcx-row-head">
                    <div className="dcx-cell">{t('col.source')}</div>
                    <div className="dcx-cell">{t('col.category')}</div>
                    <div className="dcx-cell">{t('col.health')}</div>
                    <div className="dcx-cell">{t('col.latest')}</div>
                    <div className="dcx-cell dcx-cell-action">{t('col.action')}</div>
                  </div>
                )}
                {sources.map(source => (
                  <div className="dcx-row" key={source.sourceId}>
                    <div className="dcx-cell dcx-cell-name">
                      <span className="dcx-name">{source.label}</span>
                      <span className="dcx-mono">{source.sourceId}</span>
                      {source.gapHint && <span className="dcx-hintline">{source.gapHint}</span>}
                      {source.lastError && (
                        <span className="dcx-hintline dcx-hintline-bad">
                          {source.lastError.code} · {source.lastError.message}
                        </span>
                      )}
                    </div>
                    <div className="dcx-cell">
                      <span className="dcx-tag">{CATEGORY[source.category] ?? source.category}</span>
                      <span className="dcx-mono">{source.kind}</span>
                    </div>
                    <div className="dcx-cell">
                      <span className={`dcx-badge dcx-${HEALTH_TONE[source.health]}`}>{t(`health.${source.health}`)}</span>
                      <span className="dcx-mono">
                        {source.consecutiveFailures > 0 ? t('dash.failures', { n: source.consecutiveFailures }) : t('dash.empty')}
                      </span>
                    </div>
                    <div className="dcx-cell">
                      <span className="dcx-mono">{fmtTime(source.latestObservedAt)}</span>
                      <span className="dcx-mono">
                        {source.latestAgeMinutes === undefined ? '' : t('dash.minutesAgo', { n: source.latestAgeMinutes })}
                      </span>
                    </div>
                    <div className="dcx-cell dcx-cell-action">
                      <button
                        className="dcx-btn dcx-btn-sm"
                        type="button"
                        disabled={busy !== null || !source.enabled}
                        onClick={() => { void runSource(source.sourceId) }}
                      >
                        {t('dash.run')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="dcx-card">
              <div className="dcx-card-head">
                <h2>{t('dash.executions')}</h2>
              </div>
              {(data.executions ?? []).length === 0 && <p className="dcx-muted">{t('dash.executionsEmpty')}</p>}
              <div className="dcx-list">
                {(data.executions ?? []).slice(0, 8).map(exec => (
                  <div className="dcx-list-row" key={exec.execId}>
                    <div className="dcx-list-main">
                      <span className={`dcx-dot dcx-${EXEC_TONE[exec.status] ?? 'muted'}`} />
                      <span className="dcx-list-title">{t(`trigger.${exec.trigger}`)} · {t(`exec.${exec.status}`)}</span>
                      <span className="dcx-mono">{fmtTime(exec.startedAt)}</span>
                    </div>
                    <div className="dcx-list-meta">
                      <span className="dcx-mono">{t('exec.written')} {exec.counts.written}</span>
                      <span className="dcx-mono">{t('exec.rejected')} {exec.counts.rejected}</span>
                    </div>
                    {(exec.errors ?? []).length > 0 && (
                      <span className="dcx-hintline dcx-hintline-bad">{exec.errors?.[0]?.message}</span>
                    )}
                  </div>
                ))}
              </div>
            </section>
          </div>

          <section className="dcx-card">
            <div className="dcx-card-head">
              <h2>{t('dash.archives')}</h2>
              <span className="dcx-muted">{data.archives.length}</span>
            </div>
            {data.archives.length === 0 && <p className="dcx-muted">{t('dash.archivesEmpty')}</p>}
            <div className="dcx-list">
              {data.archives.map(archive => (
                <div className="dcx-list-row" key={archive.archiveId}>
                  <div className="dcx-list-main">
                    <span className="dcx-mono dcx-strong">{shortId(archive.archiveId, 18, 8)}</span>
                    <span className="dcx-tag">{archive.sourceId}</span>
                    <span className="dcx-mono">{fmtTime(archive.fetchedAt)}</span>
                    <span className="dcx-mono">{fmtBytes(archive.bytes)}</span>
                  </div>
                  <button
                    className="dcx-btn dcx-btn-sm"
                    type="button"
                    disabled={busy !== null}
                    onClick={() => { void replay(archive.archiveId) }}
                  >
                    {t('archive.replay')}
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="dcx-card">
            <div className="dcx-card-head">
              <h2>{t('dash.selfcheck')}</h2>
              <div className="dcx-inline-actions">
                <button className="dcx-btn dcx-btn-sm" type="button" disabled={busy !== null} onClick={() => { void selfcheck(false) }}>
                  {t('selfcheck.quick')}
                </button>
                <button className="dcx-btn dcx-btn-sm" type="button" disabled={busy !== null} onClick={() => { void selfcheck(true) }}>
                  {t('selfcheck.deep')}
                </button>
              </div>
            </div>
            {busy === 'selfcheck' && <p className="dcx-muted">{t('dash.loading')}</p>}
            {checks && (
              <div className="dcx-checks">
                {checks.checks.map(check => (
                  <div className="dcx-check" key={check.id}>
                    <span className={`dcx-badge dcx-${check.status === 'pass' ? 'ok' : check.status === 'warn' ? 'warn' : 'bad'}`}>
                      {t(`selfcheck.${check.status}`)}
                    </span>
                    <span className="dcx-check-id">{check.id}</span>
                    <span className="dcx-check-detail">{check.detail}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <footer className="dcx-foot">
            <span>{t('dash.dataDir')} <code>{data.ui?.dataDir ?? status.dataDir}</code></span>
            <span>{t('dash.contract')} <code>{status.contractVersion}</code></span>
            <span>{t('dash.version')} <code>{data.ui?.version}</code></span>
            <span className="dcx-foot-hint">{t('dash.configHint')}</span>
          </footer>
        </>
      )}
      </>
      )}

      {tab === 'browse' && <DataBrowse rpc={rpc} t={t} />}
    </div>
  )
}

export const DASHBOARD_CSS = `
.dcx-page {
  --dcx-line: rgba(127,127,137,.22);
  --dcx-soft: rgba(127,127,137,.07);
  --dcx-strong: rgba(127,127,137,.14);
  --dcx-ok: #40b47a;
  --dcx-warn: #d59a35;
  --dcx-bad: #e05b5b;
  --dcx-accent: #5b8cff;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-height: 100%;
  height: 100%;
  overflow-y: auto;
  padding: calc(var(--dsh-frame-top-clearance, 0px) + 24px) 28px 48px;
  max-width: 1240px;
  margin: 0 auto;
  color: inherit;
  font-size: 14px;
  line-height: 1.5;
}
.dcx-page *, .dcx-page *::before, .dcx-page *::after { box-sizing: border-box; }
.dcx-hero { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; flex-wrap: wrap; }
.dcx-hero-text { display: flex; flex-direction: column; gap: 4px; min-width: 240px; }
.dcx-eyebrow { font-size: 11px; letter-spacing: .18em; opacity: .45; font-weight: 600; }
.dcx-title { margin: 0; font-size: 26px; line-height: 1.2; font-weight: 650; letter-spacing: -.01em; }
.dcx-sub { margin: 2px 0 0; font-size: 13px; opacity: .6; }
.dcx-hero-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dcx-tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--dcx-line); }
.dcx-tab { padding: 8px 14px; border: 0; background: none; color: inherit; font: inherit; font-size: 13px; opacity: .6; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
.dcx-tab:hover { opacity: .85; }
.dcx-tab-on { opacity: 1; font-weight: 600; border-bottom-color: var(--dcx-accent); }
.dcx-chip { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--dcx-line); background: var(--dcx-soft); }
.dcx-chip::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .8; }
.dcx-chip-on { color: var(--dcx-ok); }
.dcx-chip-off { color: var(--dcx-warn); }
.dcx-days { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; opacity: .8; }
.dcx-days input { width: 56px; padding: 4px 6px; border-radius: 7px; border: 1px solid var(--dcx-line); background: transparent; color: inherit; font: inherit; }
.dcx-btn { padding: 7px 14px; border-radius: 9px; border: 1px solid var(--dcx-line); background: transparent; color: inherit; font: inherit; cursor: pointer; transition: background .12s ease, border-color .12s ease; }
.dcx-btn:hover:not(:disabled) { background: var(--dcx-soft); }
.dcx-btn:disabled { opacity: .45; cursor: default; }
.dcx-btn-sm { padding: 4px 10px; font-size: 12px; border-radius: 7px; }
.dcx-btn-primary { background: var(--dcx-accent); border-color: var(--dcx-accent); color: #fff; }
.dcx-btn-primary:hover:not(:disabled) { background: #4a7bf0; }
.dcx-banner { margin: 0; padding: 9px 12px; border-radius: 10px; font-size: 13px; }
.dcx-banner-bad { background: rgba(224,91,91,.12); color: var(--dcx-bad); }
.dcx-banner-ok { background: rgba(64,180,122,.12); color: var(--dcx-ok); }
.dcx-banner-hint { background: var(--dcx-soft); opacity: .8; }
.dcx-muted { font-size: 12px; opacity: .55; }
.dcx-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.dcx-kpi { display: flex; flex-direction: column; gap: 2px; padding: 14px 16px; border: 1px solid var(--dcx-line); border-radius: 14px; background: var(--dcx-soft); }
.dcx-kpi-label { font-size: 12px; opacity: .55; }
.dcx-kpi-value { font-size: 24px; line-height: 1.2; font-weight: 620; letter-spacing: -.02em; }
.dcx-kpi-value em { font-style: normal; font-size: 13px; opacity: .45; font-weight: 500; }
.dcx-kpi-small { font-size: 16px; padding: 4px 0; }
.dcx-kpi-foot { font-size: 11px; opacity: .5; }
.dcx-grid { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(260px, 1fr); gap: 12px; align-items: start; }
.dcx-card { display: flex; flex-direction: column; gap: 10px; padding: 16px 16px 14px; border: 1px solid var(--dcx-line); border-radius: 14px; background: rgba(127,127,137,.03); }
.dcx-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.dcx-card-head h2 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: .01em; opacity: .75; }
.dcx-table { display: flex; flex-direction: column; }
.dcx-row { display: grid; grid-template-columns: minmax(160px, 1.6fr) minmax(90px, .8fr) minmax(100px, .8fr) minmax(120px, 1fr) auto; gap: 10px; align-items: center; padding: 10px 4px; border-top: 1px solid var(--dcx-line); }
.dcx-row:first-child { border-top: 0; }
.dcx-row-head { padding: 4px 4px 6px; border-top: 0; border-bottom: 1px solid var(--dcx-line); font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--dcx-muted); }
.dcx-row-head .dcx-cell { font-weight: 500; }
.dcx-cell { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dcx-cell-name { gap: 2px; }
.dcx-cell-action { align-items: flex-end; }
.dcx-name { font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dcx-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; opacity: .58; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dcx-strong { opacity: .85; }
.dcx-hintline { font-size: 11px; color: var(--dcx-warn); opacity: .9; }
.dcx-hintline-bad { color: var(--dcx-bad); }
.dcx-tag { align-self: flex-start; padding: 1px 7px; border-radius: 5px; background: var(--dcx-strong); font-size: 11px; }
.dcx-badge { align-self: flex-start; padding: 1px 8px; border-radius: 999px; font-size: 11px; border: 1px solid transparent; }
.dcx-ok { color: var(--dcx-ok); background: rgba(64,180,122,.12); border-color: rgba(64,180,122,.35); }
.dcx-warn { color: var(--dcx-warn); background: rgba(213,154,53,.12); border-color: rgba(213,154,53,.35); }
.dcx-bad { color: var(--dcx-bad); background: rgba(224,91,91,.12); border-color: rgba(224,91,91,.35); }
.dcx-muted.dcx-badge, .dcx-badge.dcx-muted { color: inherit; background: var(--dcx-soft); border-color: var(--dcx-line); opacity: .7; }
.dcx-list { display: flex; flex-direction: column; }
.dcx-list-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 2px; border-top: 1px solid var(--dcx-line); }
.dcx-list-row:first-child { border-top: 0; }
.dcx-list-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.dcx-list-title { font-size: 12px; font-weight: 550; }
.dcx-list-meta { display: flex; gap: 8px; flex-wrap: wrap; }
.dcx-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: currentColor; }
.dcx-dot.dcx-accent { color: var(--dcx-accent); }
.dcx-inline-actions { display: flex; gap: 8px; }
.dcx-checks { display: flex; flex-direction: column; }
.dcx-check { display: grid; grid-template-columns: 56px 150px minmax(0, 1fr); gap: 10px; align-items: center; padding: 6px 2px; border-top: 1px solid var(--dcx-line); font-size: 12px; }
.dcx-check:first-child { border-top: 0; }
.dcx-check-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; opacity: .55; font-size: 11px; }
.dcx-check-detail { opacity: .75; overflow-wrap: anywhere; }
.dcx-foot { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; font-size: 11px; opacity: .55; padding-top: 4px; }
.dcx-foot code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; opacity: .9; }
.dcx-foot-hint { flex-basis: 100%; opacity: .8; }
@media (max-width: 980px) {
  .dcx-page { padding-left: 18px; padding-right: 18px; }
  .dcx-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dcx-grid { grid-template-columns: minmax(0, 1fr); }
  .dcx-row { grid-template-columns: minmax(150px, 1.6fr) minmax(90px, .9fr) minmax(90px, .9fr); }
  .dcx-row .dcx-cell:nth-child(4), .dcx-row .dcx-cell:nth-child(5) { display: none; }
  .dcx-row-head { display: none; }
  .dcx-check { grid-template-columns: 56px minmax(0, 1fr); }
  .dcx-check-detail { grid-column: 1 / -1; }
}
`
