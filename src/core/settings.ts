/**
 * 配置归一化：把 schemastery 出来的宽松对象收成受信任的 SourceConfig 判别联合。
 *
 * 为什么必须在这里较真：schemastery 只保证「声明过的键类型大致对」，它不知道
 * `kind` 与其余字段的搭配关系。配置在 settings.json 里是手写的，也会被用户直接编辑，
 * 所以真正把「eastmoney 不许带 column」这种事拦下来的，只有这一层。
 *
 * 三条规则：
 *   1. 未知 kind → 丢弃该来源并给出告警（不是静默跳过，否则页面上的来源会莫名消失）；
 *   2. 与本 kind 无关的专属字段 → 丢弃并告警（早先静默忽略，配错了要等采不到数据才发现）；
 *   3. 必填的专属字段缺失（http-json 的 endpoint）→ 丢弃并告警。
 */

import { CATEGORIES, type Category } from './contract.ts'
import {
  isSourceKind, KIND_SPECIFIC_FIELDS, SOURCE_KINDS,
  type SourceCommon, type SourceConfig, type SourceKind,
} from '../sources/types.ts'
import type { QualityRule } from './quality.ts'

export interface NormalizeResult {
  sources: SourceConfig[]
  /** 被丢弃或修正的配置项说明，调用方转成 logger.warn。 */
  warnings: string[]
}

/** 各 kind 的必填专属字段。缺了就没法工作，只能在归一化阶段丢弃。 */
const REQUIRED_SPECIFIC: Partial<Record<SourceKind, readonly string[]>> = {
  'http-json': ['endpoint'],
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : undefined
}

function normalizeRules(value: unknown): QualityRule[] {
  return Array.isArray(value) ? value as QualityRule[] : []
}

function normalizeCommon(raw: Record<string, unknown>): SourceCommon | undefined {
  const id = asString(raw.id)
  const label = asString(raw.label)
  const category = asString(raw.category)
  if (!id || !label) return undefined
  const common: SourceCommon = {
    id,
    label,
    category: (CATEGORIES as readonly string[]).includes(category ?? '')
      ? category as Category
      : 'market',
    enabled: raw.enabled === true,
    rules: normalizeRules(raw.rules),
  }
  const expected = asNumber(raw.expectedIntervalMinutes)
  if (expected !== undefined) common.expectedIntervalMinutes = expected
  const credentialRef = asString(raw.credentialRef)
  if (credentialRef !== undefined) common.credentialRef = credentialRef
  const minIntervalMs = asNumber(raw.minIntervalMs)
  if (minIntervalMs !== undefined) common.minIntervalMs = minIntervalMs
  const maxBodyBytes = asNumber(raw.maxBodyBytes)
  if (maxBodyBytes !== undefined) common.maxBodyBytes = maxBodyBytes
  return common
}

/**
 * 归一化单条来源。
 * @returns 合法的 SourceConfig，或 undefined（附原因）。
 */
export function normalizeSource(raw: unknown): { source?: SourceConfig; warning?: string } {
  if (raw === null || typeof raw !== 'object') return { warning: '来源配置不是对象，已丢弃' }
  const record = raw as Record<string, unknown>
  const id = asString(record.id) ?? '(无 id)'

  if (!isSourceKind(record.kind)) {
    return { warning: `来源 ${id}：未知 kind「${String(record.kind)}」，已丢弃（支持：${SOURCE_KINDS.join(' / ')}）` }
  }
  const kind = record.kind

  const common = normalizeCommon(record)
  if (!common) return { warning: `来源 ${id}：缺少 id 或 label，已丢弃` }

  // 允许的键 = 公共字段 + 本 kind 的专属字段 + kind 自身。
  // 早先漏了 kind，导致每条来源都被警告「字段 kind 不适用」——测试当场抓到了。
  const allowed = new Set<string>([...Object.keys(common), ...KIND_SPECIFIC_FIELDS[kind], 'kind'])
  const ignored = Object.keys(record).filter(key => !allowed.has(key) && record[key] !== undefined)
  const warnings: string[] = []
  if (ignored.length > 0) {
    warnings.push(`来源 ${id}（${kind}）：字段 ${ignored.join(' / ')} 不适用于该类型，已忽略`)
  }

  for (const required of REQUIRED_SPECIFIC[kind] ?? []) {
    if (asString(record[required]) === undefined) {
      return { warning: `来源 ${id}（${kind}）：缺少必填字段 ${required}，已丢弃` }
    }
  }

  const specific: Record<string, unknown> = {}
  for (const field of KIND_SPECIFIC_FIELDS[kind]) {
    const value = record[field]
    if (value === undefined) continue
    if (field === 'klt') {
      const n = asNumber(value)
      if (n !== undefined) specific[field] = n
    } else {
      const text = asString(value)
      if (text !== undefined) specific[field] = text
    }
  }

  const source = { ...common, ...specific, kind } as SourceConfig
  return { source, warning: warnings.length > 0 ? warnings.join('；') : undefined }
}

/** 归一化整个来源列表。顺序保持配置里的顺序。 */
export function normalizeSources(value: unknown): NormalizeResult {
  const list = Array.isArray(value) ? value : []
  const sources: SourceConfig[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const { source, warning } = normalizeSource(item)
    if (warning) warnings.push(warning)
    if (!source) continue
    if (seen.has(source.id)) {
      warnings.push(`来源 ${source.id}：id 重复，后者已忽略`)
      continue
    }
    seen.add(source.id)
    sources.push(source)
  }
  return { sources, warnings }
}
