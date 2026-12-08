/**
 * 第二步（P1）回归测试：五项已修复缺陷的固定用例，防止回退。
 *
 * 1. quality 严格数值：true / [5] / "0x10" / "" / 对象必须判为「不是数值」，不能放行。
 * 2. httpJson 的 fields：null、数组、空对象、缺 key 必须报错，不能静默落空事实。
 * 3. quality 统计口径：ok + suspicious 必须等于 total，不能只算截断后的样本。
 * 4. 时间戳时区：不带时区的时间串一律按 UTC，不能随部署机时区漂移。
 * 5. 前端纳入类型检查：由 tsconfig.client.json 保证，这里只做配置存在性断言。
 *
 * 只跑本地临时目录，不发网络请求。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateFact, type QualityRule } from '../src/core/quality.ts'
import { createHttpJsonAdapter } from '../src/sources/httpJson.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { runQuery } from '../src/core/query.ts'
import { FileStore } from '../src/core/store.ts'
import { parseTimestamp, assertIsoBound, isCollectorError } from '../src/core/util.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

function factWith(fields: Record<string, unknown>) {
  return { naturalKey: 'k-1', fields }
}

const rangeClose: QualityRule[] = [{ id: 'close-in-range', kind: 'range', field: 'close', min: 0, max: 1e9 }]

// ---------------------------------------------------------------------------
// 1. quality 严格数值
// ---------------------------------------------------------------------------

// 旧实现 Number(true) === 1、Number([5]) === 5、Number("0x10") === 16，全部落在 [0,1e9] 内被判 ok。
for (const [label, value] of [
  ['布尔 true', true],
  ['布尔 false', false],
  ['单元素数组 [5]', [5]],
  ['空数组 []', []],
  ['十六进制串 "0x10"', '0x10'],
  ['二进制串 "0b101"', '0b101'],
  ['对象 {v:5}', { v: 5 }],
  ['非数字串 "abc"', 'abc'],
] as const) {
  const decision = validateFact(factWith({ close: value }), rangeClose)
  assert.equal(decision.decision, 'reject', `${label} 应被判为不是数值`)
  assert.equal(decision.reason?.code, 'STRUCTURE_INVALID', `${label} 的错误码应为 STRUCTURE_INVALID`)
  assert.match(String(decision.reason?.message), /不是数值/, `${label} 的提示应说明不是数值`)
}
ok('quality 严格数值：布尔/数组/对象/十六进制/非数字串 8 种脏值全部拒绝')

// 空白串走的是「缺失跳过」分支（与字段完全缺省一致），这是既有语义，保持不变；
// 真正兜住空值的是 required 规则，这里单独验一下它确实会拒。
const blankSkipped = validateFact(factWith({ close: '   ' }), rangeClose)
assert.equal(blankSkipped.decision, 'ok', '空白串在 range 规则下按缺失跳过')
const blankRequired = validateFact(factWith({ close: '   ' }), [{ id: 'need-close', kind: 'required', field: 'close' }])
assert.equal(blankRequired.decision, 'reject')
assert.equal(blankRequired.reason?.code, 'STRUCTURE_INVALID')
ok('quality 严格数值：空白串在 range 下按缺失跳过，在 required 下被拒（语义一致）')

// 合法的数值写法不能误伤。
for (const [label, value] of [
  ['数字 5', 5],
  ['整数字符串 "5"', '5'],
  ['小数串 "5.25"', '5.25'],
  ['带正号 "+7"', '+7'],
  ['科学计数串 "1e3"', '1e3'],
  ['带空白 " 42 "', ' 42 '],
  ['前导小数点 ".5"', '.5'],
] as const) {
  const decision = validateFact(factWith({ close: value }), rangeClose)
  assert.equal(decision.decision, 'ok', `${label} 应通过（实际 ${decision.decision}）`)
}
ok('quality 严格数值：7 种合法数值写法（整数/小数/正号/科学计数/空白/前导点）照常通过')

// 负数写法本身合法，只是区间 [0,1e9] 容不下；换成能容纳负数的区间必须通过。
const signedRange: QualityRule[] = [{ id: 'pct', kind: 'range', field: 'pct', min: -100, max: 100 }]
assert.equal(validateFact(factWith({ pct: '-3' }), signedRange).decision, 'ok', '负数串 "-3" 在合法区间内应通过')
assert.equal(validateFact(factWith({ pct: -3 }), signedRange).decision, 'ok', '数字 -3 同样通过')
assert.equal(validateFact(factWith({ pct: '-300' }), signedRange).decision, 'reject', '越界负数仍要拒')
ok('quality 严格数值：负数串在允许负值的区间内正常通过，越界仍拒')

// 超出范围仍然要拒，且错误码是 CONSTRAINT_VIOLATED（没有被严格校验误改成结构错误）。
const overRange = validateFact(factWith({ close: 2e9 }), rangeClose)
assert.equal(overRange.decision, 'reject')
assert.equal(overRange.reason?.code, 'CONSTRAINT_VIOLATED')
ok('quality 严格数值：数值合法但越界时仍报 CONSTRAINT_VIOLATED')

// jump 规则同样不能拿布尔当数值算出假跳变。
const jumpRules: QualityRule[] = [{ id: 'jump-close', kind: 'jump', field: 'close', maxJumpPct: 10 }]
const jumpTrue = validateFact(factWith({ close: true }), jumpRules, { close: 100 })
assert.equal(jumpTrue.decision, 'ok', '布尔值不应参与跳变计算')
const jumpReal = validateFact(factWith({ close: 200 }), jumpRules, { close: 100 })
assert.equal(jumpReal.decision, 'suspicious', '真实 100% 跳变仍要判可疑')
ok('quality 严格数值：jump 规则不把布尔当数值，但真实跳变仍判可疑')

// ---------------------------------------------------------------------------
// 2. httpJson 的 fields 校验
// ---------------------------------------------------------------------------

const adapter = createHttpJsonAdapter({
  id: 'hj',
  kind: 'http-json',
  category: 'news',
  endpoint: 'https://example.invalid/feed',
  qualityRules: [],
  enabled: true,
} as never)

function parse(payload: unknown) {
  // ParseContext 是改造后新增的必填参数。这里给一个固定 fetchedAt，
  // 让解析结果的时间基准可复现（不依赖当前时钟）。
  return adapter.parse(Buffer.from(JSON.stringify(payload), 'utf8'), {
    fetchedAt: '2026-11-30T00:00:00.000Z',
  })
}

const badFields: Array<[string, unknown]> = [
  ['fields 为 null', { records: [{ key: { a: 1 }, fields: null }] }],
  ['fields 为数组', { records: [{ key: { a: 1 }, fields: [1, 2] }] }],
  ['fields 为空对象', { records: [{ key: { a: 1 }, fields: {} }] }],
  ['fields 缺失', { records: [{ key: { a: 1 } }] }],
  ['key 为 null', { records: [{ key: null, fields: { v: 1 } }] }],
  ['key 缺失', { records: [{ fields: { v: 1 } }] }],
  ['record 为 null', { records: [null] }],
  ['record 为数组', { records: [[1, 2]] }],
]
for (const [label, payload] of badFields) {
  assert.throws(() => parse(payload), /records\[0\]/, `${label} 应当报错`)
}
ok('httpJson fields：null/数组/空对象/缺失 key/坏 record 共 8 种非法记录全部报错')

const good = parse({
  records: [
    { key: { code: 'A' }, observedAt: '2026-11-30T00:00:00.000Z', symbol: 'X', fields: { v: 1 } },
    { key: { code: 'B' }, fields: { v: 2, note: 'ok' } },
  ],
})
assert.equal(good.length, 2)
assert.deepEqual(good[0].fields, { v: 1 })
assert.equal(good[1].symbol, undefined)
ok('httpJson fields：合法记录照常解析，可选字段缺失不受影响')

// ---------------------------------------------------------------------------
// 3. quality 统计口径
// ---------------------------------------------------------------------------

const dir = await mkdtemp(join(tmpdir(), 'collector-p1b-'))
try {
  const store = new FileStore({ root: dir })
  await store.init()

  const total = 30
  const suspiciousCount = 9
  for (let i = 0; i < total; i += 1) {
    const suspicious = i < suspiciousCount
    const input = normalizeFact(
      { naturalKey: `n-${i}`, observedAt: `2026-11-30T00:${String(i % 60).padStart(2, '0')}:00.000Z`, fields: { v: i } },
      { sourceId: 's1', category: 'news', collectedAt: '2026-11-30T00:00:00.000Z', archiveId: `arch-${i}` },
    )
    await store.writeFact({ ...input, quality: { status: suspicious ? 'suspicious' : 'ok', rules: suspicious ? ['r'] : [] } })
  }

  // limit 只取 5 条：旧实现会让 ok + suspicious === 5，看似 100% 干净。
  const page = await runQuery(store, { limit: 5 })
  assert.equal(page.total, total, `total 应为 ${total}`)
  assert.equal(page.returned, 5)
  assert.equal(page.truncated, true)
  assert.equal(page.quality.suspicious, suspiciousCount, `可疑数应为 ${suspiciousCount}（全部命中口径）`)
  assert.equal(page.quality.ok, total - suspiciousCount)
  assert.equal(page.quality.ok + page.quality.suspicious, page.total, 'ok + suspicious 必须等于 total')
  ok('quality 统计口径：limit=5、命中 30 条时，ok+suspicious 仍等于 total（不是样本数）')

  // 时间跨度也必须覆盖全部命中，不能只覆盖返回的那一页。
  assert.equal(page.quality.spanFrom, '2026-11-30T00:00:00.000Z')
  assert.equal(page.quality.spanTo, '2026-11-30T00:29:00.000Z')
  ok('quality 统计口径：时间跨度覆盖全部命中，不受分页影响')

  // 不同分页位置拿到同一份统计。
  const page2 = await runQuery(store, { limit: 5, order: 'desc' })
  assert.deepEqual(
    { ok: page2.quality.ok, suspicious: page2.quality.suspicious, total: page2.total },
    { ok: page.quality.ok, suspicious: page.quality.suspicious, total: page.total },
  )
  ok('quality 统计口径：不同分页/排序下统计结果一致')
} finally {
  await rm(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 4. 时间戳时区
// ---------------------------------------------------------------------------

// 这些输入在任何时区的机器上都必须解析成同一个 UTC 时刻。
const utcCases: Array<[string, string, string]> = [
  ['带空格无时区', '2026-11-30 10:00:00', '2026-11-30T10:00:00.000Z'],
  ['带 T 无时区', '2026-11-30T10:00:00', '2026-11-30T10:00:00.000Z'],
  ['带毫秒无时区', '2026-11-30 10:00:00.500', '2026-11-30T10:00:00.500Z'],
  ['纯日期', '2026-11-30', '2026-11-30T00:00:00.000Z'],
  ['显式 Z', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00.000Z'],
  ['显式 +08:00', '2026-11-30T18:00:00+08:00', '2026-11-30T10:00:00.000Z'],
  ['显式 -0500', '2026-11-30T05:00:00-0500', '2026-11-30T10:00:00.000Z'],
]
for (const [label, input, expected] of utcCases) {
  const iso = parseTimestamp(input, 'observedAt').toISOString()
  assert.equal(iso, expected, `${label}：${input} 应解析为 ${expected}，实际 ${iso}`)
}
ok('时间戳时区：7 种写法解析结果固定为 UTC，不随机器时区漂移')

// 数字时间戳：秒 / 毫秒都要认，且语义不变（期望值现算，不手写，避免算错）。
const seconds = Date.UTC(2026, 10, 30, 10, 40, 0) / 1000
assert.equal(parseTimestamp(seconds, 't').toISOString(), '2026-11-30T10:40:00.000Z')
assert.equal(parseTimestamp(seconds * 1000, 't').toISOString(), '2026-11-30T10:40:00.000Z')
assert.equal(parseTimestamp(seconds, 't').getTime(), parseTimestamp(seconds * 1000, 't').getTime(), '秒与毫秒应得同一时刻')
ok('时间戳时区：数字时间戳（秒/毫秒）行为保持不变')

// 微秒时间戳：旧实现按毫秒处理会算出万年后的年份（甚至让 toISOString 抛 RangeError）。
const micros = 1_790_000_000_000_000
const microsIso = parseTimestamp(micros, 't').toISOString()
assert.equal(microsIso, new Date(micros / 1000).toISOString(), '微秒应除以 1000 换算成毫秒')
assert.match(microsIso, /^2026-/, `微秒应落在 2026 年附近，实际 ${microsIso}`)
ok('时间戳量级：微秒时间戳按微秒识别，不溢出年份')

// 纳秒时间戳：超出秒/毫秒阈值后再除 1e6，不能被 Date 上限吞掉。
const nanos = 1_790_000_000_000_000_000
const nanosIso = parseTimestamp(nanos, 't').toISOString()
assert.equal(nanosIso, new Date(nanos / 1e6).toISOString(), '纳秒应除以 1e6 换算成毫秒')
assert.match(nanosIso, /^2026-/, `纳秒应落在 2026 年附近，实际 ${nanosIso}`)
ok('时间戳量级：纳秒时间戳按纳秒识别，不溢出年份')

// 非法数值必须给明确错误，而不是 new Date(NaN) 后由 toISOString 抛 RangeError。
assert.throws(
  () => parseTimestamp(Number.NaN, 'observedAt').toISOString(),
  error => error instanceof Error
    && error.name !== 'RangeError'
    && isCollectorError(error, 'COLLECTOR_INVALID_TIMESTAMP')
    && /observedAt/.test(error.message),
)
ok('时间戳量级：非法数值抛 CollectorError 而不是 RangeError')

// 非法输入仍然抛错。
assert.throws(() => parseTimestamp('不是时间', 'observedAt'), /不是可解释的时间/)
assert.throws(() => parseTimestamp('', 'observedAt'), /不是可解释的时间/)
ok('时间戳时区：非法输入照常抛错')

// 查询边界同样走 UTC 归一。
assert.equal(assertIsoBound('2026-11-30 10:00:00', 'from')?.toISOString(), '2026-11-30T10:00:00.000Z')
assert.equal(assertIsoBound('2026-11-30T10:00:00+08:00', 'from')?.toISOString(), '2026-11-30T02:00:00.000Z')
assert.equal(assertIsoBound(undefined, 'from'), undefined)
ok('时间戳时区：查询边界 from/to 同样按 UTC 归一，显式偏移不被改写')

// ---------------------------------------------------------------------------
// 5. 前端类型检查配置
// ---------------------------------------------------------------------------

const clientTsconfig = JSON.parse(await readFile(new URL('../tsconfig.client.json', import.meta.url), 'utf8'))
assert.equal(clientTsconfig.compilerOptions.jsx, 'react-jsx')
assert.ok(clientTsconfig.compilerOptions.lib.includes('DOM'), '前端检查需包含 DOM lib')
assert.ok(
  clientTsconfig.include.some((pattern: string) => pattern.includes('src/client')),
  '前端检查必须包含 src/client',
)
const rootTsconfig = JSON.parse(await readFile(new URL('../tsconfig.json', import.meta.url), 'utf8'))
assert.ok(
  !rootTsconfig.include.includes('src/client/**/*.tsx'),
  '主配置不要混入 DOM 依赖，前端单独一份 tsconfig',
)
ok('前端类型检查：tsconfig.client.json 覆盖 src/client，jsx/lib/include 配置齐备')

console.log(`\n${passed} regression checks passed.`)
