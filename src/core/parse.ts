/** 解析与标准化：只做字段映射、时间规范化与单位/符号保真，不判断事实重要性。 */

import type { CandidateFact, Category, FactRecord } from './contract.ts'
import { CONTRACT_VERSION, PARSER_VERSION } from './contract.ts'
import { parseTimestamp } from './util.ts'

export type FactInput = Omit<FactRecord, 'keyHash' | 'factId' | 'revision'>

export interface NormalizeContext {
  sourceId: string
  category: Category
  collectedAt: string
  archiveId: string
  defaultUnit?: string
}

function cleanFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue
    out[key] = typeof value === 'string' ? value.trim() : value
  }
  return out
}

export function normalizeFact(candidate: CandidateFact, context: NormalizeContext): FactInput {
  const observedAt = candidate.observedAt
    ? parseTimestamp(candidate.observedAt, 'observedAt').toISOString()
    : undefined
  const publishedAt = candidate.publishedAt
    ? parseTimestamp(candidate.publishedAt, 'publishedAt').toISOString()
    : undefined

  return {
    contractVersion: CONTRACT_VERSION,
    parserVersion: PARSER_VERSION,
    category: context.category,
    sourceId: context.sourceId,
    naturalKey: candidate.naturalKey,
    symbol: candidate.symbol ? candidate.symbol.trim().toUpperCase() : undefined,
    unit: candidate.unit ?? context.defaultUnit,
    observedAt,
    sourceTime: candidate.sourceTime,
    publishedAt,
    period: candidate.period,
    collectedAt: context.collectedAt,
    ingestedAt: new Date().toISOString(),
    rawArchiveId: context.archiveId,
    quality: { status: 'ok', rules: [] },
    fields: cleanFields(candidate.fields),
  }
}
