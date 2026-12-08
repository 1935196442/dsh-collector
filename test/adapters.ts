/**
 * 适配器离线测试：只解析包内 fixtures 真实响应，不发任何网络请求。
 * 跑法：
 *   node build.mjs --test --out tmp/adapters/lib
 *   node tmp/build-adapters-test.mjs
 *   node test/adapters.mjs
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type { CandidateFact } from '../src/core/contract.ts'
import { DEFAULT_SOURCES } from '../src/sources/templates.ts'
import { createAdapter } from '../src/sources/registry.ts'
import type { SourceConfig, SourceKind } from '../src/sources/types.ts'

const FIXTURE_ROOT = '../fixtures/'

interface Case {
  name: string
  fixture: string
  config: SourceConfig
  expectCount: number
  /** fields 必须是有限数值。 */
  numericFields: string[]
  /** 时间字段：observedAt 或 publishedAt。 */
  timeField: 'observedAt' | 'publishedAt'
}

function sourceById(id: string): SourceConfig {
  const hit = DEFAULT_SOURCES.find((item) => item.id === id)
  if (!hit) throw new Error(`模板来源不存在：${id}`)
  return hit
}

// 新三类来源用内联配置：模板由另一位同事维护，测试不依赖模板 id 的落地顺序。
const BINANCE_FUNDING_CONFIG: SourceConfig = {
  id: 'binance-btc-funding', label: 'Binance BTC 资金费率', kind: 'binance-deriv',
  category: 'derivatives', enabled: false, symbol: 'BTCUSDT', dataset: 'funding', interval: '1h',
}
const BINANCE_OI_CONFIG: SourceConfig = {
  id: 'binance-btc-oi', label: 'Binance BTC 持仓量', kind: 'binance-deriv',
  category: 'derivatives', enabled: false, symbol: 'BTCUSDT', dataset: 'openInterest', interval: '5m',
}
const OKX_FUNDING_CONFIG: SourceConfig = {
  id: 'okx-btc-funding', label: 'OKX BTC 资金费率', kind: 'okx-deriv',
  category: 'derivatives', enabled: false, symbol: 'BTC-USDT-SWAP', dataset: 'funding', interval: '1H',
}
const OKX_OI_CONFIG: SourceConfig = {
  id: 'okx-btc-oi', label: 'OKX BTC 持仓量', kind: 'okx-deriv',
  category: 'derivatives', enabled: false, symbol: 'BTC-USDT-SWAP', dataset: 'openInterest', interval: '5m',
}
const EM_QUOTE_CONFIG: SourceConfig = {
  id: 'em-quote-000001', label: '上证指数快照', kind: 'em-quote',
  category: 'market', enabled: false, secid: '1.000001',
}

const CASES: Case[] = [
  {
    name: 'binance BTC 1h K线',
    fixture: 'binance-klines.json',
    config: sourceById('binance-btc-1h'),
    expectCount: 100,
    numericFields: ['open', 'high', 'low', 'close', 'volume', 'turnover', 'trades'],
    timeField: 'observedAt',
  },
  {
    name: 'okx BTC 1h K线',
    fixture: 'okx-candles.json',
    config: sourceById('okx-btc-1h'),
    expectCount: 100,
    numericFields: ['open', 'high', 'low', 'close', 'volume', 'turnover'],
    timeField: 'observedAt',
  },
  {
    name: 'eastmoney 上证指数日线',
    fixture: 'eastmoney-kline.json',
    config: sourceById('em-index-000001'),
    expectCount: 100,
    numericFields: ['open', 'close', 'high', 'low', 'volume', 'turnover', 'amplitude'],
    timeField: 'observedAt',
  },
  {
    name: 'em-news 财经新闻',
    fixture: 'eastmoney-news.json',
    config: sourceById('em-news-caijing'),
    expectCount: 20,
    numericFields: [],
    timeField: 'publishedAt',
  },
  {
    name: 'em-macro CPI 月度',
    fixture: 'eastmoney-macro-cpi.json',
    config: sourceById('em-macro-cpi'),
    expectCount: 20,
    numericFields: ['NATIONAL_SAME', 'NATIONAL_BASE', 'NATIONAL_SEQUENTIAL', 'NATIONAL_ACCUMULATE'],
    timeField: 'observedAt',
  },
  {
    name: 'binance-deriv BTC 资金费率',
    fixture: 'binance-funding.json',
    config: BINANCE_FUNDING_CONFIG,
    expectCount: 4,
    numericFields: ['fundingRate'],
    timeField: 'observedAt',
  },
  {
    name: 'binance-deriv BTC 持仓量',
    fixture: 'binance-open-interest.json',
    config: BINANCE_OI_CONFIG,
    // 夹具第 4 行缺 sumOpenInterestValue：名义价值是独立指标，缺了只丢该列，
    // 持仓量本身仍是有效观测，所以 5 条都留下。
    expectCount: 5,
    numericFields: ['openInterest'],
    timeField: 'observedAt',
  },
  {
    name: 'okx-deriv BTC 资金费率',
    fixture: 'okx-funding.json',
    config: OKX_FUNDING_CONFIG,
    expectCount: 4,
    numericFields: ['fundingRate', 'realizedRate'],
    timeField: 'observedAt',
  },
  {
    name: 'okx-deriv BTC 持仓量',
    fixture: 'okx-open-interest.json',
    config: OKX_OI_CONFIG,
    // 夹具第 4 行成交额是 null：那一列缺失但持仓量本身仍是有效观测，
    // 所以 5 行都要留下（只有带值的 4 行有 turnover），绝不把 null 换算成 0。
    expectCount: 5,
    numericFields: ['openInterest'],
    timeField: 'observedAt',
  },
  {
    name: 'em-quote 上证指数快照',
    fixture: 'eastmoney-quote.json',
    config: EM_QUOTE_CONFIG,
    expectCount: 1,
    numericFields: ['open', 'high', 'low', 'close', 'volume', 'turnover', 'prevClose'],
    timeField: 'observedAt',
  },
]

/** 自然键里禁止出现的易变值字段名（价格/成交量/抓取时间等）。 */
const BANNED_KEY_TOKENS = ['close', 'price', 'volume', 'quotevolume', 'amount', 'amplitude', 'fetchedat']

async function loadFixture(name: string): Promise<Buffer | undefined> {
  try {
    return await readFile(new URL(`${FIXTURE_ROOT}${name}`, import.meta.url))
  } catch {
    return undefined
  }
}

function factTime(fact: CandidateFact, field: 'observedAt' | 'publishedAt'): string {
  const stamp = field === 'observedAt' ? fact.observedAt : fact.publishedAt
  if (!stamp) throw new Error(`时间戳缺失（${field}）`)
  return stamp
}

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function runCase(item: Case): Promise<void> {
  const body = await loadFixture(item.fixture)
  if (!body) {
    console.log(`SKIP ${item.name}：fixture 缺失（${item.fixture}），未伪造样本`)
    return
  }

  const adapter = createAdapter(item.config)
  const facts = adapter.parse(body, { fetchedAt: '2026-11-30T08:00:00.000Z' })

  assert.equal(facts.length, item.expectCount, `${item.name}：解析条数不符`)
  ok(`${item.name}：解析 ${facts.length} 条，条数符合预期`)

  for (const fact of facts) {
    for (const field of item.numericFields) {
      const value = fact.fields[field]
      assert.equal(typeof value, 'number', `${item.name}：字段 ${field} 不是数值：${String(value)}`)
      assert.ok(Number.isFinite(value), `${item.name}：字段 ${field} 非有限数值：${String(value)}`)
    }
    const stamp = factTime(fact, item.timeField)
    const parsed = Date.parse(stamp)
    assert.ok(!Number.isNaN(parsed), `${item.name}：时间戳非法：${stamp}`)
    assert.notEqual(new Date(parsed).toISOString(), 'Invalid Date')
  }
  ok(`${item.name}：关键字段类型正确，时间戳可转为合法 ISO`)

  // 同一 body 解析两次，自然键必须完全一致（幂等身份稳定）。
  const factsAgain = adapter.parse(body, { fetchedAt: '2026-11-30T08:00:00.000Z' })
  assert.deepEqual(
    facts.map((fact) => fact.naturalKey),
    factsAgain.map((fact) => fact.naturalKey),
    `${item.name}：重复解析自然键不一致`,
  )
  ok(`${item.name}：重复解析自然键完全一致`)

  // 自然键不得夹带价格/成交量/抓取时间等易变值。
  for (const fact of facts) {
    const lower = fact.naturalKey.toLowerCase()
    for (const token of BANNED_KEY_TOKENS) {
      assert.ok(!lower.includes(token), `${item.name}：自然键含易变字段 ${token}：${fact.naturalKey}`)
    }
  }
  ok(`${item.name}：自然键不含价格/成交量/抓取时间等易变值`)

  // 窗口过滤：取排序后中间相邻两个时点，只保留落在窗口内的记录。
  // 老夹具 100 条时固定下标 3/6 没问题；新夹具只有 4 条，快照更是一天只有 1 条，
  // 固定下标会越界，所以改成按样本量收敛下标；多记录用例的子集/边界断言强度不变。
  const stamps = facts.map((fact) => Date.parse(factTime(fact, item.timeField))).sort((a, b) => a - b)
  if (stamps.length >= 2) {
    const lower = Math.min(stamps.length - 2, Math.floor((stamps.length - 1) / 2))
    const from = new Date(stamps[lower])
    const to = new Date(stamps[lower + 1])
    const windowed = adapter.parse(body, { fetchedAt: '2026-11-30T08:00:00.000Z', from, to })
    assert.ok(windowed.length >= 1 && windowed.length < facts.length, `${item.name}：窗口过滤未生效`)
    for (const fact of windowed) {
      const t = Date.parse(factTime(fact, item.timeField))
      assert.ok(t >= from.getTime() && t <= to.getTime(), `${item.name}：窗口外记录被保留：${factTime(fact, item.timeField)}`)
    }
    ok(`${item.name}：from/to 窗口过滤生效（保留 ${windowed.length}/${facts.length} 条）`)
  } else {
    // 单条快照无法要求「真子集」：窗口外必须 0 条、窗口内必须 1 条，仍是双向断言。
    const outside = new Date(stamps[0] - 1000)
    const outsideFacts = adapter.parse(body, { fetchedAt: '2026-11-30T08:00:00.000Z', to: outside })
    assert.equal(outsideFacts.length, 0, `${item.name}：窗口外的快照被保留`)
    const inside = adapter.parse(body, {
      fetchedAt: '2026-11-30T08:00:00.000Z',
      from: new Date(stamps[0] - 1000),
      to: new Date(stamps[0] + 1000),
    })
    assert.equal(inside.length, 1, `${item.name}：窗口内的快照被误丢`)
    ok(`${item.name}：单条快照的窗口过滤生效（窗口外 0 条 / 窗口内 1 条）`)
  }
}

// ---- registry：全部 10 种 kind 都能造出适配器；真实适配器都实现 probe ------

const REGISTRY_CASES: Array<{ config: SourceConfig; kind: SourceKind }> = [
  {
    kind: 'demo',
    config: { id: 'demo-market', label: '内置演示行情', kind: 'demo', category: 'market', enabled: true },
  },
  {
    kind: 'http-json',
    config: {
      id: 'http-json-demo',
      label: '通用 JSON 示例',
      kind: 'http-json',
      category: 'market',
      enabled: true,
      endpoint: 'https://example.com/api?from={from}&to={to}',
    },
  },
  { kind: 'binance', config: sourceById('binance-btc-1h') },
  { kind: 'okx', config: sourceById('okx-btc-1h') },
  { kind: 'eastmoney', config: sourceById('em-index-000001') },
  { kind: 'em-news', config: sourceById('em-news-caijing') },
  { kind: 'em-macro', config: sourceById('em-macro-cpi') },
  { kind: 'binance-deriv', config: BINANCE_FUNDING_CONFIG },
  { kind: 'okx-deriv', config: OKX_OI_CONFIG },
  { kind: 'em-quote', config: EM_QUOTE_CONFIG },
]

/** 真实适配器（有网络请求的那几类）都必须实现 probe，否则状态页无法区分「不可达」与「没配置」。 */
const REAL_ADAPTER_IDS = DEFAULT_SOURCES
  .filter(item => item.kind !== 'demo' && item.kind !== 'http-json')
  .map(item => item.id)

async function main(): Promise<void> {
  for (const item of CASES) await runCase(item)

  for (const { config, kind } of REGISTRY_CASES) {
    const adapter = createAdapter(config)
    assert.equal(adapter.source.id, config.id)
    assert.equal(adapter.source.kind, kind)
  }
  ok('registry：10 种 kind（demo/http-json/8 个真实源配置）均能造出适配器')

  // 新来源的口径钉子：symbol 取标的币、unit 取计价币、时点 period、dataset 切换 fields。
  {
    const parseContext = { fetchedAt: '2026-11-30T08:00:00.000Z' }
    const bf = await loadFixture('binance-funding.json')
    const bo = await loadFixture('binance-open-interest.json')
    const of = await loadFixture('okx-funding.json')
    const oo = await loadFixture('okx-open-interest.json')
    const q = await loadFixture('eastmoney-quote.json')
    const missing = await loadFixture('eastmoney-quote-missing.json')
    assert.ok(bf && bo && of && oo && q && missing, '新来源夹具必须全部存在')

    const bfFact = createAdapter(BINANCE_FUNDING_CONFIG).parse(bf, parseContext)[0]
    const boFact = createAdapter(BINANCE_OI_CONFIG).parse(bo, parseContext)[0]
    const ofFact = createAdapter(OKX_FUNDING_CONFIG).parse(of, parseContext)[0]
    const ooFact = createAdapter(OKX_OI_CONFIG).parse(oo, parseContext)[0]
    const qFact = createAdapter(EM_QUOTE_CONFIG).parse(q, parseContext)[0]
    for (const fact of [bfFact, boFact, ofFact, ooFact]) {
      assert.equal(fact.symbol, 'BTC', '衍生品 symbol 必须是标的币')
      assert.equal(fact.unit, 'USDT', '衍生品 unit 必须是计价币')
      assert.equal(fact.period, fact.observedAt, '时点数据的 period 就是结算/采样时刻')
      assert.deepEqual(Object.keys(JSON.parse(fact.naturalKey)).sort(), ['dataset', 'point', 'source', 'symbol'])
    }
    assert.deepEqual(Object.keys(bfFact.fields).sort(), ['fundingRate'])
    assert.deepEqual(Object.keys(boFact.fields).sort(), ['openInterest', 'openInterestValue'])
    assert.deepEqual(Object.keys(ofFact.fields).sort(), ['fundingRate', 'realizedRate'])
    assert.deepEqual(Object.keys(ooFact.fields).sort(), ['openInterest', 'turnover'])
    // 夹具里那行成交额是 null：只丢这一列，持仓量照留，且绝不能出现 0。
    const ooAll = createAdapter(OKX_OI_CONFIG).parse(oo, parseContext)
    assert.equal(ooAll.length, 5, '成交额缺失的行不该被整条丢弃')
    const withoutTurnover = ooAll.filter(fact => fact.fields.turnover === undefined)
    assert.equal(withoutTurnover.length, 1, '恰好一行缺成交额')
    assert.equal(withoutTurnover[0].fields.turnover, undefined, '不能把 null 换算成 0')
    assert.ok(typeof withoutTurnover[0].fields.openInterest === 'number', '缺成交额的行仍保留持仓量')
    ok('okx-deriv 持仓量：成交额缺失只丢该列，不用 0 顶替')
    // 同一原则作用于币安的名义价值列：缺失时不给键，也不补 0。
    const boAll = createAdapter(BINANCE_OI_CONFIG).parse(bo, parseContext)
    assert.equal(boAll.length, 5, '缺名义价值的行不该被整条丢弃')
    const withoutValue = boAll.filter(fact => fact.fields.openInterestValue === undefined)
    assert.equal(withoutValue.length, 1, '恰好一行缺名义价值')
    assert.ok(typeof withoutValue[0].fields.openInterest === 'number', '缺名义价值的行仍保留持仓量')
    ok('binance-deriv 持仓量：名义价值缺失只丢该列')
    assert.equal(qFact.symbol, '上证指数', '快照 symbol 用 f58 名称，与日线 data.name 同口径')
    assert.equal(qFact.unit, 'CNY')
    assert.equal(qFact.period, '2026-11-30', '快照 period 按北京时间交易日')
    assert.equal(qFact.fields.close, 32.1, 'f43 必须按 f59=2 缩放')
    assert.deepEqual(Object.keys(JSON.parse(qFact.naturalKey)).sort(), ['secid', 'source', 'tradingDay'])
    ok('新来源口径：symbol/unit/period/fields/naturalKey 组成正确')

    // 快照接口返回 data:null 是「没数据」而不是故障：必须返回空数组且不抛错。
    assert.deepEqual(createAdapter(EM_QUOTE_CONFIG).parse(missing, parseContext), [])
    ok('em-quote：data:null 返回空数组且不抛错')
  }

  for (const config of [BINANCE_FUNDING_CONFIG, BINANCE_OI_CONFIG, OKX_FUNDING_CONFIG, OKX_OI_CONFIG, EM_QUOTE_CONFIG]) {
    assert.equal(typeof createAdapter(config).probe, 'function', `${config.id}：缺少 probe`)
  }
  ok('registry：5 个新来源配置都实现了 probe')

  for (const id of REAL_ADAPTER_IDS) {
    const adapter = createAdapter(sourceById(id))
    assert.equal(typeof adapter.probe, 'function', `${id}：缺少 probe`)
  }
  ok(`registry：${REAL_ADAPTER_IDS.length} 个真实适配器都实现了 probe`)

  const unknownConfig = {
    id: 'unknown',
    label: '未知',
    kind: 'nope',
    category: 'market',
    enabled: false,
  } as unknown as SourceConfig
  assert.throws(() => createAdapter(unknownConfig), /未知来源类型/)
  ok('registry：未知 kind 抛出「未知来源类型」')

  console.log(`\n${passed} adapter checks passed.`)
}

await main()
