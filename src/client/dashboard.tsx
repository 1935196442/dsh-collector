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
  /** 能力性阻断：网络到不了 / 凭据缺失。与「来源这次失败」正交，动作完全不同。 */
  blocked?: 'network' | 'auth' | 'config'
  blockedDetail?: string
  probeAt?: string
  /** 最近一次成功采集的数据缺口：来源可能健康但不完整。 */
  incomplete?: { reason: string; at: string }
}

interface StatusReport {
  generatedAt: string
  contractVersion: string
  enabled: boolean
  intervalMinutes: number
  dataDir: string
  sources: SourceStatus[]
  recentExecutions: { execId: string; trigger: string; status: string; startedAt: string; finishedAt?: string }[]
  storage: {
    archiveFiles: number
    archiveBytes: number
    facts: number
    revisions: number
    /** 数据目录总占用字节；旧版宿主不下发时为 undefined，面板不渲染该段。 */
    totalBytes?: number
    /** 总占用是否超过阈值；与 totalBytes 一起由宿主侧计算下发。 */
    overThreshold?: boolean
  }
}

interface ArchiveMeta {
  archiveId: string
  sourceId: string
  category: string
  fetchedAt: string
  bytes: number
  httpStatus?: number
}

interface SourceExecutionView {
  sourceId: string
  status: string
  counts: { written: number; rejected: number; parsed: number }
  error?: { code: string; message: string }
  incomplete?: { reason: string }
}

interface ExecutionRecord {
  execId: string
  trigger: string
  status: string
  startedAt: string
  finishedAt?: string
  counts: { written: number; rejected: number; suspicious: number; archived: number; parsed: number; failed: number }
  errors?: { code: string; message: string; sourceId?: string }[]
  sources?: SourceExecutionView[]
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

/**
 * 采集台主体：三段式。
 *
 * 设计上的三条硬约束，都是从「这个插件凭什么可信」推出来的：
 *
 *   1. 一屏看见「哪个来源坏了」。所以主体是来源清单，一源一行，KPI 只剩下底部一行文本。
 *      早先四宫格 KPI 占掉首屏最贵的位置，却回答不了「哪里坏了」。
 *   2. 「坏了」必须分清是「来源故障」还是「网络到不了」。前者等一下重试，后者改代理。
 *      两者混成同一个红点，用户就会对着一个永远好不了的红点反复重试。
 *   3. 「怎么抓到的」要能点开看。每条事实都能追溯到归档原文（URL、状态码、字节）。
 *
 * 低频入口（执行记录 / 归档 / 自检 / 全部来源数据）收在底部一行，点开才是弹层 ——
 * 它们重要但不是每分钟都要看，不该和「现在能不能采到」抢同一块空间。
 */

interface ProbeRow {
  sourceId: string
  label: string
  ok: boolean
  status?: number
  message?: string
  blocking?: boolean
  latencyMs?: number
  checkedAt: string
}

interface ArchiveDetail {
  meta: {
    archiveId: string
    sourceId: string
    fetchedAt: string
    request: { method: string; url: string; params?: Record<string, unknown> }
    httpStatus?: number
    contentType?: string
    bytes: number
    sha256: string
    parserVersion: string
  }
  preview: string
  truncated: boolean
}

type Drawer = 'none' | 'exec' | 'archive' | 'check' | 'browse'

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
  const [drawer, setDrawer] = useState<Drawer>('none')
  const [probes, setProbes] = useState<Record<string, ProbeRow>>({})
  const [probing, setProbing] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [detail, setDetail] = useState<{ archiveId: string; value: ArchiveDetail } | null>(null)
  const [detailBusy, setDetailBusy] = useState<string | null>(null)
  const [toggling, setToggling] = useState<string | null>(null)
  const [canWrite, setCanWrite] = useState(true)
  const [scope, setScope] = useState<{ sourceId?: string; category?: string; symbol?: string } | null>(null)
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

  const runSource = (sourceId: string): Promise<void> => act(`run:${sourceId}`, async () => {
    const bounded = Math.max(1, Math.min(365, Math.round(days || 1)))
    const result = await call<ExecutionRecord>('run', { source: sourceId, days: bounded })
    await load(true)
    if (alive.current) {
      const failed = (result.sources ?? []).find(item => item.sourceId === sourceId && item.status !== 'success')
      if (failed?.error) setError(`${failed.sourceId}：${failed.error.message}`)
      else setNotice(t('notice.runDone', { n: result.counts.written, r: result.counts.rejected }))
    }
  })

  /**
   * 切换来源启用状态。成功后走 load(true) 静默刷新拿真实生效状态，不做乐观更新——
   * 配置可能被归一化打回（未知 kind、必填缺失），乐观点亮再回落比慢半拍更让人困惑。
   * 只读部署（COLLECTOR_READONLY）降级为禁用按钮 + 常驻提示，绝不假装成功。
   */
  const toggleSource = async (sourceId: string, enabled: boolean): Promise<void> => {
    if (!rpc || toggling) return
    setToggling(sourceId)
    setError(null)
    try {
      const result = await rpc.call<{ ok: true; sources: unknown[] }>('/collector', 'toggleSource', { sourceId, enabled })
      if (!result || result.ok !== true) {
        if (result?.error?.code === 'collector/readonly') {
          setCanWrite(false)
          return
        }
        throw new Error(result?.error?.message ?? 'RPC failed')
      }
      await load(true)
      if (alive.current) setNotice(t(enabled ? 'notice.enabled' : 'notice.disabled', { s: sourceId }))
    } catch (cause) {
      if (alive.current) setError(`${t('error.toggleSource')}：${(cause as Error).message}`)
    } finally {
      if (alive.current) setToggling(null)
    }
  }

  const diagnose = async (sourceId?: string): Promise<void> => {
    setProbing(true)
    setError(null)
    try {
      const result = await call<{ probes: ProbeRow[] }>('diagnose', sourceId ? { source: sourceId } : {})
      if (!alive.current) return
      setProbes(prev => {
        const next = { ...prev }
        for (const probe of result.probes) next[probe.sourceId] = probe
        return next
      })
      await load(true)
    } catch (cause) {
      if (alive.current) setError(`${t('error.diagnose')}：${(cause as Error).message}`)
    } finally {
      if (alive.current) setProbing(false)
    }
  }

  const openDetail = async (archiveId: string): Promise<void> => {
    setDetailBusy(archiveId)
    try {
      const value = await call<ArchiveDetail>('archiveDetail', { archiveId })
      if (alive.current) setDetail({ archiveId, value })
    } catch (cause) {
      if (alive.current) setError(`${t('error.archiveDetail')}：${(cause as Error).message}`)
    } finally {
      if (alive.current) setDetailBusy(null)
    }
  }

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
  const enabled = sources.filter(source => source.enabled)
  const blocked = enabled.filter(source => source.blocked)
  const broken = enabled.filter(source => !source.blocked && source.health !== 'ok' && source.health !== 'paused')
  const lastRun = data?.executions?.[0]

  /** 一行话讲清「现在能不能采到」：这是整个面板的第一句话。 */
  const verdict = !status
    ? ''
    : enabled.length === 0
      ? t('conn.noSources')
      : blocked.length === 0 && broken.length === 0
        ? t('conn.allOk', { n: enabled.length })
        : blocked.length > 0 && broken.length === 0
          ? t('conn.blockedOnly', { n: blocked.length })
          : t('conn.someBad', { b: blocked.length, f: broken.length })

  return (
    <div className="dcx-page">
      <header className="dcx-top">
        <div className="dcx-top-text">
          <h1 className="dcx-title">{t('dash.title')}</h1>
          <span className={`dcx-status ${status?.enabled ? 'dcx-ok-text' : 'dcx-warn-text'}`}>
            {status?.enabled
              ? (status.intervalMinutes > 0 ? t('dash.everyMinutes', { n: status.intervalMinutes }) : t('dash.manualOnly'))
              : t('dash.paused')}
          </span>
        </div>
        <div className="dcx-top-actions">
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

      {error && <p className="dcx-banner dcx-banner-bad" role="alert">{error}</p>}
      {notice && <p className="dcx-banner dcx-banner-ok">{notice}</p>}
      {status?.enabled === false && <p className="dcx-banner dcx-banner-hint">{t('dash.configHint')}</p>}
      {loading && !data && <p className="dcx-muted">{t('dash.loading')}</p>}

      {status && (
        <>
          {/* ① 连接状态：一句话回答「能不能采到」，并给出唯一有效的下一步 */}
          <section className="dcx-conn" aria-live="polite">
            <div className="dcx-conn-main">
              <span className={`dcx-conn-dot ${blocked.length > 0 ? 'dcx-bad' : broken.length > 0 ? 'dcx-warn' : 'dcx-ok'}`} />
              <span className="dcx-conn-text">{verdict}</span>
            </div>
            <div className="dcx-conn-side">
              {blocked.some(source => source.blocked === 'network') && (
                <span className="dcx-conn-hint">{t('conn.proxyHint')}</span>
              )}
              {!canWrite && <span className="dcx-conn-hint">{t('toggle.readonly')}</span>}
              <button
                className="dcx-btn dcx-btn-sm"
                type="button"
                disabled={probing || sources.length === 0}
                onClick={() => { void diagnose() }}
              >
                {probing ? t('conn.probing') : t('conn.diagnose')}
              </button>
            </div>
          </section>

          {/* ② 来源清单：一屏一表，这是面板的主体 */}
          <section className="dcx-sources">
            <div className="dcx-srow dcx-srow-head">
              <div>{t('col.source')}</div>
              <div>{t('col.state')}</div>
              <div>{t('col.latest')}</div>
              <div>{t('col.written')}</div>
              <div className="dcx-right">{t('col.action')}</div>
            </div>
            {sources.length === 0 && <p className="dcx-muted dcx-pad">{t('sources.none')}</p>}
            {sources.map((source) => {
              const probe = probes[source.sourceId]
              const isOpen = expanded === source.sourceId
              const archive = (data.archives ?? []).find(item => item.sourceId === source.sourceId)
              const recent = (data.executions ?? []).find(item => item.startedAt >= (source.lastSuccessAt ?? '') && item.status !== 'running')
              const tone = !source.enabled
                ? 'muted'
                : source.blocked
                  ? 'bad'
                  : source.health === 'ok'
                    ? 'ok'
                    : source.health === 'unknown'
                      ? 'muted'
                      : 'bad'
              return (
                <div className={`dcx-srow-wrap ${isOpen ? 'dcx-open' : ''}`} key={source.sourceId}>
                  <div
                    className="dcx-srow dcx-srow-body"
                    role="button"
                    tabIndex={0}
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? null : source.sourceId)}
                    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setExpanded(isOpen ? null : source.sourceId) }}
                  >
                    <div className="dcx-cell">
                      <span className="dcx-name-row">
                        <span className="dcx-name">{source.label}</span>
                        {/* 数据不完整与健康状态正交：来源可以健康地采到「不全」的数据，所以用独立黄色徽标。 */}
                        {source.incomplete && (
                          <span
                            className="dcx-badge dcx-warn"
                            title={source.incomplete.reason}
                          >
                            {t('incomplete.badge')}
                          </span>
                        )}
                      </span>
                      <span className="dcx-mono">{source.sourceId}</span>
                    </div>
                    <div className="dcx-cell">
                      <span className={`dcx-state dcx-state-${tone}`}>
                        <span className="dcx-dot" />
                        {!source.enabled
                          ? t('state.disabled')
                          : source.blocked === 'network'
                            ? t('state.blockedNetwork')
                            : source.blocked === 'auth'
                              ? t('state.blockedAuth')
                              : t(`health.${source.health}`)}
                      </span>
                      {source.blockedDetail && (
                        <span className="dcx-hintline dcx-hintline-bad" title={source.blockedDetail}>{source.blockedDetail}</span>
                      )}
                      {!source.blocked && source.lastError && (
                        <span className="dcx-hintline dcx-hintline-bad" title={source.lastError.message}>
                          {source.lastError.code} · {source.lastError.message}
                        </span>
                      )}
                      {!source.blocked && source.gapHint && <span className="dcx-hintline">{source.gapHint}</span>}
                    </div>
                    <div className="dcx-cell">
                      <span className="dcx-mono dcx-strong">{fmtTime(source.latestObservedAt)}</span>
                      <span className="dcx-mono">
                        {source.latestAgeMinutes === undefined
                          ? t('dash.empty')
                          : source.latestAgeMinutes < 60
                            ? t('dash.minutesAgo', { n: source.latestAgeMinutes })
                            : t('dash.hoursAgo', { n: Math.round(source.latestAgeMinutes / 60) })}
                      </span>
                    </div>
                    <div className="dcx-cell">
                      <span className="dcx-mono dcx-strong">{recent ? t('exec.written') + ' ' + recent.counts.written : t('dash.empty')}</span>
                      <span className="dcx-mono">{recent ? fmtTime(recent.startedAt) : ''}</span>
                    </div>
                    <div className="dcx-cell dcx-right" onClick={(event) => event.stopPropagation()}>
                      <button
                        className="dcx-btn dcx-btn-sm"
                        type="button"
                        disabled={busy !== null || toggling === source.sourceId || !canWrite}
                        title={!canWrite ? t('toggle.readonly') : source.enabled ? t('toggle.disableHint') : t('toggle.enableHint')}
                        onClick={() => { void toggleSource(source.sourceId, !source.enabled) }}
                      >
                        {toggling === source.sourceId
                          ? source.enabled ? t('toggle.disabling') : t('toggle.enabling')
                          : source.enabled ? t('toggle.disable') : t('toggle.enable')}
                      </button>
                      <button
                        className="dcx-btn dcx-btn-sm"
                        type="button"
                        disabled={busy !== null || !source.enabled}
                        onClick={() => { void runSource(source.sourceId) }}
                      >
                        {busy === `run:${source.sourceId}` ? t('dash.running') : t('dash.run')}
                      </button>
                    </div>
                  </div>

                  {isOpen && (
                    <div className="dcx-detail">
                      <dl className="dcx-kv">
                        <dt>{t('detail.kind')}</dt><dd>{CATEGORY[source.category] ?? source.category} · {source.kind}</dd>
                        <dt>{t('detail.lastSuccess')}</dt><dd>{fmtTime(source.lastSuccessAt)}</dd>
                        <dt>{t('detail.failures')}</dt><dd>{source.consecutiveFailures > 0 ? t('dash.failures', { n: source.consecutiveFailures }) : t('dash.empty')}</dd>
                        <dt>{t('detail.probe')}</dt>
                        <dd>
                          {probe
                            ? probe.ok
                              ? t('detail.probeOk', { n: probe.latencyMs ?? 0 })
                              : t('detail.probeFail', { m: probe.message ?? '' })
                            : source.probeAt
                              ? t('detail.probeCached', { t: fmtTime(source.probeAt) })
                              : t('detail.probeNone')}
                        </dd>
                        {source.incomplete && (
                          <>
                            <dt>{t('detail.incomplete')}</dt>
                            <dd className="dcx-incomplete-reason">
                              {source.incomplete.reason}
                              <span className="dcx-mono"> · {fmtTime(source.incomplete.at)}</span>
                            </dd>
                          </>
                        )}
                        {archive && (
                          <>
                            <dt>{t('detail.archive')}</dt>
                            <dd className="dcx-mono">
                              {archive.httpStatus ?? '—'} · {fmtBytes(archive.bytes)} · {fmtTime(archive.fetchedAt)}
                              <button
                                className="dcx-link"
                                type="button"
                                disabled={detailBusy !== null}
                                onClick={() => { void openDetail(archive.archiveId) }}
                              >
                                {detailBusy === archive.archiveId ? t('detail.loading') : t('detail.viewRaw')}
                              </button>
                            </dd>
                          </>
                        )}
                      </dl>
                      <div className="dcx-detail-actions">
                        <button className="dcx-btn dcx-btn-sm" type="button" disabled={probing} onClick={() => { void diagnose(source.sourceId) }}>
                          {t('detail.probeNow')}
                        </button>
                        {archive && (
                          <button className="dcx-btn dcx-btn-sm" type="button" disabled={busy !== null} onClick={() => { void replay(archive.archiveId) }}>
                            {t('archive.replay')}
                          </button>
                        )}
                        <button
                          className="dcx-btn dcx-btn-sm"
                          type="button"
                          onClick={() => { setScope({ sourceId: source.sourceId, category: source.category }); setDrawer('browse') }}
                        >
                          {t('detail.browse')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </section>

          {/* ③ 底部一行：低频入口 + 汇总数字，不再占首屏 */}
          <footer className="dcx-foot">
            <div className="dcx-foot-links">
              <button className="dcx-link" type="button" onClick={() => setDrawer(drawer === 'exec' ? 'none' : 'exec')}>
                {t('foot.exec')} {data?.executions?.length ?? 0}
              </button>
              <button className="dcx-link" type="button" onClick={() => setDrawer(drawer === 'archive' ? 'none' : 'archive')}>
                {t('foot.archive')} {data?.archives?.length ?? 0}
              </button>
              <button className="dcx-link" type="button" onClick={() => { setDrawer(drawer === 'check' ? 'none' : 'check'); if (!checks) void selfcheck(false) }}>
                {t('foot.check')}
              </button>
              <button className="dcx-link" type="button" onClick={() => { setScope(null); setDrawer('browse') }}>
                {t('foot.browse')}
              </button>
            </div>
            <div className="dcx-foot-stats">
              <span>{t('foot.facts', { n: status.storage.facts })}</span>
              <span>{t('foot.archiveBytes', { s: fmtBytes(status.storage.archiveBytes) })}</span>
              {status.storage.totalBytes !== undefined && (
                <span className={status.storage.overThreshold ? 'dcx-warn-text' : undefined}>
                  {t(status.storage.overThreshold ? 'foot.dataDirOver' : 'foot.dataDir', { s: fmtBytes(status.storage.totalBytes) })}
                </span>
              )}
              <span>{lastRun ? `${t('foot.lastRun')} ${fmtTime(lastRun.startedAt)} · ${t(`exec.${lastRun.status}`)}` : t('dash.executionsEmpty')}</span>
            </div>
          </footer>

          {drawer !== 'none' && (
            <section className="dcx-drawer">
              <div className="dcx-drawer-head">
                <h2>{t(`drawer.${drawer}`)}</h2>
                <button className="dcx-btn dcx-btn-sm" type="button" onClick={() => setDrawer('none')}>{t('drawer.close')}</button>
              </div>

              {drawer === 'browse' && (
                <>
                  {scope && (
                    <div className="dcx-scope">
                      <span>{t('browse.scope', { s: scope.sourceId ?? '' })}</span>
                      <button className="dcx-link" type="button" onClick={() => setScope(null)}>{t('browse.scope.clear')}</button>
                    </div>
                  )}
                  {/* key 随 scope 变化：抽屉不重新打开时，靠 key 让预设重新生效——清除范围或换来源下钻都会重挂载并按新条件查询。 */}
                  <DataBrowse key={scope?.sourceId ?? 'all'} rpc={rpc} t={t} preset={scope ?? undefined} />
                </>
              )}

              {drawer === 'exec' && (
                (data.executions ?? []).length === 0
                  ? <p className="dcx-muted">{t('dash.executionsEmpty')}</p>
                  : <div className="dcx-list">
                      {(data.executions ?? []).map(exec => (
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
                          {/* 数据不齐不是错误：这次采成功了，只是窗口没覆盖全，所以单列一行黄色提示。 */}
                          {(exec.sources ?? []).filter(item => item.incomplete).map(item => (
                            <span className="dcx-hintline" key={`${exec.execId}-${item.sourceId}-inc`}>
                              {item.sourceId}：{item.incomplete?.reason}
                            </span>
                          ))}
                        </div>
                      ))}
                    </div>
              )}

              {drawer === 'archive' && (
                (data.archives ?? []).length === 0
                  ? <p className="dcx-muted">{t('dash.archivesEmpty')}</p>
                  : <div className="dcx-list">
                      {(data.archives ?? []).map(archive => (
                        <div className="dcx-list-row" key={archive.archiveId}>
                          <div className="dcx-list-main">
                            <span className="dcx-mono dcx-strong">{shortId(archive.archiveId, 22, 8)}</span>
                            <span className="dcx-tag">{archive.sourceId}</span>
                            <span className="dcx-mono">{archive.httpStatus ?? '—'}</span>
                            <span className="dcx-mono">{fmtBytes(archive.bytes)}</span>
                            <span className="dcx-mono">{fmtTime(archive.fetchedAt)}</span>
                          </div>
                          <div className="dcx-inline-actions">
                            <button className="dcx-btn dcx-btn-sm" type="button" disabled={detailBusy !== null} onClick={() => { void openDetail(archive.archiveId) }}>
                              {detailBusy === archive.archiveId ? t('detail.loading') : t('detail.viewRaw')}
                            </button>
                            <button className="dcx-btn dcx-btn-sm" type="button" disabled={busy !== null} onClick={() => { void replay(archive.archiveId) }}>
                              {t('archive.replay')}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
              )}

              {drawer === 'check' && (
                <>
                  <div className="dcx-inline-actions">
                    <button className="dcx-btn dcx-btn-sm" type="button" disabled={busy !== null} onClick={() => { void selfcheck(false) }}>{t('selfcheck.quick')}</button>
                    <button className="dcx-btn dcx-btn-sm" type="button" disabled={busy !== null} onClick={() => { void selfcheck(true) }}>{t('selfcheck.deep')}</button>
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
                  <p className="dcx-muted">
                    {t('dash.dataDir')} <code className="dcx-mono">{data.ui?.dataDir ?? status.dataDir}</code> · {status.contractVersion} · v{data.ui?.version}
                  </p>
                </>
              )}
            </section>
          )}
        </>
      )}

      {/* 归档原文：证明「这条数据是从哪个 URL、哪个响应来的」 */}
      {detail && (
        <div className="dcx-modal" role="dialog" aria-modal="true" onClick={() => setDetail(null)}>
          <div className="dcx-modal-box" onClick={(event) => event.stopPropagation()}>
            <div className="dcx-drawer-head">
              <h2>{t('raw.title')}</h2>
              <button className="dcx-btn dcx-btn-sm" type="button" onClick={() => setDetail(null)}>{t('drawer.close')}</button>
            </div>
            <dl className="dcx-kv">
              <dt>{t('raw.url')}</dt><dd className="dcx-mono dcx-wrap">{detail.value.meta.request.url}</dd>
              <dt>{t('raw.status')}</dt><dd className="dcx-mono">{detail.value.meta.httpStatus ?? '—'} · {detail.value.meta.contentType ?? '—'}</dd>
              <dt>{t('raw.size')}</dt><dd className="dcx-mono">{fmtBytes(detail.value.meta.bytes)}</dd>
              <dt>{t('raw.sha')}</dt><dd className="dcx-mono dcx-wrap">{detail.value.meta.sha256}</dd>
              <dt>{t('raw.fetched')}</dt><dd className="dcx-mono">{fmtTime(detail.value.meta.fetchedAt)}</dd>
              <dt>{t('raw.parser')}</dt><dd className="dcx-mono">{detail.value.meta.parserVersion}</dd>
            </dl>
            <pre className="dcx-raw">{detail.value.preview}</pre>
            {detail.value.truncated && <p className="dcx-muted">{t('raw.truncated', { s: fmtBytes(64 * 1024) })}</p>}
          </div>
        </div>
      )}
    </div>
  )
}

export const DASHBOARD_CSS = `
.dcx-page {
  --dcx-line: rgba(127,127,137,.22);
  --dcx-soft: rgba(127,127,137,.07);
  --dcx-strongc: rgba(127,127,137,.14);
  --dcx-ok: #40b47a;
  --dcx-warn: #d59a35;
  --dcx-bad: #e05b5b;
  --dcx-accent: #5b8cff;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 100%;
  height: 100%;
  overflow-y: auto;
  padding: calc(var(--dsh-frame-top-clearance, 0px) + 22px) 26px 40px;
  max-width: 1080px;
  margin: 0 auto;
  color: inherit;
  font-size: 14px;
  line-height: 1.5;
}
.dcx-page *, .dcx-page *::before, .dcx-page *::after { box-sizing: border-box; }

/* 顶栏：只有标题、节奏、回补天数与一个主按钮 */
.dcx-top { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dcx-top-text { display: flex; align-items: baseline; gap: 10px; }
.dcx-title { margin: 0; font-size: 20px; line-height: 1.2; font-weight: 640; letter-spacing: -.01em; }
.dcx-status { font-size: 12px; opacity: .6; }
.dcx-ok-text { color: var(--dcx-ok); }
.dcx-warn-text { color: var(--dcx-warn); }
.dcx-top-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dcx-days { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; opacity: .75; }
.dcx-days input { width: 54px; padding: 4px 6px; border-radius: 7px; border: 1px solid var(--dcx-line); background: transparent; color: inherit; font: inherit; }

.dcx-btn { padding: 7px 14px; border-radius: 9px; border: 1px solid var(--dcx-line); background: transparent; color: inherit; font: inherit; cursor: pointer; transition: background .12s ease, border-color .12s ease; }
.dcx-btn:hover:not(:disabled) { background: var(--dcx-soft); }
.dcx-btn:disabled { opacity: .42; cursor: default; }
.dcx-btn-sm { padding: 4px 10px; font-size: 12px; border-radius: 7px; }
.dcx-btn-primary { background: var(--dcx-accent); border-color: var(--dcx-accent); color: #fff; }
.dcx-btn-primary:hover:not(:disabled) { background: #4a7bf0; }
.dcx-link { border: 0; background: none; padding: 0; color: inherit; font: inherit; font-size: 12px; cursor: pointer; text-decoration: underline; text-decoration-color: var(--dcx-line); text-underline-offset: 3px; opacity: .8; margin-left: 6px; }
.dcx-link:hover:not(:disabled) { opacity: 1; text-decoration-color: currentColor; }
.dcx-link:disabled { opacity: .4; cursor: default; }

.dcx-banner { margin: 0; padding: 8px 12px; border-radius: 10px; font-size: 13px; }
.dcx-banner-bad { background: rgba(224,91,91,.12); color: var(--dcx-bad); }
.dcx-banner-ok { background: rgba(64,180,122,.12); color: var(--dcx-ok); }
.dcx-banner-hint { background: var(--dcx-soft); opacity: .8; }
.dcx-muted { font-size: 12px; opacity: .55; margin: 0; }
.dcx-pad { padding: 14px 6px; }
.dcx-right { justify-items: end; text-align: right; }

/* ① 连接状态：一句话 + 一个动作 */
.dcx-conn { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 14px; border: 1px solid var(--dcx-line); border-radius: 12px; background: var(--dcx-soft); }
.dcx-conn-main { display: flex; align-items: center; gap: 9px; min-width: 0; }
.dcx-conn-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: currentColor; box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 18%, transparent); }
.dcx-conn-text { font-size: 13px; }
.dcx-conn-side { display: flex; align-items: center; gap: 10px; }
.dcx-conn-hint { font-size: 12px; color: var(--dcx-warn); }
.dcx-scope { display: flex; align-items: center; gap: 10px; padding: 7px 12px; border-radius: 9px; background: var(--dcx-soft); font-size: 12px; }

/* ② 来源清单：一源一行，点行展开 */
.dcx-sources { display: flex; flex-direction: column; border: 1px solid var(--dcx-line); border-radius: 12px; overflow: hidden; }
.dcx-srow { display: grid; grid-template-columns: minmax(150px, 1.5fr) minmax(130px, 1.35fr) minmax(104px, .9fr) minmax(84px, .7fr) auto; gap: 12px; align-items: center; padding: 11px 14px; }
.dcx-srow-head { padding: 8px 14px; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; opacity: .5; border-bottom: 1px solid var(--dcx-line); }
.dcx-srow-wrap + .dcx-srow-wrap { border-top: 1px solid var(--dcx-line); }
.dcx-srow-body { cursor: pointer; }
.dcx-srow-body:hover { background: var(--dcx-soft); }
.dcx-open .dcx-srow-body { background: var(--dcx-soft); }
.dcx-cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dcx-name { font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 名称与「数据不完整」徽标同行：徽标要紧跟来源名，扫一眼就知道哪条需求关注。 */
.dcx-name-row { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.dcx-name-row .dcx-badge { flex: none; padding: 0 6px; font-size: 10px; }
.dcx-incomplete-reason { color: var(--dcx-warn); }
.dcx-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; opacity: .58; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dcx-mono.dcx-strong { opacity: .8; }
.dcx-wrap { white-space: normal; overflow-wrap: anywhere; }
.dcx-hintline { font-size: 11px; color: var(--dcx-warn); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dcx-hintline-bad { color: var(--dcx-bad); }

/* 状态点：颜色即结论，文字补充原因 */
.dcx-state { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 550; }
.dcx-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: currentColor; }
.dcx-state-ok { color: var(--dcx-ok); }
.dcx-state-warn { color: var(--dcx-warn); }
.dcx-state-bad { color: var(--dcx-bad); }
.dcx-state-muted { color: inherit; opacity: .45; }

.dcx-detail { padding: 4px 14px 14px 14px; background: var(--dcx-soft); border-top: 1px dashed var(--dcx-line); }
.dcx-kv { display: grid; grid-template-columns: 108px minmax(0, 1fr); gap: 4px 12px; margin: 10px 0; font-size: 12px; }
.dcx-kv dt { opacity: .5; }
.dcx-kv dd { margin: 0; overflow-wrap: anywhere; }
.dcx-detail-actions { display: flex; gap: 8px; flex-wrap: wrap; }

.dcx-tag { align-self: flex-start; padding: 1px 7px; border-radius: 5px; background: var(--dcx-strongc); font-size: 11px; }
.dcx-badge { align-self: flex-start; padding: 1px 8px; border-radius: 999px; font-size: 11px; border: 1px solid transparent; }
.dcx-ok { color: var(--dcx-ok); background: rgba(64,180,122,.12); border-color: rgba(64,180,122,.35); }
.dcx-warn { color: var(--dcx-warn); background: rgba(213,154,53,.12); border-color: rgba(213,154,53,.35); }
.dcx-bad { color: var(--dcx-bad); background: rgba(224,91,91,.12); border-color: rgba(224,91,91,.35); }
.dcx-accent { color: var(--dcx-accent); }
.dcx-badge.dcx-muted, .dcx-dot.dcx-muted { color: inherit; opacity: .5; }

/* ③ 底部一行：低频入口 + 汇总数字 */
.dcx-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; font-size: 12px; opacity: .7; padding-top: 2px; }
.dcx-foot-links { display: flex; gap: 14px; flex-wrap: wrap; }
.dcx-foot-links .dcx-link { margin-left: 0; }
.dcx-foot-stats { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11px; opacity: .8; font-variant-numeric: tabular-nums; }

/* 抽屉与原文弹层 */
.dcx-drawer { display: flex; flex-direction: column; gap: 10px; padding: 14px; border: 1px solid var(--dcx-line); border-radius: 12px; background: rgba(127,127,137,.04); }
.dcx-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.dcx-drawer-head h2 { margin: 0; font-size: 13px; font-weight: 600; opacity: .8; }
.dcx-list { display: flex; flex-direction: column; }
.dcx-list-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 2px; border-top: 1px solid var(--dcx-line); flex-wrap: wrap; }
.dcx-list-row:first-child { border-top: 0; }
.dcx-list-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.dcx-list-title { font-size: 12px; font-weight: 550; }
.dcx-list-meta { display: flex; gap: 8px; flex-wrap: wrap; }
.dcx-inline-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.dcx-checks { display: flex; flex-direction: column; }
.dcx-check { display: grid; grid-template-columns: 52px 140px minmax(0, 1fr); gap: 10px; align-items: center; padding: 6px 2px; border-top: 1px solid var(--dcx-line); font-size: 12px; }
.dcx-check:first-child { border-top: 0; }
.dcx-check-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; opacity: .55; font-size: 11px; }
.dcx-check-detail { opacity: .75; overflow-wrap: anywhere; }

.dcx-modal { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0,0,0,.45); }
.dcx-modal-box { display: flex; flex-direction: column; gap: 8px; width: min(860px, 100%); max-height: 82vh; overflow: auto; padding: 16px 18px; border-radius: 14px; border: 1px solid var(--dcx-line); background: #1b1d22; color: #e8e9ec; }
.dcx-raw { margin: 0; padding: 10px 12px; border-radius: 10px; background: rgba(0,0,0,.35); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 46vh; overflow: auto; }

@media (max-width: 860px) {
  .dcx-page { padding-left: 16px; padding-right: 16px; }
  .dcx-srow { grid-template-columns: minmax(120px, 1.4fr) minmax(110px, 1.2fr) auto; }
  .dcx-srow > .dcx-cell:nth-child(3), .dcx-srow > .dcx-cell:nth-child(4) { display: none; }
  .dcx-srow-head { display: none; }
  .dcx-check { grid-template-columns: 52px minmax(0, 1fr); }
  .dcx-check-detail { grid-column: 1 / -1; }
}
`
