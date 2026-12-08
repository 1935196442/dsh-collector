/**
 * 二元不变量规则（`invariant`）测试。
 *
 * 为什么单独成文件：K 线内部一致性（high ≥ low、close 落在 [low, high] 内）是
 * 数据可用性的底线——一条 high < low 的 K 线会让图表画出倒影、让对账算出假偏差。
 * 这类规则此前完全缺失，本文件把它钉死在纯函数层，不依赖存储与网络。
 */

import assert from 'node:assert/strict'
import { validateFact, type QualityRule } from '../src/core/quality.ts'
import type { CandidateFact } from '../src/core/contract.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

function fact(fields: Record<string, unknown>): CandidateFact {
  return { naturalKey: 'k1', symbol: 'BTCUSDT', fields }
}

/** 一套生产用的 K 线不变量：最高不低于最低、收盘不越过最高、收盘不低于最低。 */
const ohlcRules: QualityRule[] = [
  { id: 'high-gte-low', kind: 'invariant', field: 'high', other: 'low', op: 'gte' },
  { id: 'close-lte-high', kind: 'invariant', field: 'close', other: 'high', op: 'lte' },
  { id: 'close-gte-low', kind: 'invariant', field: 'close', other: 'low', op: 'gte' },
]

// 1. 正常 K 线：三条不变量全部满足，结论仍是 ok
{
  const decision = validateFact(fact({ open: 100, high: 105, low: 98, close: 103 }), ohlcRules)
  assert.equal(decision.decision, 'ok')
  assert.deepEqual(decision.verdict, { status: 'ok', rules: [] })
  ok('正常 K 线通过全部不变量')
}

// 2. high < low：必须拒收，且错误码是 CONSTRAINT_VIOLATED（不是结构错误）
{
  const decision = validateFact(fact({ open: 100, high: 97, low: 98, close: 99 }), ohlcRules)
  assert.equal(decision.decision, 'reject')
  assert.equal(decision.reason?.code, 'CONSTRAINT_VIOLATED')
  assert.equal(decision.reason?.rule, 'high-gte-low')
  assert.match(decision.reason?.message ?? '', /high.*low.*gte/)
  ok('high < low 被拒收，错误码与命中规则可定位')
}

// 3. close 高于 high：只有这一条应该被拦，说明规则是逐条独立判定的
{
  const decision = validateFact(fact({ open: 100, high: 101, low: 98, close: 104 }), ohlcRules)
  assert.equal(decision.decision, 'reject')
  assert.equal(decision.reason?.rule, 'close-lte-high')
  ok('close 越过 high 被单独拦下')
}

// 4. close 低于 low：同上，方向不能写反
{
  const decision = validateFact(fact({ open: 100, high: 105, low: 98, close: 96 }), ohlcRules)
  assert.equal(decision.decision, 'reject')
  assert.equal(decision.reason?.rule, 'close-gte-low')
  ok('close 跌破 low 被单独拦下')
}

// 5. 字段缺失时跳过而不是拒收：新闻、宏观事实没有 high/low，不能被 K 线规则误杀
{
  const decision = validateFact(fact({ title: '某条新闻' }), ohlcRules)
  assert.equal(decision.decision, 'ok', '缺字段必须跳过，不能拒收')
  ok('缺字段跳过：不误杀非 K 线来源')
}

// 6. 非数值字段同样跳过，且不能让整批解析抛错
{
  const decision = validateFact(fact({ open: 100, high: 'N/A', low: 98, close: 99 }), ohlcRules)
  assert.equal(decision.decision, 'ok', '非数值由 range 规则负责，invariant 不越权')
  ok('非数值跳过，职责不与 range 规则重叠')
}

// 7. 严格大于：op=gt 时相等应当被拒
{
  const strict: QualityRule[] = [{ id: 'high-gt-low', kind: 'invariant', field: 'high', other: 'low', op: 'gt' }]
  assert.equal(validateFact(fact({ high: 100, low: 100 }), strict).decision, 'reject')
  assert.equal(validateFact(fact({ high: 101, low: 100 }), strict).decision, 'ok')
  ok('op=gt 严格比较：相等即违反')
}

// 8. 规则配置缺 other 时不崩、不误判
{
  const broken: QualityRule[] = [{ id: 'no-other', kind: 'invariant', field: 'high' }]
  const decision = validateFact(fact({ high: 100, low: 98 }), broken)
  assert.equal(decision.decision, 'ok', 'other 缺失应静默跳过，而不是把所有记录判错')
  ok('配置缺 other 时安全跳过')
}

// 9. 与 jump 规则共存：不变量违反是拒收，跳变是可疑，拒收优先
{
  const both: QualityRule[] = [
    { id: 'high-gte-low', kind: 'invariant', field: 'high', other: 'low', op: 'gte' },
    { id: 'close-jump-guard', kind: 'jump', field: 'close', maxJumpPct: 20 },
  ]
  const decision = validateFact(fact({ high: 97, low: 98, close: 200 }), both, { close: 100 })
  assert.equal(decision.decision, 'reject', '拒收优先于可疑')
  assert.equal(decision.reason?.rule, 'high-gte-low')
  ok('不变量拒收优先于跳变可疑')
}

// 10. 数值可以用十进制字符串给出（东财等接口常返回字符串）
{
  const decision = validateFact(fact({ open: '100.5', high: '105.2', low: '98.1', close: '103.4' }), ohlcRules)
  assert.equal(decision.decision, 'ok')
  ok('数字字符串同样参与不变量比较')
}

console.log(`\n${passed} checks passed.`)
