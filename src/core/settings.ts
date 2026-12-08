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
  EXPECTED_INTERVAL_MINUTES_MAX, EXPECTED_INTERVAL_MINUTES_MIN,
  MAX_BODY_BYTES_MAX, MAX_BODY_BYTES_MIN,
  MIN_INTERVAL_MS_MAX, MIN_INTERVAL_MS_MIN,
} from './limits.ts'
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

/**
 * 把一个宽松数值收进 [min, max]：只认有限数（判据与 asNumber 一致）；落在区间内原样
 * 返回；越界钳到边界并附一条告警。
 *
 * 为什么越界是钳制而不是丢弃：这些都是可调参数，整条来源丢掉等于配置白写；钳到边界
 * 既能挡住 0 / 负数引发的除零、不限流、响应全量截断，又保留来源本身。钳制不静默——
 * 用户必须知道原配置没生效，所以告警随结果一起返回，最终由 normalizeSource 汇总。
 * 没配（undefined / 非有限数）时返回 undefined，不塞默认值、也不告警。
 */
function normalizeRange(
  value: unknown,
  field: string,
  sourceId: string,
  min: number,
  max: number,
): { value: number | undefined; warning?: string } {
  const n = asNumber(value)
  if (n === undefined) return { value: undefined }
  if (n >= min && n <= max) return { value: n }
  const clamped = Math.min(max, Math.max(min, n))
  return {
    value: clamped,
    warning: `来源 ${sourceId}：${field} 超出允许范围 [${min}, ${max}]，已钳制为 ${clamped}`,
  }
}

/** 规则种类：与 `QualityRule.kind` 保持同步。 */
const RULE_KINDS = ['required', 'range', 'jump', 'invariant'] as const

/** `invariant` 的比较方向，与 `QualityRule.op` 保持同步。 */
const INVARIANT_OPS = ['gte', 'lte', 'gt', 'lt'] as const

/**
 * 质量规则的逐项校验。
 *
 * 为什么不能直接 `value as QualityRule[]`：配置是手写 JSON，用户会写成
 * `{"kind":"rnage"}`、`{"kind":"range","min":"5","max":3}`、`{"kind":"jump"}` 这种。
 * 直接断言等于把它们原样交给 `validateFact`，那里的行为是：
 *   - `kind` 不认识的规则：for 循环里三个 if 都不命中 → 静默跳过，等于规则不存在；
 *   - `range` 缺 field：`fieldValue` 返回 undefined → `isBlank` 为真 → `continue`，静默放行；
 *   - `range` 的 min 是 `"5"`（字符串）：`numeric < "5"` 走隐式转换，"abc" 会得到 NaN，
 *     比较恒为 false → 上下限形同虚设；
 *   - `jump` 缺 maxJumpPct：条件恒不成立 → 永远不报可疑。
 * 这些错都只表现为“校验好像没生效”，不报错、不告警，排查代价极高。
 * 所以这里逐条卡死，坏的**丢弃并告警**（沿用本文件既有的 warnings 机制），好的原样保留（含原 id，
 * 因为 `quality.rules` 里上报的就是这个 id）。
 */
function normalizeRules(value: unknown, sourceId: string): { rules: QualityRule[]; warnings: string[] } {
  if (value === undefined || value === null) return { rules: [], warnings: [] }
  if (!Array.isArray(value)) {
    return { rules: [], warnings: [`来源 ${sourceId}：rules 不是数组，已忽略全部规则`] }
  }

  const rules: QualityRule[] = []
  const warnings: string[] = []
  const seen = new Set<string>()

  for (const item of value) {
    if (item === null || typeof item !== 'object') {
      warnings.push(`来源 ${sourceId}：rules 里有一项不是对象，已丢弃（${JSON.stringify(item)}）`)
      continue
    }
    const raw = item as Record<string, unknown>
    const id = asString(raw.id)
    if (!id) {
      warnings.push(`来源 ${sourceId}：有一条规则缺少非空 id，已丢弃`)
      continue
    }
    if (seen.has(id)) {
      // 同 id 会在 quality.rules 里重名，无法区分是哪条触发，直接丢弃后来的。
      warnings.push(`来源 ${sourceId}：规则 id「${id}」重复，后者已丢弃`)
      continue
    }

    const kind = raw.kind
    if (typeof kind !== 'string' || !(RULE_KINDS as readonly string[]).includes(kind)) {
      warnings.push(
        `来源 ${sourceId}：规则「${id}」的 kind「${String(kind)}」无效，已丢弃（支持：${RULE_KINDS.join(' / ')}）`,
      )
      continue
    }

    const field = asString(raw.field)
    const rule: QualityRule = { id, kind: kind as QualityRule['kind'] }

    if (kind === 'required') {
      // required 靠 field 判断“必填项是否缺失”，没有 field 就没有意义。
      if (!field) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（required）缺少 field，已丢弃`)
        continue
      }
      rule.field = field
    } else if (kind === 'range') {
      if (!field) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（range）缺少 field，已丢弃`)
        continue
      }
      const min = raw.min === undefined ? undefined : asNumber(raw.min)
      const max = raw.max === undefined ? undefined : asNumber(raw.max)
      if (raw.min !== undefined && min === undefined) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（range）的 min 不是有限数，已丢弃`)
        continue
      }
      if (raw.max !== undefined && max === undefined) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（range）的 max 不是有限数，已丢弃`)
        continue
      }
      if (min === undefined && max === undefined) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（range）min / max 都没给，已丢弃`)
        continue
      }
      if (min !== undefined && max !== undefined && min > max) {
        // 上下限反了会让每条数据都越界，必然是全量 reject —— 明显是配置笔误。
        warnings.push(`来源 ${sourceId}：规则「${id}」（range）的 min(${min}) > max(${max})，已丢弃`)
        continue
      }
      rule.field = field
      if (min !== undefined) rule.min = min
      if (max !== undefined) rule.max = max
    } else if (kind === 'jump') {
      // jump：拿上一版同字段比较，必须同时有 field 和正的 maxJumpPct。
      if (!field) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（jump）缺少 field，已丢弃`)
        continue
      }
      const maxJumpPct = asNumber(raw.maxJumpPct)
      if (maxJumpPct === undefined || maxJumpPct <= 0) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（jump）的 maxJumpPct 缺失或不为正数，已丢弃`)
        continue
      }
      rule.field = field
      rule.maxJumpPct = maxJumpPct
    } else {
      // invariant：字段间的二元比较（high ≥ low、close ≤ high…）。
      // field / other / op 三者缺一都不可推断：op 猜错会把「恒通过」和「全量拒收」这两种
      // 极端结果伪装成正常配置，所以不设隐式默认，缺 op 直接丢弃并告警。
      const other = asString(raw.other)
      if (!field) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（invariant）缺少 field，已丢弃`)
        continue
      }
      if (!other) {
        warnings.push(`来源 ${sourceId}：规则「${id}」（invariant）缺少 other，已丢弃`)
        continue
      }
      if (other === field) {
        // 自己和自己比：gte/lte/gt/lt 里只有 gt/lt 恒不成立，其余恒成立，都是配置笔误。
        warnings.push(`来源 ${sourceId}：规则「${id}」（invariant）的 other 与 field 相同（${field}），已丢弃`)
        continue
      }
      const op = raw.op
      if (typeof op !== 'string' || !(INVARIANT_OPS as readonly string[]).includes(op)) {
        warnings.push(
          `来源 ${sourceId}：规则「${id}」（invariant）的 op「${String(op)}」无效，已丢弃（支持：${INVARIANT_OPS.join(' / ')}）`,
        )
        continue
      }
      rule.field = field
      rule.other = other
      rule.op = op as QualityRule['op']
    }

    seen.add(id)
    rules.push(rule)
  }

  return { rules, warnings }
}

function normalizeCommon(raw: Record<string, unknown>): { common?: SourceCommon; warnings: string[] } {
  const id = asString(raw.id)
  const label = asString(raw.label)
  const category = asString(raw.category)
  if (!id || !label) return { warnings: [] }
  const rules = normalizeRules(raw.rules, id)
  const warnings: string[] = [...rules.warnings]
  const common: SourceCommon = {
    id,
    label,
    category: (CATEGORIES as readonly string[]).includes(category ?? '')
      ? category as Category
      : 'market',
    enabled: raw.enabled === true,
    rules: rules.rules,
  }
  // 三个数值字段都走区间钳制；没配就保持 undefined（不塞默认值、不告警），越界才钳制并告警。
  const expected = normalizeRange(
    raw.expectedIntervalMinutes, 'expectedIntervalMinutes', id,
    EXPECTED_INTERVAL_MINUTES_MIN, EXPECTED_INTERVAL_MINUTES_MAX,
  )
  if (expected.value !== undefined) {
    common.expectedIntervalMinutes = expected.value
    if (expected.warning) warnings.push(expected.warning)
  }
  const credentialRef = asString(raw.credentialRef)
  if (credentialRef !== undefined) common.credentialRef = credentialRef
  const minIntervalMs = normalizeRange(
    raw.minIntervalMs, 'minIntervalMs', id,
    MIN_INTERVAL_MS_MIN, MIN_INTERVAL_MS_MAX,
  )
  if (minIntervalMs.value !== undefined) {
    common.minIntervalMs = minIntervalMs.value
    if (minIntervalMs.warning) warnings.push(minIntervalMs.warning)
  }
  const maxBodyBytes = normalizeRange(
    raw.maxBodyBytes, 'maxBodyBytes', id,
    MAX_BODY_BYTES_MIN, MAX_BODY_BYTES_MAX,
  )
  if (maxBodyBytes.value !== undefined) {
    common.maxBodyBytes = maxBodyBytes.value
    if (maxBodyBytes.warning) warnings.push(maxBodyBytes.warning)
  }
  return { common, warnings }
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

  const normalized = normalizeCommon(record)
  const common = normalized.common
  if (!common) return { warning: `来源 ${id}：缺少 id 或 label，已丢弃` }

  // 允许的键 = 公共字段 + 本 kind 的专属字段 + kind 自身。
  // 早先漏了 kind，导致每条来源都被警告「字段 kind 不适用」——测试当场抓到了。
  const allowed = new Set<string>([...Object.keys(common), ...KIND_SPECIFIC_FIELDS[kind], 'kind'])
  const ignored = Object.keys(record).filter(key => !allowed.has(key) && record[key] !== undefined)
  // 规则级告警先放进来：它们描述的是「这条来源的配置有毛病」，和字段级告警同一去向。
  const warnings: string[] = [...normalized.warnings]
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
