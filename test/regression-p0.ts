/**
 * P0 回归测试：三个已修复缺陷的固定用例，防止回退。
 *
 * 1. 东财日线窗口错位：采「最近 1 天」时，昨天那根日线不能丢。
 * 2. 东财币种：港股必须标 HKD、美股必须标 USD，不能一律 CNY。
 * 3. 新闻自然键：缺 code 时按 url 建键，不能退化成「标题+时间」而互相覆盖。
 *
 * 只解析构造的响应，不发网络请求。
 */

import assert from 'node:assert/strict'
import { createEastmoneyAdapter } from '../src/sources/eastmoney.ts'
import { createEmNewsAdapter } from '../src/sources/emNews.ts'
import type { SourceConfig } from '../src/sources/types.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

const FETCHED = '2026-11-30T08:00:00.000Z'

// ---- 1. 日线窗口：周期与请求窗口有交集就保留 ------------------------------

function klineBody(rows: string[]) {
  return Buffer.from(JSON.stringify({ data: { name: '上证指数', klines: rows } }))
}

{
  const source: SourceConfig = {
    id: 'em-index', label: '上证指数', kind: 'eastmoney', category: 'market',
    enabled: true, secid: '1.000001', klt: 101,
  }
  const adapter = createEastmoneyAdapter(source)
  const body = klineBody([
    '2026-11-27,3482.38,3606.49,3610.72,3467.41,634626966,929777242144.20,4.12',
    '2026-11-28,3606.49,3590.00,3610.00,3580.00,100,2000,1.00',
    '2026-11-29,3590.00,3600.00,3620.00,3580.00,100,2000,1.10',
  ])
  // 请求「最近 1 天」：中国时间 11-29 10:00 ~ 11-30 10:00（UTC 02:00 对齐）
  const from = new Date('2026-11-29T02:00:00Z')
  const to = new Date('2026-11-30T02:00:00Z')
  const facts = adapter.parse(body, { fetchedAt: FETCHED, from, to })
  const periods = facts.map(fact => fact.period)
  assert.ok(periods.includes('2026-11-29'), `窗口内的 11-29 必须保留，实际：${periods.join(',')}`)
  // 11-29 这根在 15:00+08:00 收盘，收盘时刻已超出 to（11-30 10:00 前一刻仍在窗口内），必须保留
  assert.equal(facts.length, 1, `只应保留 11-29 一根，实际 ${facts.length} 根：${periods.join(',')}`)
  ok('东财日线：窗口起点落在盘中时，当天那根不丢（P0-1）')
}

{
  const source: SourceConfig = {
    id: 'em-index', label: '上证指数', kind: 'eastmoney', category: 'market',
    enabled: true, secid: '1.000001', klt: 101,
  }
  const adapter = createEastmoneyAdapter(source)
  const body = klineBody([
    '2026-11-25,3000,3000,3000,3000,1,1,0',
    '2026-11-26,3000,3000,3000,3000,1,1,0',
    '2026-11-27,3000,3000,3000,3000,1,1,0',
  ])
  // 窗口完全在 11-28 之后：三根都该被过滤掉。
  const from = new Date('2026-11-28T00:00:00Z')
  const to = new Date('2026-11-30T00:00:00Z')
  const facts = adapter.parse(body, { fetchedAt: FETCHED, from, to })
  assert.equal(facts.length, 0, `窗口外的日线不能保留，实际保留 ${facts.length} 根`)
  ok('东财日线：窗口外的日线仍然被正确过滤（P0-1 未放松过滤）')
}

// ---- 2. 币种按市场推断 -----------------------------------------------------

{
  const cases: Array<{ secid: string; expect: string; label: string }> = [
    { secid: '1.000001', expect: 'CNY', label: '上证指数' },
    { secid: '0.399001', expect: 'CNY', label: '深证成指' },
    { secid: '116.00700', expect: 'HKD', label: '腾讯控股' },
    { secid: '105.AAPL', expect: 'USD', label: '苹果' },
    { secid: '106.BABA', expect: 'USD', label: '阿里美股' },
  ]
  const body = klineBody(['2026-11-28,100,101,102,99,1000,2000,1.0'])
  for (const item of cases) {
    const source: SourceConfig = {
      id: 'em', label: item.label, kind: 'eastmoney', category: 'market',
      enabled: true, secid: item.secid, klt: 101,
    }
    const facts = createEastmoneyAdapter(source).parse(body, { fetchedAt: FETCHED })
    assert.equal(facts[0]?.unit, item.expect, `${item.label}（${item.secid}）单位应为 ${item.expect}，实际 ${facts[0]?.unit}`)
  }
  ok('东财币种：A股 CNY / 港股 HKD / 美股 USD 按市场识别（P0-2）')
}

{
  // 配置显式指定 unit 时以配置为准，覆盖推断。
  const source: SourceConfig = {
    id: 'em', label: '腾讯', kind: 'eastmoney', category: 'market',
    enabled: true, secid: '116.00700', klt: 101, unit: 'CNH',
  }
  const facts = createEastmoneyAdapter(source).parse(
    klineBody(['2026-11-28,100,101,102,99,1000,2000,1.0']),
    { fetchedAt: FETCHED },
  )
  assert.equal(facts[0]?.unit, 'CNH', `显式 unit 应优先，实际 ${facts[0]?.unit}`)
  ok('东财币种：配置 unit 优先于市场推断（P0-2）')
}

// ---- 3. 新闻自然键 ---------------------------------------------------------

function newsBody(list: Array<Record<string, unknown>>) {
  return Buffer.from(JSON.stringify({ data: { list } }))
}

{
  const source: SourceConfig = {
    id: 'em-news', label: '财经新闻', kind: 'em-news', category: 'news',
    enabled: true, column: '344',
  }
  const adapter = createEmNewsAdapter(source)
  // 两条标题与时间完全相同、但链接与摘要不同的新闻，且都缺 code。
  const body = newsBody([
    { showTime: '2026-11-30 10:00:00', title: '央行宣布降准', summary: 'A', url: 'http://a.example/1' },
    { showTime: '2026-11-30 10:00:00', title: '央行宣布降准', summary: 'B', url: 'http://b.example/2' },
  ])
  const facts = adapter.parse(body, { fetchedAt: FETCHED })
  assert.equal(facts.length, 2, `两条不同新闻都要保留，实际 ${facts.length} 条`)
  assert.notEqual(facts[0]!.naturalKey, facts[1]!.naturalKey, '不同新闻的自然键不能相同')
  ok('新闻自然键：缺 code 时按链接区分，不再互相覆盖（P0-3）')
}

{
  const source: SourceConfig = {
    id: 'em-news', label: '财经新闻', kind: 'em-news', category: 'news',
    enabled: true, column: '344',
  }
  const adapter = createEmNewsAdapter(source)
  // 同时缺 code 与 url：无法给出稳定身份，必须跳过而不是用标题凑键。
  const body = newsBody([
    { showTime: '2026-11-30 10:00:00', title: '同一标题', summary: 'A' },
    { showTime: '2026-11-30 10:00:00', title: '同一标题', summary: 'B' },
    { showTime: '2026-11-30 10:01:00', title: '有链接的新闻', summary: 'C', url: 'http://c.example/3' },
  ])
  const facts = adapter.parse(body, { fetchedAt: FETCHED })
  assert.equal(facts.length, 1, `只有带链接那条能入库，实际 ${facts.length} 条`)
  assert.ok(facts[0]!.fields.url === 'http://c.example/3')
  ok('新闻自然键：id 与链接都缺失时跳过，不留可冲突的键（P0-3）')
}

{
  const source: SourceConfig = {
    id: 'em-news', label: '财经新闻', kind: 'em-news', category: 'news',
    enabled: true, column: '344',
  }
  const adapter = createEmNewsAdapter(source)
  // 有 code 时以 code 为准（不受标题变化影响）。
  const body = newsBody([
    { code: 'N1', showTime: '2026-11-30 10:00:00', title: '原标题', url: 'http://x/1' },
    { code: 'N1', showTime: '2026-11-30 10:00:00', title: '改过的标题', url: 'http://x/1' },
  ])
  const facts = adapter.parse(body, { fetchedAt: FETCHED })
  assert.equal(facts.length, 1, '同一 code 的重复条目应合并为一条')
  ok('新闻自然键：有 code 时以 code 为准，同批重复自动去重（P0-3）')
}

console.log(`\n${passed} regression checks passed.`)
