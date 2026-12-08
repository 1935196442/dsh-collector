/**
 * 离线测试：CSV 公式注入防护 + JSON 保持原值。纯函数，不读写磁盘、不联网。
 * 跑法（打包后用 node 执行）：
 *   node build.mjs --test
 *   node test/export.mjs
 */

import assert from 'node:assert/strict'
import { buildCsv, buildJson } from '../src/core/export.ts'
import type { QueryFactView, QueryResult } from '../src/core/queryContract.ts'

function makeFact(fields: Record<string, unknown>): QueryFactView {
  return {
    factId: 'f-export',
    revision: 1,
    category: 'market',
    sourceId: 's1',
    naturalKey: 'k-export',
    collectedAt: '2026-11-30T00:00:00.000Z',
    ingestedAt: '2026-11-30T00:00:00.000Z',
    rawArchiveId: 'arch-export',
    quality: { status: 'ok', rules: [] },
    fields,
  }
}

function makeResult(fields: Record<string, unknown>): QueryResult {
  return {
    generatedAt: '2026-11-30T00:00:00.000Z',
    filters: {},
    total: 1,
    returned: 1,
    truncated: false,
    order: 'desc',
    fields: Object.keys(fields),
    quality: { ok: 1, suspicious: 0, sources: ['s1'] },
    facts: [makeFact(fields)],
    source: 'scan',
  }
}

/** 取最后一行数据里探针列 v 的单元格（含 RFC4180 引号），不耦合固定列布局。 */
function csvCell(value: unknown): string {
  const payload = buildCsv(makeResult({ v: value }))
  const line = payload.content.replace(/^\uFEFF/, '').trimEnd().split('\r\n').at(-1) as string
  if (line.endsWith('"')) {
    const open = line.lastIndexOf('"', line.length - 2)
    return line.slice(open)
  }
  return line.slice(line.lastIndexOf(',') + 1)
}

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

// 1. 公式起始字符 =：字符串加防护前缀
assert.equal(csvCell('=1+1'), "'=1+1")
ok('=1+1 → 前置单引号防护')

// 2. 公式起始字符 +：注意 +3 是纯数值会放行，这里是带表达式的 + 号开头
assert.equal(csvCell('+SUM(A1)'), "'+SUM(A1)")
ok('+SUM(A1) → 前置单引号防护')

// 3. 公式起始字符 @
assert.equal(csvCell('@cmd'), "'@cmd")
ok('@cmd → 前置单引号防护')

// 4. 负数纯数值字符串放行，不加前缀（否则 Excel 求和会变成 0）
assert.equal(csvCell('-1.5'), '-1.5')
ok('字符串 -1.5 是纯数值，不加前缀')

// 5. - 开头但不是数值：-INFINITY 必须加前缀
assert.equal(csvCell('-INFINITY'), "'-INFINITY")
ok('-INFINITY 不是纯数值，加前缀防护')

// 6. 含逗号的公式：前缀在引号之内，整体走 RFC4180 引号
assert.equal(csvCell('=1+1, 有逗号'), `"'=1+1, 有逗号"`)
ok('含逗号公式 → 前缀在引号内："\'=1+1, 有逗号"')

// 7. 同值走 buildJson：必须是原文，不带防护前缀（JSON 给程序处理，加前缀会破坏数据）
const jsonPayload = buildJson(makeResult({ v: '=1+1' }))
const parsedJson = JSON.parse(jsonPayload.content) as QueryResult
assert.equal(parsedJson.facts[0].fields.v, '=1+1')
ok('buildJson 保持原值，=1+1 无前缀')

// 8. number 类型的 -1.5：typeof 不是 string，不触发防护
assert.equal(csvCell(-1.5), '-1.5')
ok('number -1.5 不触发防护')

// 9. 其余纯数值字符串放行：+3、.5、1e-3
assert.equal(csvCell('+3'), '+3')
assert.equal(csvCell('.5'), '.5')
assert.equal(csvCell('1e-3'), '1e-3')
ok('纯数值字符串 +3 / .5 / 1e-3 放行')

// 10. 空字符串 / null / undefined 不触发防护
assert.equal(csvCell(''), '')
assert.equal(csvCell(null), '')
assert.equal(csvCell(undefined), '')
ok('空字符串 / null / undefined 不触发防护')

// 11. 截断信号随 payload 透出：文件正文不带提示，但调用方能拿到 total/truncated
const truncatedResult: QueryResult = { ...makeResult({ v: 1 }), total: 7, returned: 1, truncated: true }
const truncatedCsv = buildCsv(truncatedResult)
const truncatedJson = buildJson(truncatedResult)
assert.equal(truncatedCsv.rows, 1)
assert.equal(truncatedCsv.total, 7)
assert.equal(truncatedCsv.truncated, true)
assert.equal(truncatedJson.total, 7)
assert.equal(truncatedJson.truncated, true)
assert.equal(/截断|truncated|total：7/.test(truncatedCsv.content), false, 'CSV 正文不得塞入提示，避免破坏表格结构')
ok('截断信号 total/truncated 随 payload 透出，CSV 正文保持干净')

// 12. 未截断时信号如实为 false
const fullCsv = buildCsv(makeResult({ v: 2 }))
assert.equal(fullCsv.truncated, false)
assert.equal(fullCsv.total, 1)
ok('未截断时 truncated=false、total=rows')

console.log(`\n${passed} checks passed.`)
