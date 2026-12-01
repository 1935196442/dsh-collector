/**
 * 渲染冒烟：用 React 18 + react-test-renderer 直接挂载构建产物里的两个组件。
 * 只验证“能渲染、能读数据、交互入口在”，不依赖 DSH 宿主。
 *
 * 数据浏览部分：mock rpc 对 overview / query 分别返回不同数据；
 * 断言 tab 切换后出现 canvas、K 线红绿配色、新闻时间线、分页控件与质量徽标；
 * 绘图纯函数（阴阳、涨跌幅、范围、数值归一）单独做离线断言。
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { act, create } from 'react-test-renderer'
import * as jsxRuntime from 'react/jsx-runtime'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const code = await readFile(join(root, 'lib/client.js'), 'utf8')

let registration = null
globalThis.document = {
  documentElement: { lang: 'zh-CN' },
  visibilityState: 'visible',
  head: { append() {} },
  createElement() { return { dataset: {}, textContent: '', remove() {} } },
}
globalThis.window = {
  __ModuleLoader__: { load(options) { registration = options } },
  confirm: () => true,
}
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

new Function('window', 'document', code)(globalThis.window, globalThis.document)
assert.equal(registration.id, 'dsh-collector')

const module = registration.factory((id) => {
  if (id === 'react') return React
  if (id === 'react/jsx-runtime') return jsxRuntime
  throw new Error(`unexpected external: ${id}`)
})

const overview = {
  status: {
    generatedAt: '2026-11-29T02:00:00.000Z',
    contractVersion: 'collector.fact/v1',
    enabled: true,
    intervalMinutes: 30,
    dataDir: 'C:/Users/demo/.dsh/collector',
    sources: [
      {
        sourceId: 'demo-market',
        label: '内置演示行情',
        category: 'market',
        kind: 'demo',
        enabled: true,
        health: 'ok',
        consecutiveFailures: 0,
        latestObservedAt: '2026-11-28T06:00:00.000Z',
        latestAgeMinutes: 42,
        gapHint: undefined,
      },
      {
        sourceId: 'news-feed',
        label: '公告订阅',
        category: 'news',
        kind: 'http-json',
        enabled: false,
        health: 'paused',
        consecutiveFailures: 0,
      },
    ],
    recentExecutions: [],
    storage: { archiveFiles: 3, archiveBytes: 4096, facts: 12, revisions: 14 },
  },
  archives: [
    { archiveId: 'demo-market/2026-11-28/abc123', sourceId: 'demo-market', category: 'market', fetchedAt: '2026-11-28T06:05:00.000Z', bytes: 2048 },
  ],
  executions: [
    { execId: 'exec-1', trigger: 'manual', status: 'success', startedAt: '2026-11-29T01:00:00.000Z', counts: { written: 6, rejected: 0, suspicious: 0, archived: 1, parsed: 6, failed: 0 } },
  ],
  ui: { version: '1.0.0', dataDir: 'C:/Users/demo/.dsh/collector' },
}

// QueryResult：契约 §3 形状——6 条 OHLC K 线（3 涨 3 跌）+ 3 条新闻 + 1 条可疑宏观。
const queryResult = {
  generatedAt: '2026-11-30T02:00:00.000Z',
  filters: { limit: 100, order: 'desc' },
  total: 10,
  returned: 10,
  truncated: false,
  order: 'desc',
  fields: ['open', 'high', 'low', 'close', 'volume', 'title', 'mediaName', 'value'],
  quality: { ok: 9, suspicious: 1, sources: ['demo-market', 'em-news-caijing', 'em-macro-cpi'] },
  // 默认走索引（常态）。退化提示的用例在下面单独切换这个值来验证。
  source: 'index',
  facts: [
    { factId: 'f-1', revision: 1, category: 'market', sourceId: 'demo-market', symbol: 'BTCUSDT', unit: 'USDT', naturalKey: 'k1', observedAt: '2026-11-29T01:00:00.000Z', period: '1h', publishedAt: undefined, collectedAt: '2026-11-29T01:05:00.000Z', ingestedAt: '2026-11-29T01:05:01.000Z', rawArchiveId: 'a1', quality: { status: 'ok', rules: [] }, fields: { open: 100, high: 102, low: 99, close: 101, volume: 10 } },
    { factId: 'f-2', revision: 1, category: 'market', sourceId: 'demo-market', symbol: 'BTCUSDT', unit: 'USDT', naturalKey: 'k2', observedAt: '2026-11-29T02:00:00.000Z', period: '1h', collectedAt: '2026-11-29T02:05:00.000Z', ingestedAt: '2026-11-29T02:05:01.000Z', rawArchiveId: 'a2', quality: { status: 'ok', rules: [] }, fields: { open: 101, high: 101.5, low: 99.8, close: 100.4, volume: 8 } },
    { factId: 'f-3', revision: 1, category: 'market', sourceId: 'demo-market', symbol: 'BTCUSDT', unit: 'USDT', naturalKey: 'k3', observedAt: '2026-11-29T03:00:00.000Z', period: '1h', collectedAt: '2026-11-29T03:05:00.000Z', ingestedAt: '2026-11-29T03:05:01.000Z', rawArchiveId: 'a3', quality: { status: 'ok', rules: [] }, fields: { open: 100.4, high: 103, low: 100, close: 102.8, volume: 12 } },
    { factId: 'f-4', revision: 1, category: 'market', sourceId: 'demo-market', symbol: 'BTCUSDT', unit: 'USDT', naturalKey: 'k4', observedAt: '2026-11-29T04:00:00.000Z', period: '1h', collectedAt: '2026-11-29T04:05:00.000Z', ingestedAt: '2026-11-29T04:05:01.000Z', rawArchiveId: 'a4', quality: { status: 'ok', rules: [] }, fields: { open: 102.8, high: 103.2, low: 101, close: 101.6, volume: 9 } },
    { factId: 'f-5', revision: 1, category: 'market', sourceId: 'demo-market', symbol: 'BTCUSDT', unit: 'USDT', naturalKey: 'k5', observedAt: '2026-11-29T05:00:00.000Z', period: '1h', collectedAt: '2026-11-29T05:05:00.000Z', ingestedAt: '2026-11-29T05:05:01.000Z', rawArchiveId: 'a5', quality: { status: 'ok', rules: [] }, fields: { open: 101.6, high: 104, low: 101.2, close: 103.9, volume: 11 } },
    { factId: 'f-6', revision: 1, category: 'market', sourceId: 'demo-market', symbol: 'BTCUSDT', unit: 'USDT', naturalKey: 'k6', observedAt: '2026-11-29T06:00:00.000Z', period: '1h', collectedAt: '2026-11-29T06:05:00.000Z', ingestedAt: '2026-11-29T06:05:01.000Z', rawArchiveId: 'a6', quality: { status: 'ok', rules: [] }, fields: { open: 103.9, high: 104.5, low: 102.5, close: 103.2, volume: 7 } },
    { factId: 'n-1', revision: 1, category: 'news', sourceId: 'em-news-caijing', naturalKey: 'n1', publishedAt: '2026-11-30T01:30:00.000Z', observedAt: '2026-11-30T01:30:00.000Z', collectedAt: '2026-11-30T01:31:00.000Z', ingestedAt: '2026-11-30T01:31:01.000Z', rawArchiveId: 'n1a', quality: { status: 'ok', rules: [] }, fields: { title: '央行发布最新货币政策公告', mediaName: '东方财富' } },
    { factId: 'n-2', revision: 1, category: 'news', sourceId: 'em-news-caijing', naturalKey: 'n2', publishedAt: '2026-11-30T00:10:00.000Z', observedAt: '2026-11-30T00:10:00.000Z', collectedAt: '2026-11-30T00:11:00.000Z', ingestedAt: '2026-11-30T00:11:01.000Z', rawArchiveId: 'n2a', quality: { status: 'ok', rules: [] }, fields: { title: 'A 股三大指数午后集体走强', mediaName: '同花顺' } },
    { factId: 'n-3', revision: 1, category: 'news', sourceId: 'em-news-caijing', naturalKey: 'n3', publishedAt: '2026-11-29T22:40:00.000Z', observedAt: '2026-11-29T22:40:00.000Z', collectedAt: '2026-11-29T22:41:00.000Z', ingestedAt: '2026-11-29T22:41:01.000Z', rawArchiveId: 'n3a', quality: { status: 'ok', rules: [] }, fields: { title: '国际油价盘中上涨逾 2%', mediaName: '东方财富' } },
    { factId: 'm-1', revision: 1, category: 'macro', sourceId: 'em-macro-cpi', symbol: 'CPI', unit: '%', naturalKey: 'm1', observedAt: '2026-10-01T00:00:00.000Z', period: '2026年10月份', collectedAt: '2026-11-30T02:00:00.000Z', ingestedAt: '2026-11-30T02:00:01.000Z', rawArchiveId: 'm1a', quality: { status: 'suspicious', rules: ['close-jump-guard'] }, fields: { value: 0.3 } },
  ],
}

const calls = []
const rpc = {
  async call(channel, method, payload) {
    calls.push([channel, method, payload])
    if (method === 'overview') return { ok: true, value: overview }
    if (method === 'query') return { ok: true, value: queryResult }
    return { ok: false, error: { code: 'unknown', message: 'unknown endpoint' } }
  },
}

function walkNodes(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  const children = node.children
  if (Array.isArray(children)) children.forEach(child => walkNodes(child, visit))
  else if (children) walkNodes(children, visit)
}

function childText(children) {
  return Array.isArray(children) ? children[0] : children
}

function findButton(root, label) {
  return root.findAllByType('button').find(inst => childText(inst.props.children) === label)
}

let tree
await act(async () => {
  tree = create(React.createElement(module.CollectorDashboard, { rpc, t: key => key }))
  await new Promise(resolve => setTimeout(resolve, 0))
})

const text = JSON.stringify(tree.toJSON())
assert.ok(text.includes('demo-market'), '来源 id 应出现在页面上')
assert.ok(text.includes('kpi.facts'), '概览应渲染')
assert.ok(text.includes('archive.replay'), '归档重放按钮应存在')
assert.equal(calls[0][0], '/collector')
assert.equal(calls[0][1], 'overview')
console.log('PASS 采集台渲染：来源、概览、归档与 RPC 调用')

// ---- 数据浏览：切到第二个 tab，懒挂载 DataBrowse ----------------------------

const browseBtn = findButton(tree.root, 'browse.tab.browse')
assert.ok(browseBtn, '应存在「数据浏览」tab 按钮')
const collectBtn = findButton(tree.root, 'browse.tab.collect')
assert.ok(collectBtn, '应存在「采集」tab 按钮')

await act(async () => {
  browseBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
})

const browseText = JSON.stringify(tree.toJSON())

const queryCall = calls.find(item => item[1] === 'query')
assert.ok(queryCall, '切到浏览页后应发起 query RPC')
assert.equal(queryCall[0], '/collector')
for (const key of ['from', 'to', 'limit', 'order']) {
  assert.ok(Object.hasOwn(queryCall[2], key), `query 载荷应包含 ${key}`)
}
assert.equal(queryCall[2].limit, 100)
console.log('PASS 数据浏览：query RPC 按契约 QueryInput 发起')

const canvases = []
walkNodes(tree.toJSON(), item => { if (item.type === 'canvas') canvases.push(item) })
assert.ok(canvases.length >= 1, '浏览页应渲染至少一个 canvas 元素')
const kinds = [...new Set(canvases.map(item => item.props?.['data-kind']))]
assert.ok(kinds.includes('candles'), '应包含 K 线 canvas')
console.log(`PASS 数据浏览：canvas 已挂载（${canvases.length} 个，类型 ${kinds.join('/')}）`)

// 涨红跌绿：图例色块 style 同时携带两种颜色；纯函数再复核阴阳判定。
assert.ok(browseText.includes('#e04b4b'), '上涨色 #e04b4b 应出现在图例/样式中')
assert.ok(browseText.includes('#2fa36b'), '下跌色 #2fa36b 应出现在图例/样式中')
assert.equal(module.candleTone(100, 101), 'up')
assert.equal(module.candleTone(101, 100), 'down')
assert.equal(module.candleColor(100, 101), '#e04b4b')
assert.equal(module.candleColor(101, 100), '#2fa36b')
assert.equal(module.candleTone(100, 100), 'up', '收 = 开 按上涨处理')
console.log('PASS 数据浏览：K 线涨红跌绿，阴阳判定与颜色一致')

// 新闻时间线：三条标题都在，按 publishedAt 倒序（第一条为最新的公告）。
assert.ok(browseText.includes('央行发布最新货币政策公告'), '新闻标题应出现在时间线')
assert.ok(browseText.includes('A 股三大指数午后集体走强'), '第二条新闻应出现')
assert.ok(browseText.includes('国际油价盘中上涨逾 2%'), '第三条新闻应出现')
const firstTitle = browseText.indexOf('央行发布最新货币政策公告')
const secondTitle = browseText.indexOf('A 股三大指数午后集体走强')
assert.ok(firstTitle < secondTitle, '新闻应按发布时间倒序排列')
console.log('PASS 数据浏览：新闻时间线渲染且时间倒序')

// 明细表：分页控件存在；可疑质量徽标出现。
assert.ok(browseText.includes('browse.table.prev'), '应有上一页控件')
assert.ok(browseText.includes('browse.table.next'), '应有下一页控件')
assert.ok(browseText.includes('browse.table.page'), '应有页码指示')
assert.ok(browseText.includes('data-quality":"suspicious"'), '可疑事实应带 quality=suspicious 徽标')
assert.ok(browseText.includes('quality.suspicious'), '可疑徽标文案应渲染')
console.log('PASS 数据浏览：明细表分页控件与质量徽标')

// ---- 绘图纯函数离线断言：空数据、单点、除零保护 -----------------------------

assert.equal(module.computeRange([]), null, '空序列范围为 null')
const single = module.computeRange([5])
assert.ok(single.min < 5 && single.max > 5, '单点序列应向两侧扩围，不能压成一条线')
assert.deepEqual(module.computeRange([3, 7]), { min: 3, max: 7 })
assert.equal(module.pctChange(110, 100) === null ? false : Math.abs(module.pctChange(110, 100) - 10) < 1e-9, true, '正常涨跌幅 ≈ 10%')
assert.equal(module.pctChange(100, 0), null, '前值为 0 不除零')
assert.equal(module.pctChange(100, null), null, '缺前值返回 null')
assert.equal(module.pctChange(null, 100), null, '缺最新值返回 null')
assert.equal(module.toFiniteNumber('12.5'), 12.5)
assert.equal(module.toFiniteNumber('abc'), null)
assert.equal(module.toFiniteNumber(undefined), null)
console.log('PASS 纯函数：范围/涨跌幅/数值归一在空、单点、除零场景下安全')

// ---- 配置卡片（原有断言，零回归） -------------------------------------------

const form = {
  state: {
    status: 'ready',
    value: {
      enabled: true,
      intervalMinutes: 30,
      defaultTimeoutMs: 10000,
      maxConcurrency: 2,
      retryLimit: 2,
      maxBackfillDays: 7,
      archiveRetentionDays: 90,
      sources: [{ id: 'demo-market', label: '内置演示行情', kind: 'demo', category: 'market', enabled: true }],
    },
    base: {},
    user: {},
    revision: 3,
    writable: true,
  },
  async mutate() { return true },
}

let configTree
await act(async () => {
  configTree = create(React.createElement(module.ConfigCard, { view: 'page', form, t: key => key }))
})
const configText = JSON.stringify(configTree.toJSON())
assert.ok(configText.includes('field.enabled'))
assert.ok(configText.includes('demo-market'))
console.log('PASS 配置卡片渲染：开关、数值字段与来源列表')

// ---- 索引退化提示 ---------------------------------------------------------
//
// 索引有四条退化路径（文件不存在 / 落后 / 损坏行过多 / 无有效行），任意一条触发，
// 查询都正常返回正确结果，只慢 18~31 倍。这是最难归因的一类问题 ——
// 没有报错、没有异常数据，只有「越来越慢」。界面上那行提示是唯一可见信号，
// 所以必须钉住：走索引时不显示（常态不占位），走回退扫描时必须显示。

{
  // 上面的浏览页已经渲染过一次，此时 source 是 'index'。
  const indexedText = JSON.stringify(tree.toJSON())
  assert.ok(
    !indexedText.includes('browse.summary.degraded'),
    '走索引（常态）时不应显示退化提示，否则每次查询都在喊狼来了',
  )

  // 把同一个 mock 对象的 source 改成 scan，触发一次重新查询。
  queryResult.source = 'scan'
  const browseBtn2 = findButton(tree.root, 'browse.tab.collect')
  const browseBtn3 = findButton(tree.root, 'browse.tab.browse')
  await act(async () => {
    browseBtn2.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await act(async () => {
    browseBtn3.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  const degradedText = JSON.stringify(tree.toJSON())
  assert.ok(
    degradedText.includes('browse.summary.degraded'),
    '回退扫目录时必须显示退化提示，否则「索引悄悄退化」对用户完全不可见',
  )
  // 提示必须带 title（悬停说明），否则用户只看到一句「正在全库扫描」不知所以。
  assert.ok(
    degradedText.includes('browse.summary.degradedHint'),
    '退化提示应带 title 说明（悬停可见的长解释）',
  )

  queryResult.source = 'index'
  console.log('PASS 数据浏览：索引退化时有可见提示，走索引时不打扰')
}

await act(async () => { tree.unmount(); configTree.unmount() })
