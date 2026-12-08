/** 跨源对账纯函数测试：只读计算，不碰存储与网络。 */

import assert from 'node:assert/strict'
import { reconcileFacts } from '../src/core/reconcile.ts'
import type { QueryFactView } from '../src/core/queryContract.ts'

function fact(sourceId: string, period: string, close: unknown, revision = 1): QueryFactView {
  return {
    factId: `${sourceId}-${revision}`,
    revision,
    category: 'market',
    sourceId,
    symbol: 'BTCUSDT',
    naturalKey: `${sourceId}|${period}`,
    observedAt: period,
    period,
    collectedAt: '2026-11-30T00:00:00.000Z',
    ingestedAt: '2026-11-30T00:00:00.000Z',
    rawArchiveId: 'x',
    quality: { status: 'ok', rules: [] },
    fields: { close },
  }
}

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

// 1. 两源一致：comparison=1、无分歧、偏差 0
const same = reconcileFacts(
  [fact('binance', 'P1', 100), fact('okx', 'P1', 100)],
  { symbol: 'BTCUSDT' },
)
assert.equal(same.compared, 1)
assert.equal(same.divergentCount, 0)
assert.equal(same.groups[0].spreadPct, 0)
ok('两源数值一致：偏差 0，不计分歧')

// 2. 两源分歧 2%：默认阈值 1% 判为分歧
const diff = reconcileFacts(
  [fact('binance', 'P1', 100), fact('okx', 'P1', 102)],
  { symbol: 'BTCUSDT' },
)
assert.equal(diff.groups[0].spreadPct, 2)
assert.equal(diff.divergentCount, 1)
ok('两源偏差 2%：默认阈值 1% 判为分歧')

// 3. 阈值可放宽：同样 2% 在 5% 阈值下不算分歧
const lax = reconcileFacts(
  [fact('binance', 'P1', 100), fact('okx', 'P1', 102)],
  { symbol: 'BTCUSDT', thresholdPct: 5 },
)
assert.equal(lax.divergentCount, 0)
assert.equal(lax.thresholdPct, 5)
ok('阈值放宽到 5%：2% 偏差不计分歧')

// 4. 单来源统计期：不参与对账，计入 singleSource
const single = reconcileFacts(
  [fact('binance', 'P1', 100), fact('binance', 'P2', 101)],
  { symbol: 'BTCUSDT' },
)
assert.equal(single.compared, 0)
assert.equal(single.singleSource, 2)
assert.equal(single.groups.length, 0)
ok('单来源统计期：不计入对账，单独计数')

// 5. 同来源多 revision：只取最新 revision，不制造假分歧
const revs = reconcileFacts(
  [fact('binance', 'P1', 100, 1), fact('binance', 'P1', 101, 2), fact('okx', 'P1', 101)],
  { symbol: 'BTCUSDT' },
)
assert.equal(revs.compared, 1)
assert.equal(revs.groups[0].observations.length, 2)
assert.equal(revs.groups[0].observations.find(o => o.sourceId === 'binance')?.value, 101)
assert.equal(revs.divergentCount, 0)
ok('同来源多 revision：取最新一版，不造成假分歧')

// 6. 非数值字段跳过；min=0 不除零
const odd = reconcileFacts(
  [fact('binance', 'P1', 'N/A'), fact('okx', 'P1', 10), fact('binance', 'P2', 0), fact('okx', 'P2', 5)],
  { symbol: 'BTCUSDT' },
)
assert.equal(odd.compared, 1, 'P1 的一方非数值，不构成对账')
assert.equal(odd.groups[0].period, 'P2')
assert.equal(odd.groups[0].spreadPct, 500, 'min=0 时以 1 为分母：5/1*100=500')
assert.equal(odd.factsAnalyzed, 3, 'factsAnalyzed 只数有 period 且字段为数值的事实，非数值不计')
ok('非数值跳过、min=0 不除零、factsAnalyzed 语义准确')

// 7. 自定义字段：比对 fields.vwap 而非 close
const custom = reconcileFacts([
  { ...fact('binance', 'P1', 999), fields: { close: 999, vwap: 50 } },
  { ...fact('okx', 'P1', 999), fields: { close: 999, vwap: 55 } },
], { symbol: 'BTCUSDT', field: 'vwap' })
assert.equal(custom.field, 'vwap')
assert.equal(custom.groups[0].spreadPct, 10)
ok('自定义比对字段生效')

// 8. 截断可见性：输入事实被 limit 截断时必须如实透出，不能假装覆盖全量
const clipped = reconcileFacts(
  [fact('binance', 'P1', 100), fact('okx', 'P1', 103)],
  { symbol: 'BTCUSDT', truncated: true },
)
assert.equal(clipped.truncated, true)
assert.equal(clipped.factsAnalyzed, 2)
const notClipped = reconcileFacts([fact('binance', 'P1', 100)], { symbol: 'BTCUSDT' })
assert.equal(notClipped.truncated, false)
assert.equal(notClipped.factsAnalyzed, 1)
ok('对账截断信号：truncated 与 factsAnalyzed 如实透出')

// 9. 跨类别不串源：同一 symbol+period 分属 market 与 holdings 时不得当成两个来源
const crossCategory = reconcileFacts([
  { ...fact('binance', 'P1', 100), category: 'market' },
  { ...fact('okx', 'P1', 130), category: 'holdings' },
], { symbol: 'BTCUSDT' })
assert.equal(crossCategory.compared, 0, '不同类别不得互相比对')
assert.equal(crossCategory.singleSource, 2, '两个类别各自只有一个来源，应各自计入 singleSource')
assert.equal(crossCategory.divergentCount, 0)
ok('跨类别不串源：market 与 holdings 分开对账')

// 10. 跨标的不串源：同一类别、同一统计期内不同标的不得互相当成「两个来源」
//     工具层按 symbol 查询，所以以前暴露不出来；数据浏览页允许不筛标的，
//     一旦分桶键漏掉 symbol，BTC 与 ETH 的同周期收盘价就会被算成一个天大的分歧。
const crossSymbol = reconcileFacts([
  { ...fact('binance', 'P1', 100), symbol: 'BTCUSDT' },
  { ...fact('okx', 'P1', 30000), symbol: 'ETHUSDT' },
], { symbol: '' })
assert.equal(crossSymbol.compared, 0, '不同标的不得互相比对')
assert.equal(crossSymbol.singleSource, 2, '两个标的各自只有一个来源，应各自计入 singleSource')
assert.equal(crossSymbol.divergentCount, 0)
ok('跨标的不串源：BTC 与 ETH 分开对账')

// 11. 分组要带标的：界面靠它标出「哪一条分歧」
const withSymbol = reconcileFacts(
  [fact('binance', 'P1', 100), fact('okx', 'P1', 102)],
  { symbol: 'BTCUSDT' },
)
assert.equal(withSymbol.groups[0].symbol, 'BTCUSDT', '分组必须带回标的，否则界面无法定位分歧')
ok('分组带回标的')

// 12. 工具层：注册到 registerCollectorTools，symbol 必填；只读（假引擎只有 query，没有 collect）
{
  const { registerCollectorTools } = await import('../src/tools.ts')
  const tools = new Map<string, { name: string; execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown> }>()
  const fakeRegistry = {
    register(definition: { name: string; execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown> }) {
      tools.set(definition.name, definition)
      return () => {}
    },
  }
  const queryCalls: Record<string, unknown>[] = []
  const fakeEngine = {
    dataDir: '/tmp/none',
    async query(input: Record<string, unknown>) {
      queryCalls.push(input)
      return {
        generatedAt: 'x', filters: input, total: 2, returned: 2, truncated: false,
        order: 'desc', fields: ['close'], quality: { ok: 2, suspicious: 0, sources: ['binance', 'okx'] },
        facts: [fact('binance', 'P1', 100), fact('okx', 'P1', 103)],
        source: 'index',
      }
    },
  }
  registerCollectorTools(fakeRegistry as never, fakeEngine as never)
  const tool = tools.get('collector_reconcile')!
  assert.ok(tool, 'collector_reconcile 应注册成功')

  let rejected = false
  try {
    await tool.execute({}, { signal: new AbortController().signal })
  } catch {
    rejected = true
  }
  assert.equal(rejected, true, '缺少 symbol 必须被参数校验拒绝')
  assert.equal(queryCalls.length, 0, '非法参数不得触发查询')

  const report = await tool.execute({ symbol: 'btcusdt', thresholdPct: 1 }, { signal: new AbortController().signal }) as {
    symbol: string
    divergentCount: number
    compared: number
    truncated: boolean
    factsAnalyzed: number
  }
  assert.equal(report.symbol, 'BTCUSDT', 'symbol 应规范化为大写')
  assert.equal(report.compared, 1)
  assert.equal(report.divergentCount, 1, '3% 偏差应判为分歧')
  assert.equal(report.truncated, false, 'query.truncated=false 时对账不得误报截断')
  assert.equal(report.factsAnalyzed, 2)
  assert.equal(queryCalls.length, 1, '只读工具应只调用一次 query，不触发采集')
  ok('工具层：symbol 必填、只读、分歧可检出')

  // query 被 limit 截断时，对账报告必须如实带出 truncated=true
  const clippedEngine = {
    dataDir: '/tmp/none',
    async query(input: Record<string, unknown>) {
      return {
        generatedAt: 'x', filters: input, total: 99, returned: 1, truncated: true,
        order: 'desc', fields: ['close'], quality: { ok: 1, suspicious: 0, sources: ['binance'] },
        facts: [fact('binance', 'P1', 100)],
        source: 'index',
      }
    },
  }
  const clippedTools = new Map<string, { name: string; execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown> }>()
  registerCollectorTools({
    register(definition: { name: string; execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown> }) {
      clippedTools.set(definition.name, definition)
      return () => {}
    },
  } as never, clippedEngine as never)
  const clippedReport = await clippedTools.get('collector_reconcile')!.execute(
    { symbol: 'BTCUSDT' },
    { signal: new AbortController().signal },
  ) as { truncated: boolean }
  assert.equal(clippedReport.truncated, true, 'query 截断时对账报告必须透出 truncated=true')
  ok('工具层：query 截断时对账如实报告 truncated')
}

console.log(`\n${passed} checks passed.`)
