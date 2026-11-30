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

const CASES: Case[] = [
  {
    name: 'binance BTC 1h K线',
    fixture: 'binance-klines.json',
    config: sourceById('binance-btc-1h'),
    expectCount: 100,
    numericFields: ['open', 'high', 'low', 'close', 'volume', 'quoteVolume', 'trades'],
    timeField: 'observedAt',
  },
  {
    name: 'okx BTC 1h K线',
    fixture: 'okx-candles.json',
    config: sourceById('okx-btc-1h'),
    expectCount: 100,
    numericFields: ['open', 'high', 'low', 'close', 'volume', 'quoteVolume'],
    timeField: 'observedAt',
  },
  {
    name: 'eastmoney 上证指数日线',
    fixture: 'eastmoney-kline.json',
    config: sourceById('em-index-000001'),
    expectCount: 100,
    numericFields: ['open', 'close', 'high', 'low', 'volume', 'amount', 'amplitude'],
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

  // 窗口过滤：取排序后第 4 条到第 7 条的时间区间，只保留落在窗口内的记录。
  const stamps = facts.map((fact) => Date.parse(factTime(fact, item.timeField))).sort((a, b) => a - b)
  const from = new Date(stamps[3])
  const to = new Date(stamps[6])
  const windowed = adapter.parse(body, { fetchedAt: '2026-11-30T08:00:00.000Z', from, to })
  assert.ok(windowed.length >= 1 && windowed.length < facts.length, `${item.name}：窗口过滤未生效`)
  for (const fact of windowed) {
    const t = Date.parse(factTime(fact, item.timeField))
    assert.ok(t >= from.getTime() && t <= to.getTime(), `${item.name}：窗口外记录被保留：${factTime(fact, item.timeField)}`)
  }
  ok(`${item.name}：from/to 窗口过滤生效（保留 ${windowed.length}/${facts.length} 条）`)
}

// ---- registry：全部 7 种 kind 都能造出适配器；5 个真实适配器都实现 probe ------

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
]

const REAL_ADAPTER_IDS = ['binance-btc-1h', 'okx-btc-1h', 'em-index-000001', 'em-news-caijing', 'em-macro-cpi']

async function main(): Promise<void> {
  for (const item of CASES) await runCase(item)

  for (const { config, kind } of REGISTRY_CASES) {
    const adapter = createAdapter(config)
    assert.equal(adapter.source.id, config.id)
    assert.equal(adapter.source.kind, kind)
  }
  ok('registry：7 种 kind（demo/http-json/5 个真实源）均能造出适配器')

  for (const id of REAL_ADAPTER_IDS) {
    const adapter = createAdapter(sourceById(id))
    assert.equal(typeof adapter.probe, 'function', `${id}：缺少 probe`)
  }
  ok('registry：5 个真实适配器都实现了 probe')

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
