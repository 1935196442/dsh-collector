/**
 * 插件页里的行配置卡片（plugins.row.config）。
 * 只做草稿、范围校验与提交；写入由 Host 校验并持久化到 profile。
 */

import { useEffect, useMemo, useState } from 'react'
import { getTranslate, type Translate } from './locales.ts'
// limits.ts 是纯常量模块（不引 cordis/schemastery），是 client 端唯一允许运行时引用的 core 模块。
import {
  DATA_SIZE_WARN_BYTES_MAX, MAX_BODY_BYTES_MAX, MAX_BODY_BYTES_MIN,
  RETENTION_DAYS_MAX, RETENTION_DAYS_MIN,
} from '../core/limits.ts'

interface ConfigPageForm {
  readonly state: {
    status: 'loading' | 'ready' | 'unavailable'
    value: Record<string, unknown> | undefined
    base: unknown
    user: unknown
    revision: number | undefined
    writable: boolean
  }
  mutate(ops: { op: 'set'; path: string[]; value: unknown }[], expectedRevision?: number): Promise<boolean>
}

export interface ConfigCardProps {
  view: 'summary' | 'page'
  form?: ConfigPageForm
  t?: Translate
}

const MIB = 1024 * 1024

const NUMBER_FIELDS: { key: string; min: number; max: number; step: number; field: string; hint?: string }[] = [
  { key: 'intervalMinutes', min: 0, max: 1440, step: 1, field: 'field.interval', hint: 'field.interval.hint' },
  { key: 'defaultTimeoutMs', min: 1000, max: 120000, step: 500, field: 'field.timeout' },
  { key: 'maxConcurrency', min: 1, max: 8, step: 1, field: 'field.concurrency' },
  { key: 'retryLimit', min: 0, max: 5, step: 1, field: 'field.retry' },
  { key: 'maxBackfillDays', min: 1, max: 365, step: 1, field: 'field.backfill' },
  { key: 'archiveRetentionDays', min: RETENTION_DAYS_MIN, max: RETENTION_DAYS_MAX, step: 1, field: 'field.retention' },
  { key: 'execRetentionDays', min: RETENTION_DAYS_MIN, max: RETENTION_DAYS_MAX, step: 1, field: 'field.execRetention', hint: 'field.execRetention.hint' },
]

/** 以 MiB 为单位编辑的字节字段：草稿存 MiB，提交时 × MIB，读取时 ÷ MIB。 */
const MIB_FIELDS: { key: 'dataSizeWarnBytes' | 'maxBodyBytes'; min: number; max: number; step: number; field: string; hint?: string }[] = [
  { key: 'dataSizeWarnBytes', min: 0, max: Math.round(DATA_SIZE_WARN_BYTES_MAX / MIB), step: 1, field: 'field.dataSizeWarn', hint: 'field.dataSizeWarn.hint' },
  { key: 'maxBodyBytes', min: Math.round(MAX_BODY_BYTES_MIN / MIB), max: Math.round(MAX_BODY_BYTES_MAX / MIB), step: 1, field: 'field.maxBody' },
]

const CATEGORIES = ['market', 'news', 'macro', 'holdings', 'derivatives'] as const

/**
 * 代理地址的前端格式预检。真正的校验以 Host schema 为准；这里只给格式与协议白名单提示。
 * https 不在白名单内（见 F5），填了要明确提示改用 HTTP CONNECT 端口。
 * 返回 undefined 表示合法；返回文案 i18n key 表示错误。
 */
function proxyFormatError(value: unknown): string | undefined {
  const text = String(value ?? '').trim()
  if (text === '') return undefined // 留空 = 直连，合法
  let parsed: URL
  try {
    parsed = new URL(/^[a-z0-9+.-]+:\/\//i.test(text) ? text : `http://${text}`)
  } catch {
    return 'proxy.invalid'
  }
  if (parsed.protocol === 'https:') return 'proxy.httpsUnsupported'
  if (!['http:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return 'proxy.protocolUnsupported'
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

interface SourceDraft {
  id?: string
  label?: string
  kind?: string
  category?: string
  enabled?: boolean
  credentialRef?: string
}

function asSources(value: unknown): SourceDraft[] {
  return Array.isArray(value) ? value.map(item => asRecord(item) as SourceDraft) : []
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T
}

/** 草稿里的 MiB 字段以 MiB 展示；把后端字节值换算成 MiB，非法值留空。 */
function displayDraft(source: Record<string, unknown>): Record<string, unknown> {
  const draft = clone(source)
  for (const { key } of MIB_FIELDS) {
    const raw = source[key]
    const bytes = Number(raw)
    draft[key] = raw === undefined || raw === null || raw === '' || !Number.isFinite(bytes) ? '' : Math.round(bytes / MIB)
  }
  return draft
}

export function ConfigCard(props: ConfigCardProps) {
  const t = props.t ?? getTranslate()
  const form = props.form
  const snapshot = form?.state
  const ready = snapshot?.status === 'ready'
  const values = asRecord(snapshot?.value)

  const [draft, setDraft] = useState<Record<string, unknown>>(() => displayDraft(values))
  const [baseline, setBaseline] = useState<Record<string, unknown>>(() => displayDraft(values))
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'hint'; text: string } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!ready) return
    const next = displayDraft(values)
    setDraft(next)
    setBaseline(next)
    setMessage(null)
  }, [snapshot?.revision, snapshot?.status])

  const sources = useMemo(() => asSources(draft.sources), [draft.sources])

  const proxyError = proxyFormatError(draft.proxyUrl)
  const numberInvalid = NUMBER_FIELDS.some(({ key, min, max }) => {
    const value = Number(draft[key])
    return !Number.isFinite(value) || value < min || value > max
  })
  const mibInvalid = MIB_FIELDS.some(({ key, min, max }) => {
    const value = Number(draft[key])
    return !Number.isFinite(value) || value < min || value > max
  })
  const invalid = proxyError !== undefined || numberInvalid || mibInvalid

  if (props.view === 'summary') {
    const enabled = draft.enabled === true
    const count = sources.filter(source => source.enabled === true).length
    return `${enabled ? t('summary.running') : t('summary.paused')} · ${count}`
  }

  if (!form || snapshot?.status === 'loading') return <p className="dc-muted">{t('state.loading')}</p>
  if (snapshot?.status === 'unavailable' || !ready) return <p className="dc-muted">{t('state.unavailable')}</p>

  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline)
  const canSave = dirty && !invalid && snapshot?.writable && !saving

  const save = async (): Promise<void> => {
    if (!form || !canSave) return
    const ops: { op: 'set'; path: string[]; value: unknown }[] = []
    if (draft.enabled !== baseline.enabled) ops.push({ op: 'set', path: ['enabled'], value: draft.enabled === true })
    for (const { key } of NUMBER_FIELDS) {
      if (draft[key] !== baseline[key]) ops.push({ op: 'set', path: [key], value: Number(draft[key]) })
    }
    const beforeProxy = String(baseline.proxyUrl ?? '').trim()
    const nextProxy = String(draft.proxyUrl ?? '').trim()
    if (nextProxy !== beforeProxy) ops.push({ op: 'set', path: ['proxyUrl'], value: nextProxy })
    for (const { key } of MIB_FIELDS) {
      // baseline 与 draft 都是 MiB 草稿值；比较前两边都换算成字节，避免单位错位恒为不等。
      const before = Number(baseline[key]) * MIB
      const next = Number(draft[key]) * MIB
      if (next !== before) ops.push({ op: 'set', path: [key], value: next })
    }
    const beforeRetention = asRecord(baseline.archiveRetentionByCategory)
    for (const category of CATEGORIES) {
      const next = Number(asRecord(draft.archiveRetentionByCategory)[category])
      if (Number.isFinite(next) && next !== Number(beforeRetention[category])) {
        ops.push({ op: 'set', path: ['archiveRetentionByCategory', category], value: next })
      }
    }
    const beforeSources = asSources(baseline.sources)
    sources.forEach((source, index) => {
      if (source.enabled !== beforeSources[index]?.enabled) {
        ops.push({ op: 'set', path: ['sources', String(index), 'enabled'], value: source.enabled === true })
      }
    })
    if (ops.length === 0) return

    setSaving(true)
    try {
      const accepted = await form.mutate(ops, snapshot?.revision)
      setMessage(accepted
        ? { kind: 'ok', text: t('state.saved') }
        : { kind: 'error', text: t('state.rejected') })
    } catch (error) {
      setMessage({ kind: 'error', text: `${t('state.failed')}：${(error as Error).message}` })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="dc-root">
      {message && <p className={`dc-note dc-note-${message.kind}`}>{message.text}</p>}

      <section className="dc-section">
        <h4 className="dc-heading">{t('section.basic')}</h4>

        <div className="dc-row">
          <div className="dc-text">
            <span className="dc-label">{t('field.enabled')}</span>
            <p className="dc-hint">{t('field.enabled.hint')}</p>
          </div>
          <label className="dc-switch">
            <input
              type="checkbox"
              checked={draft.enabled === true}
              disabled={!snapshot?.writable || saving}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
            />
            <span className="dc-track" aria-hidden="true" />
          </label>
        </div>

        {NUMBER_FIELDS.map(({ key, min, max, step, field, hint }) => (
          <div className="dc-row" key={key}>
            <div className="dc-text">
              <label className="dc-label" htmlFor={`dc-${key}`}>{t(field)}</label>
              {hint && <p className="dc-hint">{t(hint)}</p>}
            </div>
            <input
              id={`dc-${key}`}
              className="dc-input"
              type="number"
              min={min}
              max={max}
              step={step}
              value={String(draft[key] ?? '')}
              disabled={!snapshot?.writable || saving}
              onChange={(event) => setDraft({ ...draft, [key]: event.target.value === '' ? '' : Number(event.target.value) })}
            />
          </div>
        ))}

        {MIB_FIELDS.map(({ key, min, max, step, field, hint }) => (
          <div className="dc-row" key={key}>
            <div className="dc-text">
              <label className="dc-label" htmlFor={`dc-${key}`}>{t(field)}</label>
              {hint && <p className="dc-hint">{t(hint)}</p>}
            </div>
            <input
              id={`dc-${key}`}
              className="dc-input"
              type="number"
              min={min}
              step={step}
              {...(key === 'maxBodyBytes' ? { max } : {})}
              value={String(draft[key] ?? '')}
              disabled={!snapshot?.writable || saving}
              onChange={(event) => setDraft({ ...draft, [key]: event.target.value === '' ? '' : Number(event.target.value) })}
            />
          </div>
        ))}
      </section>

      <section className="dc-section">
        <h4 className="dc-heading">{t('section.network')}</h4>
        <div className="dc-row">
          <div className="dc-text">
            <label className="dc-label" htmlFor="dc-proxyUrl">{t('field.proxy')}</label>
            <p className="dc-hint">{t('field.proxy.hint')}</p>
            {proxyError && <p className="dc-hint dc-hint-bad">{t(proxyError)}</p>}
          </div>
          <input
            id="dc-proxyUrl"
            className={`dc-input dc-input-wide${proxyError ? ' dc-input-bad' : ''}`}
            type="text"
            inputMode="url"
            placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:7891"
            value={String(draft.proxyUrl ?? '')}
            disabled={!snapshot?.writable || saving}
            onChange={(event) => setDraft({ ...draft, proxyUrl: event.target.value })}
          />
        </div>
      </section>

      <section className="dc-section">
        <h4 className="dc-heading">{t('section.retentionByCategory')}</h4>
        {CATEGORIES.map((category) => (
          <div className="dc-row" key={category}>
            <div className="dc-text">
              <label className="dc-label" htmlFor={`dc-retention-${category}`}>{t(`browse.category.${category}`)}</label>
            </div>
            <input
              id={`dc-retention-${category}`}
              className="dc-input"
              type="number"
              min={RETENTION_DAYS_MIN}
              max={RETENTION_DAYS_MAX}
              step={1}
              value={String(asRecord(draft.archiveRetentionByCategory)[category] ?? '')}
              disabled={!snapshot?.writable || saving}
              onChange={(event) => {
                const next = { ...asRecord(draft.archiveRetentionByCategory), [category]: event.target.value === '' ? '' : Number(event.target.value) }
                setDraft({ ...draft, archiveRetentionByCategory: next })
              }}
            />
          </div>
        ))}
      </section>

      <section className="dc-section">
        <h4 className="dc-heading">{t('section.sources')}</h4>
        {sources.length === 0 && <p className="dc-muted">{t('sources.empty')}</p>}
        {sources.map((source, index) => (
          <div className="dc-source" key={String(source.id ?? index)}>
            <div className="dc-source-head">
              <div className="dc-text">
                <span className="dc-label">{String(source.label ?? source.id ?? '')}</span>
                <p className="dc-hint">
                  {String(source.id ?? '')} · {String(source.kind ?? '')} · {String(source.category ?? '')}
                </p>
              </div>
              <label className="dc-switch">
                <input
                  type="checkbox"
                  checked={source.enabled === true}
                  disabled={!snapshot?.writable || saving}
                  onChange={(event) => {
                    const next = sources.map((item, itemIndex) => itemIndex === index
                      ? { ...item, enabled: event.target.checked }
                      : item)
                    setDraft({ ...draft, sources: next })
                  }}
                />
                <span className="dc-track" aria-hidden="true" />
              </label>
            </div>
            <p className="dc-hint">
              {source.credentialRef
                ? `${t('sources.credential')}：${source.credentialRef}（由凭据域管理，页面不显示密钥原文）`
                : t('sources.noCredential')}
            </p>
          </div>
        ))}
      </section>

      <section className="dc-section">
        <h4 className="dc-heading">{t('section.archive')}</h4>
        <p className="dc-hint">{t('hint.noCollect')}</p>
      </section>

      <div className="dc-footer">
        <button className="dc-button dc-primary" type="button" disabled={!canSave} onClick={() => { void save() }}>
          {saving ? t('action.saving') : t('action.save')}
        </button>
        <button
          className="dc-button"
          type="button"
          disabled={!dirty || saving}
          onClick={() => { setDraft(clone(baseline)); setMessage(null) }}
        >
          {t('action.discard')}
        </button>
        <span className="dc-muted">{invalid ? t('state.invalid') : dirty ? t('state.unsaved') : ''}</span>
      </div>

      {snapshot?.writable === false && <p className="dc-muted">{t('state.readonly')}</p>}
    </div>
  )
}

export const CONFIG_CSS = `
.dc-root { display: flex; flex-direction: column; gap: 20px; color: inherit; font-size: 14px; }
.dc-section { display: flex; flex-direction: column; gap: 10px; border-top: 1px solid rgba(128,128,128,.25); padding-top: 14px; }
.dc-section:first-of-type { border-top: 0; padding-top: 0; }
.dc-heading { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: .02em; opacity: .75; }
.dc-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 6px 0; }
.dc-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dc-label { font-weight: 500; }
.dc-hint { margin: 0; font-size: 12px; line-height: 1.5; opacity: .62; }
.dc-muted { font-size: 12px; opacity: .62; }
.dc-input { width: 132px; flex: none; padding: 6px 8px; border-radius: 8px; border: 1px solid rgba(128,128,128,.4); background: transparent; color: inherit; font: inherit; }
.dc-input:focus { outline: 2px solid rgba(90,140,255,.55); outline-offset: 1px; }
.dc-switch { position: relative; display: inline-flex; flex: none; cursor: pointer; }
.dc-switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.dc-track { width: 36px; height: 20px; border-radius: 999px; background: rgba(128,128,128,.4); transition: background .15s ease; }
.dc-track::after { content: ""; display: block; width: 16px; height: 16px; margin: 2px; border-radius: 50%; background: #fff; transition: transform .15s ease; }
.dc-switch input:checked + .dc-track { background: #4f7cff; }
.dc-switch input:checked + .dc-track::after { transform: translateX(16px); }
.dc-switch input:disabled + .dc-track { opacity: .5; cursor: default; }
.dc-source { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid rgba(128,128,128,.25); border-radius: 10px; }
.dc-source-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.dc-footer { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dc-button { padding: 7px 14px; border-radius: 8px; border: 1px solid rgba(128,128,128,.4); background: transparent; color: inherit; font: inherit; cursor: pointer; }
.dc-button:disabled { opacity: .45; cursor: default; }
.dc-primary { background: #4f7cff; border-color: #4f7cff; color: #fff; }
.dc-note { margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 13px; }
.dc-note-ok { background: rgba(64,160,96,.14); }
.dc-note-error { background: rgba(220,80,80,.14); }
.dc-note-hint { background: rgba(128,128,128,.12); }
.dc-input-wide { width: 280px; }
.dc-input-bad { border-color: #e05b5b; }
.dc-hint-bad { color: #e05b5b; }
@media (max-width: 640px) {
  .dc-row { flex-direction: column; align-items: stretch; }
  .dc-input-wide { width: 100%; }
}
`
