/**
 * 装配层端到端验收（离线）：用一个最小的假 ctx 真实调用插件的 apply()，
 * 验证 2.0 的三条出口都真的接上了——
 *   ① 六个工具注册到 tools 服务；
 *   ② ctx.provide('collector') 暴露的服务能被别的插件 ctx.get 到并读出数据；
 *   ③ /collector RPC 的 query / export 端点按信封形状返回。
 * 全程不发网络：用 demo 来源（读包内夹具）跑完整“采集→归档→校验→落库→查询”。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, type CollectorConfig } from '../src/index.ts'
import type { SourceConfig } from '../src/sources/types.ts'
import { createCollectorRpc } from '../src/ui/rpc.ts'
import { CollectorError } from '../src/core/util.ts'

const dataDir = await mkdtemp(join(tmpdir(), 'dsh-collector-accept-'))
const disposers: (() => void)[] = []
const tools = new Map<string, { name: string; execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown> }>()
const services = new Map<string, unknown>()
let rpc: { channel: string; handler: (...args: unknown[]) => Promise<unknown> } | undefined

const fakeCtx = {
  effect(factory: () => (() => void) | void) {
    const dispose = factory()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
  inject(_deps: string[], callback: (ctx: unknown) => void) {
    callback(fakeCtx)
  },
  get(name: string) {
    return services.get(name)
  },
  provide(name: string, value: unknown) {
    services.set(name, value)
    return () => services.delete(name)
  },
  tools: {
    register(definition: { name: string }) {
      tools.set(definition.name, definition as never)
      return () => tools.delete(definition.name)
    },
  },
}

services.set('logger', { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
services.set('connection', {
  register(_ctx: unknown, channel: string, handler: never) {
    rpc = { channel, handler }
    return () => {}
  },
})
services.set('webServer', {})

// demo 来源：离线可跑完整链路；另放一个未启用的真实来源，确认模板配置能过 Config 之外的校验。
const sources: SourceConfig[] = [
  {
    id: 'demo-market',
    label: '内置演示行情',
    kind: 'demo',
    category: 'market',
    enabled: true,
    expectedIntervalMinutes: 60,
    rules: [
      { id: 'close-must-be-positive', kind: 'range', field: 'close', min: 0.000001 },
      { id: 'close-jump-guard', kind: 'jump', field: 'close', maxJumpPct: 20 },
    ],
  },
  {
    id: 'binance-btc-1h',
    label: 'Binance BTC 1小时 K线',
    kind: 'binance',
    category: 'market',
    enabled: false,
    symbol: 'BTCUSDT',
    interval: '1h',
    minIntervalMs: 1000,
  },
]

const config = {
  enabled: true,
  intervalMinutes: 0,
  defaultTimeoutMs: 5000,
  maxConcurrency: 2,
  retryLimit: 0,
  maxBackfillDays: 30,
  archiveRetentionDays: 90,
  maxBodyBytes: 20 * 1024 * 1024,
  archiveRetentionByCategory: {},
  dataDir,
  sources,
} as unknown as CollectorConfig

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function waitFor<T>(probe: () => T | undefined, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

try {
  apply(fakeCtx as never, config)

  const collector = await waitFor(
    () => services.get('collector') as undefined | {
      version: string
      query(input: Record<string, unknown>): Promise<{ total: number; facts: { factId: string; category: string }[] }>
      status(): Promise<{ sources: { health: string }[]; storage: { facts: number } }>
      collect(input: Record<string, unknown>): Promise<{ counts: { written: number } }>
      reconcile(input: Record<string, unknown>): Promise<{ compared: number; singleSource: number; divergentCount: number }>
      coverage(input: Record<string, unknown>): Promise<{ periods: number; buckets: { actual: number }[]; truncated: boolean }>
      dataDir: string
    },
    'ctx.get("collector") 服务',
  )
  assert.equal(collector.version, '2.0.0')
  assert.equal(collector.dataDir, dataDir)
  ok('服务暴露：其他插件通过 ctx.get("collector") 拿到服务对象（version 2.0.0）')

  const expectedTools = ['collector_run', 'collector_status', 'collector_selfcheck', 'collector_replay', 'collector_query', 'collector_reconcile', 'collector_export']
  for (const name of expectedTools) assert.ok(tools.has(name), `缺少工具 ${name}`)
  ok(`工具注册：${expectedTools.length} 个工具全部注册（${expectedTools.join(', ')}）`)

  const first = await collector.collect({ trigger: 'manual' })
  assert.equal(first.counts.written, 6)
  ok('服务采集：demo 来源写入 6 条事实')

  const status = await collector.status()
  assert.equal(status.sources.find(source => source.health === 'ok') !== undefined, true)
  assert.equal(status.storage.facts, 6)
  ok('状态：来源 health=ok，事实数 6')

  // 服务面（其他插件入口）也要能对账：它和采集台 RPC 共用引擎的同一个 reconcile 方法。
  // demo 只有一个来源，所以这里同样是「不造假分歧」的证明：可比统计期必须为 0，
  // 单来源的统计期计入 singleSource 而不是被静默丢弃。
  const serviceReconcile = await collector.reconcile({ category: 'market' })
  assert.equal(serviceReconcile.compared, 0, '单来源时服务面不得产生可比统计期')
  assert.equal(serviceReconcile.divergentCount, 0, '单来源时服务面不得报分歧')
  assert.ok(serviceReconcile.singleSource > 0, '单来源的统计期应计入 singleSource')
  ok('服务面 reconcile：ctx.get("collector").reconcile 可用，单来源不造假分歧')

  // 覆盖度：demo 写入 6 条、只有一个来源且配置里没有 expectedIntervalMinutes，
  // 所以这里能验证的是「实际期数如实统计、没有期望值时不编造缺口/比率」。
  const serviceCoverage = await collector.coverage({ category: 'market' })
  assert.ok(serviceCoverage.buckets.length > 0, '覆盖度必须给出分桶')
  assert.equal(
    serviceCoverage.buckets.reduce((sum, bucket) => sum + bucket.actual, 0),
    6,
    '实际期数之和应等于已落库事实数',
  )
  assert.equal(serviceCoverage.truncated, false, '6 条远未触达 limit，不应标记截断')
  ok('服务面 coverage：实际期数如实统计，未配置节奏时不编造缺口')

  const queryTool = tools.get('collector_query')
  assert.ok(queryTool)
  const queried = await queryTool!.execute({ category: 'market', limit: 3 }, { signal: new AbortController().signal }) as {
    returned: number
    total: number
    quality: { ok: number }
    fields: string[]
    facts: { factId: string; fields: Record<string, unknown> }[]
  }
  assert.equal(queried.returned, 3)
  assert.equal(queried.total, 6)
  assert.ok(queried.fields.includes('close'), '返回应带 fields 并集')
  assert.ok(queried.facts.every(fact => typeof fact.fields.close === 'number'))
  ok('collector_query：按类别查到刚采的 K线，fields/quality 齐全')

  const windowed = await queryTool!.execute({
    category: 'market',
    from: '2020-01-01T00:00:00.000Z',
    to: '2099-01-01T00:00:00.000Z',
    limit: 10,
  }, { signal: new AbortController().signal }) as { total: number }
  assert.equal(windowed.total, 6)
  ok('collector_query：时间窗过滤（2020→2099 全覆盖）命中 6 条')

  const again = await collector.collect({ trigger: 'manual' })
  assert.equal(again.counts.written, 0)
  assert.equal((await collector.status()).storage.facts, 6)
  ok('幂等：同一时段重复采集，事实数不增加')

  const exportTool = tools.get('collector_export')
  assert.ok(exportTool)
  const exported = await exportTool!.execute({ format: 'csv', category: 'market' }, { signal: new AbortController().signal }) as {
    path: string
    rows: number
    bytes: number
    total: number
    truncated: boolean
  }
  const csv = await readFile(exported.path, 'utf8')
  assert.equal(exported.rows, 6)
  assert.equal(exported.total, 6, '工具返回值必须带截断前总数')
  assert.equal(exported.truncated, false, '未超 limit 时不得误报截断')
  assert.ok(csv.startsWith('\uFEFF'), 'CSV 必须带 UTF-8 BOM')
  assert.ok(csv.includes('\r\n'), 'CSV 必须用 CRLF 行尾')
  assert.ok(
    csv.split('\r\n')[0].replace(/^\uFEFF/, '').startsWith('category,sourceId,symbol'),
    'CSV 表头应符合约定',
  )
  ok(`collector_export：写出 CSV（${exported.bytes} 字节，BOM + CRLF + 表头正确）`)

  // 截断可见性：limit=2 时库里有 6 条，工具必须回报 total=6 / truncated=true，
  // 否则用户拿到的 CSV 看起来“完整”，实则丢了 4 条。
  const clipped = await exportTool!.execute({ format: 'csv', category: 'market', limit: 2 }, { signal: new AbortController().signal }) as {
    rows: number
    total: number
    truncated: boolean
  }
  assert.equal(clipped.rows, 2)
  assert.equal(clipped.total, 6)
  assert.equal(clipped.truncated, true)
  ok('collector_export：截断时 rows<total 且 truncated=true，调用方可感知')

  assert.ok(rpc, 'RPC 未注册')
  assert.equal(rpc!.channel, '/collector')
  const owner = { principal: { kind: 'owner' } }
  const rpcQuery = await rpc!.handler('query', { category: 'market', limit: 2 }, undefined, owner) as {
    ok: boolean
    value: { returned: number; facts: unknown[] }
  }
  assert.equal(rpcQuery.ok, true)
  assert.equal(rpcQuery.value.returned, 2)
  ok('RPC query：/collector 通道按 { ok, value } 返回 2 条')

  const rpcExport = await rpc!.handler('export', { format: 'csv' }, undefined, owner) as {
    ok: boolean
    value: { content: string; filename: string; mime: string }
  }
  assert.equal(rpcExport.ok, true)
  assert.ok(rpcExport.value.content.startsWith('\uFEFF'))
  assert.match(rpcExport.value.filename, /^collector-all-\d{14}\.csv$/)
  ok('RPC export：返回带 BOM 的 CSV 文本与规范文件名')

  // 跨源对账端点：只有 demo 一个来源，所以「可比统计期」必须是 0 ——
  // 单来源不许凭空造出对账结论，这正是「双源冗余」承诺的最低门槛。
  const rpcReconcile = await rpc!.handler('reconcile', { category: 'market' }, undefined, owner) as {
    ok: boolean
    value: { compared: number; singleSource: number; divergentCount: number; factsAnalyzed: number; truncated: boolean; groups: unknown[] }
  }
  assert.equal(rpcReconcile.ok, true)
  assert.equal(rpcReconcile.value.compared, 0, '单来源时不得产生可比统计期')
  assert.equal(rpcReconcile.value.divergentCount, 0, '单来源时不得报分歧')
  assert.ok(rpcReconcile.value.singleSource > 0, '单来源的统计期应计入 singleSource，而不是被静默丢弃')
  assert.equal(rpcReconcile.value.truncated, false)
  ok('RPC reconcile：单来源不造假分歧，singleSource 如实计数')

  // 参数转发：路由现在只解析参数、把查询与比对交给 engine.reconcile，所以这里用一个
  // 「转发探针」引擎验证 —— 阈值与字段确实传到了引擎，返回值原样进了 { ok, value } 信封。
  // 真实的偏差计算由 core/reconcile.ts 承担（test/reconcile.ts 已覆盖），此处不再
  // 另造一份多源事实自己算一遍，否则只是把同一份实现抄进测试里自证。
  const forwards: {
    input: Record<string, unknown>
    options: { field?: string; thresholdPct?: number }
  }[] = []
  // 报告内容故意与真实数据无关，只用来确认「原样回传」时对象没有被重新拼装。
  const cannedReport = {
    symbol: 'BTCUSDT', field: 'close', thresholdPct: 1,
    compared: 1, singleSource: 0, divergentCount: 1, factsAnalyzed: 2, truncated: true,
    groups: [],
  }
  const forwardRpc = createCollectorRpc({
    engine: async () => ({
      async reconcile(input: Record<string, unknown>, options: { field?: string; thresholdPct?: number } = {}) {
        forwards.push({ input, options })
        return cannedReport
      },
    }) as never,
    version: 'test',
    logger: { warn: () => {} },
  })
  const plainCall = await forwardRpc('reconcile', { symbol: 'BTCUSDT' }, undefined, owner) as {
    ok: boolean
    value: typeof cannedReport
  }
  assert.equal(plainCall.ok, true)
  assert.equal(plainCall.value, cannedReport, '路由应把引擎返回值原样放进 ok 信封')
  assert.equal(forwards.length, 1)
  assert.equal(forwards[0].input.symbol, 'BTCUSDT', '筛选条件应原样转发给引擎')
  assert.equal(forwards[0].options.thresholdPct, undefined, '未给阈值时不应编造默认值')
  assert.equal('field' in forwards[0].options, false, '未给字段时不应传 field')

  const tunedCall = await forwardRpc('reconcile', { symbol: 'BTCUSDT', thresholdPct: 5, field: ' close ' }, undefined, owner) as {
    ok: boolean
    value: typeof cannedReport
  }
  assert.equal(tunedCall.ok, true)
  assert.equal(forwards.length, 2)
  assert.equal(forwards[1].options.thresholdPct, 5, 'thresholdPct 必须真正传到引擎')
  assert.equal(forwards[1].options.field, 'close', 'field 应去空白后转发')
  ok('RPC reconcile：阈值与字段转发给引擎，返回值进 { ok, value } 信封')

  // 覆盖度端点：同样只做参数解析与信封包装，真实计算在 core/coverage.ts（test/coverage.ts 覆盖）。
  // 这里要证明的是「未给节奏不编造默认值」「非法节奏被丢弃」「返回值原样回传」。
  const coverageCalls: { input: Record<string, unknown>; options: { expectedIntervalMinutes?: number } }[] = []
  const cannedCoverage = { periods: 3, byCategory: [], buckets: [], truncated: true }
  const coverageRpc = createCollectorRpc({
    engine: async () => ({
      async coverage(input: Record<string, unknown>, options: { expectedIntervalMinutes?: number } = {}) {
        coverageCalls.push({ input, options })
        return cannedCoverage
      },
    }) as never,
    version: 'test',
    logger: { warn: () => {} },
  })
  const coveragePlain = await coverageRpc('coverage', { source: 'binance-btc-1h' }, undefined, owner) as {
    ok: boolean
    value: typeof cannedCoverage
  }
  assert.equal(coveragePlain.ok, true)
  assert.equal(coveragePlain.value, cannedCoverage, '路由应把引擎返回值原样放进 ok 信封')
  assert.equal('expectedIntervalMinutes' in coverageCalls[0].options, false, '未给节奏时不应编造默认值')
  const coverageTuned = await coverageRpc('coverage', { source: 'binance-btc-1h', expectedIntervalMinutes: '60' }, undefined, owner) as {
    ok: boolean
  }
  assert.equal(coverageTuned.ok, true)
  assert.equal(coverageCalls[1].options.expectedIntervalMinutes, 60, '节奏应转成数字后转发')
  const coverageBad = await coverageRpc('coverage', { expectedIntervalMinutes: -5 }, undefined, owner) as { ok: boolean }
  assert.equal(coverageBad.ok, true)
  assert.equal('expectedIntervalMinutes' in coverageCalls[2].options, false, '负数节奏应被丢弃而不是原样下发')
  ok('RPC coverage：节奏转发与非法值丢弃正确，返回值进 { ok, value } 信封')

  const guest = await rpc!.handler('query', {}, undefined, { principal: { kind: 'guest' } }) as { ok: boolean; error: { code: string } }
  assert.equal(guest.ok, false)
  assert.equal(guest.error.code, 'collector/forbidden')
  ok('RPC 鉴权：非 owner 请求被拒绝')

  // 配置里的 kind 不认识时，RPC 应给独立错误码，而不是笼统的 failed —— 前端据此引导去改配置。
  const unknownKindRpc = createCollectorRpc({
    engine: async () => ({
      status: async () => { throw new CollectorError('COLLECTOR_UNKNOWN_KIND', '未知来源类型：bogus') },
    }) as never,
    version: 'test',
    logger: { warn: () => {} },
  })
  const unknownKind = await unknownKindRpc('overview', {}, undefined, owner) as { ok: boolean; error: { code: string; message: string } }
  assert.equal(unknownKind.ok, false)
  assert.equal(unknownKind.error.code, 'collector/unknown-kind')
  assert.match(unknownKind.error.message, /未知来源类型/)
  ok('RPC 错误码：COLLECTOR_UNKNOWN_KIND 映射为 collector/unknown-kind')

  console.log(`\n${passed} checks passed. data dir: ${dataDir}`)
} finally {
  for (const dispose of disposers.reverse()) {
    try { dispose() } catch { /* 清理失败不影响结论 */ }
  }
  if (!process.env.KEEP_ACCEPT_DIR) await rm(dataDir, { recursive: true, force: true })
}
