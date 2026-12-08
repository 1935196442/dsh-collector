/**
 * 质量校验：结构无效、明确违反来源约束、可疑异常三级。
 * 规则全部来自来源配置，不假设“负价格”“零成交量”对每个来源都成立。
 */

import type { CandidateFact, QualityVerdict } from './contract.ts'

export type RuleKind = 'required' | 'range' | 'jump' | 'invariant'

export interface QualityRule {
  id: string
  kind: RuleKind
  field?: string
  min?: number
  max?: number
  maxJumpPct?: number
  /**
   * `invariant` 的右操作数字段。
   *
   * 为什么不做成专门的 `ohlc` 规则：K 线内部约束是「两个字段之间的大小关系」这一族
   * （high ≥ low、close ≤ high、close ≥ low、high ≥ open…），拆成通用二元比较后
   * 新增约束只是加一条配置，不用再改校验器。配置侧只需要一个 other + op。
   */
  other?: string
  /** `invariant` 的比较方向，默认 `gte`。 */
  op?: 'gte' | 'lte' | 'gt' | 'lt'
}

export interface QualityDecision {
  decision: 'ok' | 'suspicious' | 'reject'
  verdict: QualityVerdict
  reason?: { code: string; message: string; rule?: string; value?: unknown }
}

function fieldValue(fact: CandidateFact, field: string | undefined): unknown {
  if (!field) return undefined
  if (field in fact.fields) return fact.fields[field]
  const direct = (fact as unknown as Record<string, unknown>)[field]
  return direct
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

/** 把值渲染成能看出类型的形式，便于定位脏数据（`true` 和 `"true"` 要能区分开）。 */
function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `数组${JSON.stringify(value)}`
  if (value === null) return 'null'
  if (typeof value === 'object') return `对象${JSON.stringify(value)}`
  return String(value)
}

/**
 * 严格取数值：只接受 number 与「十进制数字字符串」。
 *
 * 不能直接用 Number()，它对下面这些都返回有限数，脏数据会被静默放行：
 *   Number(true) === 1        Number([5]) === 5      Number([]) === 0
 *   Number("0x10") === 16     Number("") === 0       Number("1e3") === 1000（这个反而可接受）
 * 所以这里自己卡：布尔、数组、对象、空串、0x/0b/0o 进制前缀、Infinity 一律返回 undefined。
 */
function strictNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  // 只认十进制（允许正负号、小数、科学计数），拒绝 0x / 0b / 0o 及其他进制写法。
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return undefined
  const numeric = Number(text)
  return Number.isFinite(numeric) ? numeric : undefined
}

/**
 * 校验一条候选事实。
 * @param fact 解析后的候选事实。
 * @param rules 该来源声明的规则。
 * @param previous 同一自然键上一条事实的字段，用于跳变判断。
 * @param previousNumeric 取上一版数值的辅助函数（缺省读 fields[field]）。
 */
export function validateFact(
  fact: CandidateFact,
  rules: QualityRule[],
  previous?: Record<string, unknown>,
): QualityDecision {
  if (!fact.naturalKey || fact.naturalKey.trim() === '') {
    return {
      decision: 'reject',
      verdict: { status: 'ok', rules: [] },
      reason: { code: 'STRUCTURE_INVALID', message: '自然键缺失，无法确定事实身份' },
    }
  }

  const suspicious: string[] = []

  for (const rule of rules) {
    if (rule.kind === 'required') {
      const value = fieldValue(fact, rule.field)
      if (isBlank(value)) {
        return {
          decision: 'reject',
          verdict: { status: 'ok', rules: [] },
          reason: {
            code: 'STRUCTURE_INVALID',
            message: `必需字段缺失：${rule.field ?? '(未命名)'}`,
            rule: rule.id,
          },
        }
      }
      continue
    }

    if (rule.kind === 'range') {
      const value = fieldValue(fact, rule.field)
      if (isBlank(value)) continue
      const numeric = strictNumber(value)
      if (numeric === undefined) {
        return {
          decision: 'reject',
          verdict: { status: 'ok', rules: [] },
          reason: {
            code: 'STRUCTURE_INVALID',
            message: `字段 ${rule.field ?? ''} 不是数值：${describeValue(value)}`,
            rule: rule.id,
          },
        }
      }
      if ((rule.min !== undefined && numeric < rule.min) || (rule.max !== undefined && numeric > rule.max)) {
        return {
          decision: 'reject',
          verdict: { status: 'ok', rules: [] },
          reason: {
            code: 'CONSTRAINT_VIOLATED',
            message: `字段 ${rule.field ?? ''} 超出允许范围：${numeric}`,
            rule: rule.id,
            value: numeric,
          },
        }
      }
      continue
    }

    if (rule.kind === 'invariant') {
      const left = fieldValue(fact, rule.field)
      const right = fieldValue(fact, rule.other)
      // 任一缺失/非数值就跳过：要求"必须有值"是 required 的职责，
      // 混进来会让所有不带该字段的来源（例如新闻）整批被拒。
      if (isBlank(left) || isBlank(right)) continue
      const a = strictNumber(left)
      const b = strictNumber(right)
      if (a === undefined || b === undefined) continue
      const op = rule.op ?? 'gte'
      const satisfied = op === 'gte' ? a >= b : op === 'lte' ? a <= b : op === 'gt' ? a > b : a < b
      if (!satisfied) {
        return {
          decision: 'reject',
          verdict: { status: 'ok', rules: [] },
          reason: {
            code: 'CONSTRAINT_VIOLATED',
            message: `字段 ${rule.field ?? ''} 与 ${rule.other ?? ''} 不满足 ${op}：${a} / ${b}`,
            rule: rule.id,
            value: a,
          },
        }
      }
      continue
    }

    if (rule.kind === 'jump' && previous) {
      const value = strictNumber(fieldValue(fact, rule.field))
      const before = strictNumber(rule.field ? previous[rule.field] : undefined)
      if (value === undefined || before === undefined || before === 0) continue
      const changePct = Math.abs((value - before) / before) * 100
      if (rule.maxJumpPct !== undefined && changePct > rule.maxJumpPct) {
        suspicious.push(rule.id)
      }
    }
  }

  return {
    decision: suspicious.length > 0 ? 'suspicious' : 'ok',
    verdict: { status: suspicious.length > 0 ? 'suspicious' : 'ok', rules: suspicious },
  }
}
