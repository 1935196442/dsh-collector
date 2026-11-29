/**
 * 质量校验：结构无效、明确违反来源约束、可疑异常三级。
 * 规则全部来自来源配置，不假设“负价格”“零成交量”对每个来源都成立。
 */

import type { CandidateFact, QualityVerdict } from './contract.ts'

export type RuleKind = 'required' | 'range' | 'jump'

export interface QualityRule {
  id: string
  kind: RuleKind
  field?: string
  min?: number
  max?: number
  maxJumpPct?: number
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
      const numeric = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(numeric)) {
        return {
          decision: 'reject',
          verdict: { status: 'ok', rules: [] },
          reason: {
            code: 'STRUCTURE_INVALID',
            message: `字段 ${rule.field ?? ''} 不是数值：${String(value)}`,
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

    if (rule.kind === 'jump' && previous) {
      const value = Number(fieldValue(fact, rule.field))
      const before = Number(rule.field ? previous[rule.field] : undefined)
      if (!Number.isFinite(value) || !Number.isFinite(before) || before === 0) continue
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
