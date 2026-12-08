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
        // 健康但数据不完整：来源本身没毛病，只是本次窗口没覆盖全。
        // 界面必须用独立徽标表达，不能让它看起来像「采集失败」。
        incomplete: { reason: '分页触顶：窗口内可能还有数据', at: '2026-11-28T06:05:00.000Z' },
      },
      {
        // 境外来源：网络根本到不了。面板必须说「网络不通」，不能只说「失败」。
        sourceId: 'binance-btc-1h',
        label: 'Binance BTC 1小时 K线',
        category: 'market',
        kind: 'binance',
        enabled: true,
        health: 'unknown',
        consecutiveFailures: 0,
        blocked: 'network',
        blockedDetail: '域名解析失败，当前网络可能无法访问该站点（ENOTFOUND）',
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
    storage: { archiveFiles: 3, archiveBytes: 4096, facts: 12, revisions: 14, totalBytes: 8192, overThreshold: true },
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

/**
 * 递归收集子树里的纯文本。React 元素自带 `_owner`（fiber 引用），
 * 不能 JSON.stringify props.children；这里只沿 props.children 下钻，碰不到 _owner。
 */
function plainText(children) {
  if (children == null) return ''
  if (typeof children === 'string' || typeof children === 'number') return String(children)
  if (Array.isArray(children)) return children.map(plainText).join('')
  if (typeof children === 'object' && children.props) return plainText(children.props.children)
  return ''
}

/** 取出一个 select 实例下的全部 option 元素（递归展平嵌套数组子节点）。 */
function selectOptions(inst) {
  const out = []
  const walk = children => {
    if (children == null) return
    if (Array.isArray(children)) { children.forEach(walk); return }
    if (children.type === 'option') out.push(children)
  }
  walk(inst.props.children)
  return out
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
// 三段式：连接结论一句话、来源清单一表、低频入口一行
assert.ok(text.includes('conn.blockedOnly'), '首屏应先给「能不能采到」的结论')
assert.ok(text.includes('state.blockedNetwork'), '网络不通必须与采集失败分开表达')
assert.ok(text.includes('state.disabled'), '未启用的来源也要在表里，不能隐身')
assert.ok(text.includes('foot.exec'), '低频入口收在底部一行')
assert.ok(text.includes('foot.dataDirOver'), '超阈值时底部一行应提示清理归档或调整保留期')
assert.ok(text.includes('dcx-warn-text'), '超阈值告警沿用既有 warn 文案配色，不新造组件')
assert.ok(text.includes('dash.run'), '每个来源都要能单独采集')
assert.ok(text.includes('toggle.enable'), '未启用来源（news-feed）行应显示「启用」开关')
assert.ok(text.includes('toggle.disable'), '已启用来源行应显示「停用」开关')
assert.ok(!text.includes('dcx-kpi'), 'KPI 四宫格不应再占据首屏')
assert.equal(calls[0][0], '/collector')
assert.equal(calls[0][1], 'overview')
// 数据不完整：健康来源也要显形，且不能伪装成失败（health 仍是 ok，无 blocked）。
assert.ok(text.includes('incomplete.badge'), '健康但数据不完整的来源应显示「数据不完整」徽标')
assert.ok(text.includes('dcx-warn'), '数据不完整用黄色警告配色，不与红/绿健康状态混用')
assert.ok(text.includes('demo-market'), '不完整来源必须仍在来源表里，不能因缺口被隐藏')
console.log('PASS 采集台渲染：连接结论、来源清单、阻断与失败分栏')

// ---- T1：点未启用来源的开关，RPC 应收到 toggleSource { sourceId, enabled } ----

const enableBtn = tree.root.findAllByType('button').find(inst => childText(inst.props.children) === 'toggle.enable')
assert.ok(enableBtn, '应存在「启用」开关按钮')
await act(async () => {
  enableBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
})
const toggleCall = calls.find(item => item[1] === 'toggleSource')
assert.ok(toggleCall, '点击开关后应发起 toggleSource RPC')
assert.equal(toggleCall[0], '/collector')
assert.deepEqual(toggleCall[2], { sourceId: 'news-feed', enabled: true })
console.log('PASS T1：来源行开关发起 toggleSource，载荷为 sourceId + enabled')

// ---- T3 B：从 demo-market 来源行下钻，首次 query 即带 source/category 预设 ----

const rowBody = tree.root.findAllByType('div').find(inst =>
  inst.props.role === 'button' && plainText(inst.props.children).includes('demo-market'))
assert.ok(rowBody, '应存在 demo-market 来源行（可展开的行体）')
await act(async () => {
  rowBody.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
})
// 展开后必须能看到缺口的具体原因，而不只是一个徽标。
const expandedText = JSON.stringify(tree.toJSON())
assert.ok(expandedText.includes('detail.incomplete'), '展开详情应出现「数据缺口」字段')
assert.ok(expandedText.includes('分页触顶'), '详情应显示缺口的具体原因，而不只是徽标')
const drillBtn = findButton(tree.root, 'detail.browse')
assert.ok(drillBtn, '展开区应存在「看这批数据」按钮')
await act(async () => {
  drillBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
})

const browseText = JSON.stringify(tree.toJSON())

const queryCall = calls.find(item => item[1] === 'query')
assert.ok(queryCall, '进入数据浏览后应发起 query RPC')
assert.equal(queryCall[0], '/collector')
for (const key of ['from', 'to', 'limit', 'order']) {
  assert.ok(Object.hasOwn(queryCall[2], key), `query 载荷应包含 ${key}`)
}
assert.equal(queryCall[2].limit, 100)
assert.equal(queryCall[2].source, 'demo-market', '下钻首次查询必须带 source=demo-market，不能先发空条件查询')
assert.equal(queryCall[2].category, 'market', '下钻首次查询应带预设类别')
console.log('PASS T3 B：从来源行下钻，首次 query 即带 source/category 预设')

// ---- T3 A：点「看全部来源」清除范围，DataBrowse 重挂载并按空条件重新查询 ----

const queryCountBeforeClear = calls.filter(item => item[1] === 'query').length
const clearScopeBtn = findButton(tree.root, 'browse.scope.clear')
assert.ok(clearScopeBtn, '下钻后应存在「看全部来源」清除按钮')
await act(async () => {
  clearScopeBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
})
const clearQueries = calls.filter(item => item[1] === 'query').slice(queryCountBeforeClear)
const clearQuery = clearQueries[clearQueries.length - 1]
assert.ok(clearQuery, '清除范围后应重新发起一次 query')
assert.equal(Object.hasOwn(clearQuery[2], 'source'), false, '清除后的新查询不应再带 source 条件')
const afterClearText = JSON.stringify(tree.toJSON())
assert.ok(!afterClearText.includes('browse.scope'), '清除后范围提示条应消失')
console.log('PASS T3 A：清除范围后重挂载，新查询不带 source，提示条消失')

// ---- T3 C：来源下拉覆盖配置里全部来源（含未启用的 news-feed） ----

const sourceSelect = tree.root.findAllByType('select').find(inst =>
  selectOptions(inst).some(option => option.props.value === 'news-feed'))
assert.ok(sourceSelect, '浏览筛选栏应存在来源下拉')
const sourceOptions = selectOptions(sourceSelect)
const sourceOptionValues = sourceOptions.filter(option => option.props.value !== '')
assert.equal(sourceOptionValues.length, overview.status.sources.length, '来源下拉的来源项数应等于配置来源数（含未启用）')
assert.ok(sourceOptions.some(option => option.props.value === 'news-feed'), '下拉必须包含未启用的 news-feed')
assert.equal(sourceOptions[0].props.value, '', '首项应为「全部来源」')
console.log(`PASS T3 C：来源下拉 ${sourceOptionValues.length} 个来源项，含未启用来源`)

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

// ---- T3 D：overview 失败不阻断查询，下拉只剩「全部来源」 ----

{
  const callsD = []
  const rpcD = {
    async call(channel, method, payload) {
      callsD.push([channel, method, payload])
      if (method === 'overview') return { ok: false, error: { code: 'collector/failed', message: 'overview unavailable' } }
      if (method === 'query') return { ok: true, value: queryResult }
      return { ok: false, error: { code: 'unknown', message: 'unknown endpoint' } }
    },
  }
  let browseTree
  await act(async () => {
    browseTree = create(React.createElement(module.DataBrowse, { rpc: rpcD, t: key => key }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const selectD = browseTree.root.findAllByType('select').find(inst =>
    plainText(inst.props.children).includes('browse.source.all'))
  assert.ok(selectD, 'overview 失败时浏览页仍应渲染筛选栏')
  const optionsD = selectOptions(selectD)
  assert.equal(optionsD.filter(option => option.props.value !== '').length, 0, 'overview 失败时下拉不应有任何来源项')
  assert.ok(callsD.some(item => item[1] === 'query'), 'overview 失败不能阻断 query 发起')
  console.log('PASS T3 D：overview 失败降级为仅「全部来源」，查询照常发起')
  await act(async () => { browseTree.unmount() })
}

// ---- T1 B：只读部署降级——开关禁用 + 常驻提示，不假装成功、不额外重载 ----

{
  const callsB = []
  const rpcB = {
    async call(channel, method, payload) {
      callsB.push([channel, method, payload])
      if (method === 'overview') return { ok: true, value: overview }
      if (method === 'toggleSource') return { ok: false, error: { code: 'collector/readonly', message: '当前部署不支持从采集台写配置' } }
      return { ok: false, error: { code: 'unknown', message: 'unknown endpoint' } }
    },
  }
  let readonlyTree
  await act(async () => {
    readonlyTree = create(React.createElement(module.CollectorDashboard, { rpc: rpcB, t: key => key }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const overviewBefore = callsB.filter(item => item[1] === 'overview').length
  const enableBtnB = readonlyTree.root.findAllByType('button').find(inst => childText(inst.props.children) === 'toggle.enable')
  assert.ok(enableBtnB, '只读面板也应渲染来源行开关按钮')
  await act(async () => {
    enableBtnB.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const readonlyText = JSON.stringify(readonlyTree.toJSON())
  assert.ok(readonlyText.includes('toggle.readonly'), '只读部署应在连接条显示常驻提示')
  const enableBtnBAfter = readonlyTree.root.findAllByType('button').find(inst => childText(inst.props.children) === 'toggle.enable')
  assert.equal(enableBtnBAfter.props.disabled, true, '只读下降级后开关按钮必须禁用')
  assert.equal(enableBtnBAfter.props.title, 'toggle.readonly', '只读下按钮 title 应换成只读提示')
  assert.equal(callsB.filter(item => item[1] === 'overview').length, overviewBefore, '只读失败后不应走 load(true) 重载，不假装成功')
  console.log('PASS T1 B：只读降级——开关禁用、提示常驻、无额外 overview 重载')
  await act(async () => { readonlyTree.unmount() })
}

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

  // 把同一个 mock 对象的 source 改成 scan，关掉抽屉再打开触发一次重新查询。
  // 三段式里「全部数据」是底部入口，打开即挂载 DataBrowse，收起即卸载 —— 重新打开就是重新查询。
  queryResult.source = 'scan'
  const closeBtn = findButton(tree.root, 'drawer.close')
  assert.ok(closeBtn, '抽屉应有关闭入口')
  await act(async () => {
    closeBtn.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const browseBtn2 = findButton(tree.root, 'foot.browse')
  assert.ok(browseBtn2, '收起后底部入口应仍在')
  await act(async () => {
    browseBtn2.props.onClick()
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

// ---- F3：配置页补齐代理、MiB 上限、按类别保留 --------------------------------

{
  const savedOps = []
  const formF3 = {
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
        execRetentionDays: 30,
        maxBodyBytes: 10 * 1024 * 1024,
        dataSizeWarnBytes: 0,
        archiveRetentionByCategory: { market: 90, news: 90, macro: 90, holdings: 90, derivatives: 90 },
        sources: [],
      },
      base: {},
      user: {},
      revision: 3,
      writable: true,
    },
    async mutate(ops) { savedOps.push(...ops); return true },
  }

  let f3Tree
  await act(async () => {
    f3Tree = create(React.createElement(module.ConfigCard, { view: 'page', form: formF3, t: key => key }))
  })

  const proxyInput = () => f3Tree.root.findAllByType('input').find(inst => inst.props.id === 'dc-proxyUrl')
  assert.ok(proxyInput(), 'F3：应渲染唯一的代理地址输入框 #dc-proxyUrl')
  assert.equal(f3Tree.root.findAllByType('input').filter(inst => inst.props.id === 'dc-proxyUrl').length, 1)

  const saveBtn = () => findButton(f3Tree.root, 'action.save')

  // ① https 代理：必须报“不支持”，且保存按钮禁用。
  await act(async () => {
    proxyInput().props.onChange({ target: { value: 'https://127.0.0.1:7890' } })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  let f3Text = JSON.stringify(f3Tree.toJSON())
  assert.ok(f3Text.includes('proxy.httpsUnsupported'), 'F3：https 代理必须提示不支持')
  assert.equal(saveBtn().props.disabled, true, 'F3：代理格式非法时保存按钮必须禁用')

  // ② 无 scheme 的 host:port 按 http 处理，合法可存。
  await act(async () => {
    proxyInput().props.onChange({ target: { value: '127.0.0.1:7890' } })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  f3Text = JSON.stringify(f3Tree.toJSON())
  assert.ok(!f3Text.includes('proxy.httpsUnsupported'), 'F3：无 scheme 的 host:port 不应报 https 错误')
  assert.equal(saveBtn().props.disabled, false, 'F3：合法代理地址下保存按钮应可用')

  // ③ MiB 字段：草稿以 MiB 编辑，提交时换算回字节。
  const bodyInput = f3Tree.root.findAllByType('input').find(inst => inst.props.id === 'dc-maxBodyBytes')
  assert.ok(bodyInput, 'F3：应渲染单响应上限输入框 #dc-maxBodyBytes')
  await act(async () => {
    bodyInput.props.onChange({ target: { value: '20' } })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await act(async () => {
    saveBtn().props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const bodyOp = savedOps.find(op => op.path.join('.') === 'maxBodyBytes')
  assert.ok(bodyOp, 'F3：保存应提交 maxBodyBytes 变更')
  assert.equal(bodyOp.value, 20 * 1024 * 1024, 'F3：MiB 编辑值提交时必须 ×1024×1024 换算成字节')

  // ④ 按类别保留：五个类别各一个数字框。
  for (const category of ['market', 'news', 'macro', 'holdings', 'derivatives']) {
    assert.ok(
      f3Tree.root.findAllByType('input').some(inst => inst.props.id === `dc-retention-${category}`),
      `F3：应渲染 ${category} 类别的保留期输入框`,
    )
  }
  console.log('PASS F3：代理格式预检、MiB 字节换算、按类别保留输入框')
  await act(async () => { f3Tree.unmount() })
}

// ⑤ 只改非 MiB 字段：保存不得带出任何 MiB 字段的 set op（单位错位会把每条 MiB 都推成变更）。
{
  const savedOps = []
  const formNoMiB = {
    state: {
      status: 'ready',
      value: {
        enabled: true, intervalMinutes: 30, defaultTimeoutMs: 10000, maxConcurrency: 2,
        retryLimit: 2, maxBackfillDays: 7, archiveRetentionDays: 90, execRetentionDays: 30,
        maxBodyBytes: 10 * 1024 * 1024, dataSizeWarnBytes: 0,
        archiveRetentionByCategory: { market: 90, news: 90, macro: 90, holdings: 90, derivatives: 90 },
        sources: [],
      },
      base: {}, user: {}, revision: 3, writable: true,
    },
    async mutate(ops) { savedOps.push(...ops); return true },
  }
  let treeNoMiB
  await act(async () => {
    treeNoMiB = create(React.createElement(module.ConfigCard, { view: 'page', form: formNoMiB, t: key => key }))
  })
  const execInput = treeNoMiB.root.findAllByType('input').find(inst => inst.props.id === 'dc-execRetentionDays')
  await act(async () => {
    execInput.props.onChange({ target: { value: '31' } })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await act(async () => {
    findButton(treeNoMiB.root, 'action.save').props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const mibOps = savedOps.filter(op => op.path.join('.') === 'maxBodyBytes' || op.path.join('.') === 'dataSizeWarnBytes')
  assert.equal(mibOps.length, 0, '只改保留期时不应提交 MiB 字段变更')
  console.log('PASS F3：非 MiB 字段保存不产生 MiB set op')
  await act(async () => { treeNoMiB.unmount() })
}

// ⑥ 取整漂移：2.5 MiB（2621440 字节）草稿显示为 3 MiB，只改别的字段不得把它静默改写回 3 MiB。
{
  const savedOps = []
  const formRound = {
    state: {
      status: 'ready',
      value: {
        enabled: true, intervalMinutes: 30, defaultTimeoutMs: 10000, maxConcurrency: 2,
        retryLimit: 2, maxBackfillDays: 7, archiveRetentionDays: 90, execRetentionDays: 30,
        maxBodyBytes: 2621440, dataSizeWarnBytes: 0,
        archiveRetentionByCategory: { market: 90, news: 90, macro: 90, holdings: 90, derivatives: 90 },
        sources: [],
      },
      base: {}, user: {}, revision: 3, writable: true,
    },
    async mutate(ops) { savedOps.push(...ops); return true },
  }
  let treeRound
  await act(async () => {
    treeRound = create(React.createElement(module.ConfigCard, { view: 'page', form: formRound, t: key => key }))
  })
  const execInput = treeRound.root.findAllByType('input').find(inst => inst.props.id === 'dc-execRetentionDays')
  await act(async () => {
    execInput.props.onChange({ target: { value: '31' } })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await act(async () => {
    findButton(treeRound.root, 'action.save').props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const bodyOp = savedOps.find(op => op.path.join('.') === 'maxBodyBytes')
  assert.ok(!bodyOp, '2.5 MiB 取整展示为 3 MiB 时，改别的字段不得静默改写 maxBodyBytes')
  console.log('PASS F3：MiB 取整漂移不静默改写 maxBodyBytes')
  await act(async () => { treeRound.unmount() })
}

// ---- F6：数据浏览查询竞态：旧请求晚返回不得覆盖最新筛选结果 -----------------

{
  const queryResultB = {
    generatedAt: '2026-11-30T03:00:00.000Z',
    filters: { limit: 100, order: 'desc' },
    total: 1, returned: 1, truncated: false, order: 'desc',
    fields: ['title'],
    quality: { ok: 1, suspicious: 0, sources: ['b'] },
    source: 'index',
    facts: [
      { factId: 'fb1', revision: 1, category: 'news', sourceId: 'b', naturalKey: 'kb1', observedAt: '2026-11-30T02:00:00.000Z', collectedAt: '2026-11-30T02:01:00.000Z', ingestedAt: '2026-11-30T02:01:01.000Z', quality: { status: 'ok', rules: [] }, fields: { title: 'F6-唯一标记B', mediaName: '测试' } },
    ],
  }

  const deferreds = []
  const rpcF6 = {
    async call(channel, method, payload) {
      if (method === 'overview') return { ok: true, value: { status: { sources: [] } } }
      if (method === 'query') {
        return new Promise(resolve => {
          deferreds.push({ resolve, payload })
        })
      }
      return { ok: false, error: { code: 'unknown', message: 'unknown' } }
    },
  }

  let f6Tree
  await act(async () => {
    f6Tree = create(React.createElement(module.DataBrowse, { rpc: rpcF6, t: key => key }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(deferreds.length, 1, 'F6：首次挂载应发起一次 query（A）')

  // 改筛选触发第二次查询（B），此时 A、B 都在途。
  const categorySelect = f6Tree.root.findAllByType('select')[0]
  await act(async () => {
    categorySelect.props.onChange({ target: { value: 'macro' } })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(deferreds.length, 2, 'F6：改筛选后应发起第二次 query（B）')

  // A 先返回（B 仍在途）：旧请求既不能覆盖结果，也不能提前关闭 loading。
  await act(async () => {
    deferreds[0].resolve({ ok: true, value: queryResult })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  let f6Text = JSON.stringify(f6Tree.toJSON())
  const filterBarA = f6Tree.root.find(node => node.props && typeof node.props.loading === 'boolean')
  assert.equal(filterBarA.props.loading, true, 'F6：旧请求返回时不得提前关闭 loading')
  assert.ok(!f6Text.includes('央行发布最新货币政策公告'), 'F6：被丢弃的 A 结果标题不得出现在界面')

  // B 后返回：最新请求关闭 loading，界面显示 B 的内容。
  await act(async () => {
    deferreds[1].resolve({ ok: true, value: queryResultB })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  f6Text = JSON.stringify(f6Tree.toJSON())
  const filterBarB = f6Tree.root.find(node => node.props && typeof node.props.loading === 'boolean')
  assert.equal(filterBarB.props.loading, false, 'F6：最新请求返回后必须关闭 loading')
  assert.ok(f6Text.includes('F6-唯一标记B'), 'F6：B 返回后界面应显示 B 内容')
  console.log('PASS F6：查询竞态——过期结果不覆盖最新筛选，loading 由最新请求关闭')
  await act(async () => { f6Tree.unmount() })
}

// ---- 假设1：窗口内 0 条，但来源最新数据在窗口外 → 必须说明「有数据在窗外」 ----
{
  const now = Date.parse('2026-12-08T00:00:00.000Z')
  const from = new Date(now - 7 * 86_400_000).toISOString()
  const emptyResult = {
    ...queryResult,
    filters: { from, to: new Date(now).toISOString(), limit: 100 },
    total: 0,
    returned: 0,
    truncated: false,
    facts: [],
  }
  const rpcW = {
    async call(channel, method, payload) {
      if (method === 'overview') {
        return { ok: true, value: { status: { sources: [{
          sourceId: 'demo-market', label: '演示', category: 'market',
          latestObservedAt: '2026-11-28T00:00:00.000Z',
        }] } } }
      }
      if (method === 'query') return { ok: true, value: emptyResult }
      return { ok: false, error: { code: 'unknown', message: 'unknown' } }
    },
  }
  const translations = []
  const tW = (key, params) => { translations.push([key, params]); return key }
  let wTree
  await act(async () => {
    wTree = create(React.createElement(module.DataBrowse, {
      rpc: rpcW,
      t: tW,
      preset: { sourceId: 'demo-market', days: 7 },
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const wText = JSON.stringify(wTree.toJSON())
  assert.ok(wText.includes('browse.emptyForSource'), '按来源查 0 条时应显示来源级空状态')
  assert.ok(wText.includes('browse.emptyOutsideWindow'), '来源最新数据在窗口外时必须提示，不能只说没数据')
  const hintParams = translations.find(([key]) => key === 'browse.emptyOutsideWindow')?.[1]
  assert.equal(hintParams?.at, '2026-11-28T00:00:00.000Z', '提示插值要带真实最新时间，便于用户判断该调多少天')
  assert.equal(hintParams?.d, 7, '提示插值要带当前窗口天数')
  console.log('PASS 假设1：窗口外数据有明确提示，带真实最新时间')
  await act(async () => { wTree.unmount() })

  // 带 symbol 筛选时不得复用来源级 latestObservedAt 归因：来源有数据 ≠ 该标的有数据。
  const translationsS = []
  const tS = (key, params) => { translationsS.push([key, params]); return key }
  let sTree
  await act(async () => {
    sTree = create(React.createElement(module.DataBrowse, {
      rpc: rpcW,
      t: tS,
      preset: { sourceId: 'demo-market', symbol: 'ETHUSDT', days: 7 },
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const sText = JSON.stringify(sTree.toJSON())
  assert.ok(sText.includes('browse.emptyForSource'), '带 symbol 且 0 条时仍应显示来源级空状态')
  assert.ok(!sText.includes('browse.emptyOutsideWindow'), '带 symbol 时不得用来源级时间误报「窗口外」')
  console.log('PASS 假设1 守卫：带 symbol 筛选时不误报窗口外')
  await act(async () => { sTree.unmount() })
}

// ---- 跨源对账卡片：多源偏差必须自己说话，而不是留给 AI 工具 ----
{
  const now = '2026-12-08T00:00:00.000Z'
  const mkResult = (sources, facts) => ({
    ...queryResult,
    filters: { from: '2026-12-01T00:00:00.000Z', to: now, limit: 100 },
    total: facts.length,
    returned: facts.length,
    quality: { ok: facts.length, suspicious: 0, sources },
    facts,
  })
  const marketFacts = [
    { factId: 'r-1', revision: 1, category: 'market', sourceId: 'binance', symbol: 'BTCUSDT', naturalKey: 'r1', observedAt: '2026-12-07T00:00:00.000Z', period: '2026-12-07', collectedAt: now, ingestedAt: now, rawArchiveId: 'ra1', quality: { status: 'ok', rules: [] }, fields: { close: 100 } },
    { factId: 'r-2', revision: 1, category: 'market', sourceId: 'okx', symbol: 'BTCUSDT', naturalKey: 'r2', observedAt: '2026-12-07T00:00:00.000Z', period: '2026-12-07', collectedAt: now, ingestedAt: now, rawArchiveId: 'ra2', quality: { status: 'ok', rules: [] }, fields: { close: 104 } },
  ]

  const divergentReport = {
    symbol: '', field: 'close', thresholdPct: 1,
    compared: 1, singleSource: 0, divergentCount: 1, factsAnalyzed: 2, truncated: false,
    groups: [{
      symbol: 'BTCUSDT', category: 'market', period: '2026-12-07',
      observations: [
        { sourceId: 'binance', factId: 'r-1', revision: 1, value: 100 },
        { sourceId: 'okx', factId: 'r-2', revision: 1, value: 104 },
      ],
      spreadPct: 4, divergent: true,
    }],
  }
  const reconcileCalls = []
  const queryCalls = []
  // 阈值 5% 时这两条报价（100 / 104）落在口径内，报告应转为「一致」。
  const reportFor = payload => (payload?.thresholdPct === 5
    ? { ...divergentReport, thresholdPct: 5, divergentCount: 0, groups: [] }
    : divergentReport)
  const rpcR = {
    async call(channel, method, payload) {
      if (method === 'overview') return { ok: true, value: { status: { sources: [] } } }
      if (method === 'query') { queryCalls.push(payload); return { ok: true, value: mkResult(['binance', 'okx'], marketFacts) } }
      if (method === 'reconcile') { reconcileCalls.push(payload); return { ok: true, value: reportFor(payload) } }
      return { ok: false, error: { code: 'unknown', message: 'unknown' } }
    },
  }
  const translationsR = []
  let rTree
  await act(async () => {
    rTree = create(React.createElement(module.DataBrowse, {
      rpc: rpcR,
      t: (key, params) => { translationsR.push([key, params]); return key },
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const rText = JSON.stringify(rTree.toJSON())
  assert.equal(reconcileCalls.length, 1, '多来源时应发起一次 reconcile 查询')
  assert.ok(rText.includes('browse.reconcile.title'), '多来源结果应显示跨源对账卡片')
  assert.ok(rText.includes('browse.reconcile.divergent'), '存在超阈值偏差时应报分歧，而不是显示一致')
  assert.ok(rText.includes('binance') && rText.includes('okx'), '卡片要列出参与比对的两个来源')
  assert.ok(rText.includes('4.00%'), '卡片要显示实际偏差率')
  const divergentParams = translationsR.find(([key]) => key === 'browse.reconcile.divergent')?.[1]
  assert.equal(divergentParams?.n, 1, '分歧文案要带分歧组数')
  assert.equal(divergentParams?.c, 1, '分歧文案要带可比统计期数')
  assert.equal(divergentParams?.p, 1, '分歧文案要带当前阈值，用户才知道口径')
  assert.equal(reconcileCalls[0]?.thresholdPct, 1, '首次对账必须显式带上默认阈值 1，不依赖服务端默认值')
  console.log('PASS 跨源对账：多源偏差在界面上可见，带来源、偏差率与阈值')

  // 阈值可调：改档位只重算对账，事实查询一次都不能多发（表格/K 线不该动）。
  const queryCallsBefore = queryCalls.length
  const thresholdSelect = () => rTree.root.findAll(node =>
    node.type === 'select'
    && typeof node.props.className === 'string'
    && node.props.className.includes('browse-reconcile-threshold-select'))[0]
  assert.ok(thresholdSelect(), '对账卡片应提供一个阈值下拉')
  assert.equal(thresholdSelect().props.value, '1', '下拉初始值应是当前阈值')
  await act(async () => {
    thresholdSelect().props.onChange({ target: { value: '5' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(reconcileCalls.length, 2, '改阈值应只重发一次对账请求')
  assert.equal(reconcileCalls[1].thresholdPct, 5, '第二次对账必须带上用户选的阈值')
  assert.equal(reconcileCalls[1].from, reconcileCalls[0].from, '重算对账要复用上次查询的时间窗口，不能重新取 now')
  assert.equal(reconcileCalls[1].to, reconcileCalls[0].to, '时间窗口上界同样必须复用')
  assert.equal(queryCalls.length, queryCallsBefore, '改阈值不得重新查询事实')
  const rTextAfter = JSON.stringify(rTree.toJSON())
  assert.ok(rTextAfter.includes('browse.reconcile.ok'), '阈值放宽到 5% 后应显示「一致」')
  assert.ok(!rTextAfter.includes('browse-reconcile-row'), '一致时不得残留分歧行')
  assert.equal(thresholdSelect().props.value, '5', '下拉要停在新阈值上')
  console.log('PASS 跨源对账：阈值可调，只重算对账、不重查事实')

  // 阈值在会话内保持：重新查询后仍用 5%，不被打回默认 1。
  const rerunBtn = rTree.root.findAllByType('button').find(node =>
    typeof node.props.className === 'string' && node.props.className.includes('dcx-btn-primary'))
  await act(async () => {
    rerunBtn.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(queryCalls.length, queryCallsBefore + 1, '点查询应重新查事实')
  assert.equal(reconcileCalls[reconcileCalls.length - 1].thresholdPct, 5, '重查事实后阈值应保持用户选择')
  console.log('PASS 跨源对账：阈值在会话内保持，不随查询重置')

  await act(async () => { rTree.unmount() })

  // 单来源：compare=0，不渲染卡片（也不能因为“没有分歧”而报「一致」）。
  const singleCalls = []
  const rpcS = {
    async call(channel, method) {
      if (method === 'overview') return { ok: true, value: { status: { sources: [] } } }
      if (method === 'query') return { ok: true, value: mkResult(['binance'], [marketFacts[0]]) }
      if (method === 'reconcile') { singleCalls.push(method); return { ok: true, value: { ...divergentReport, compared: 0, divergentCount: 0, groups: [] } } }
      return { ok: false, error: { code: 'unknown', message: 'unknown' } }
    },
  }
  let sTree
  await act(async () => {
    sTree = create(React.createElement(module.DataBrowse, { rpc: rpcS, t: key => key }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const sText = JSON.stringify(sTree.toJSON())
  assert.equal(singleCalls.length, 0, '单来源时不应发起对账查询（无从比对）')
  assert.ok(!sText.includes('browse.reconcile.title'), '单来源时不得渲染对账卡片')
  assert.ok(!sText.includes('browse.reconcile.ok'), '单来源时不得声称「多来源一致」')
  console.log('PASS 跨源对账：单来源不占版面、不发多余查询')
  await act(async () => { sTree.unmount() })

  // 分歧超过 8 条：卡片只列前 8 条，但必须自己说明「还有 N 条没展示」。
  const manyGroups = Array.from({ length: 11 }, (_, index) => ({
    symbol: 'BTCUSDT', category: 'market', period: `2026-12-0${(index % 9) + 1}`,
    observations: [
      { sourceId: 'binance', factId: `m${index}-a`, revision: 1, value: 100 },
      { sourceId: 'okx', factId: `m${index}-b`, revision: 1, value: 105 },
    ],
    spreadPct: 5, divergent: true,
  }))
  const manyReport = { ...divergentReport, compared: 11, divergentCount: 11, groups: manyGroups }
  const translationsM = []
  const rpcM = {
    async call(channel, method) {
      if (method === 'overview') return { ok: true, value: { status: { sources: [] } } }
      if (method === 'query') return { ok: true, value: mkResult(['binance', 'okx'], marketFacts) }
      if (method === 'reconcile') return { ok: true, value: manyReport }
      return { ok: false, error: { code: 'unknown', message: 'unknown' } }
    },
  }
  let mTree
  await act(async () => {
    mTree = create(React.createElement(module.DataBrowse, {
      rpc: rpcM,
      t: (key, params) => { translationsM.push([key, params]); return key },
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const mText = JSON.stringify(mTree.toJSON())
  assert.ok(mText.includes('browse.reconcile.more'), '分歧超过展示上限时必须说明还有多少条未展示')
  const moreParams = translationsM.find(([key]) => key === 'browse.reconcile.more')?.[1]
  assert.equal(moreParams?.n, 3, '未展示条数应等于分歧总数减卡片上限（11-8=3）')
  const manyParams = translationsM.find(([key]) => key === 'browse.reconcile.divergent')?.[1]
  assert.equal(manyParams?.n, 11, '头部计数必须是全量分歧数，不能被展示上限带偏')
  console.log('PASS 跨源对账：展示上限有明确提示，头部计数仍是全量')
  await act(async () => { mTree.unmount() })

  // 切档在途期：新报告还没回来，头部文案必须继续按旧报告自己的阈值说话，
  // 否则会出现「1 个统计期偏差超过 5%」——那个 1 其实是按 1% 算出来的。
  // 用可控 Promise 卡住第二次 reconcile，才有一段真实可断言的在途窗口。
  const deferred = () => {
    let settle
    const promise = new Promise(resolve => { settle = resolve })
    return { promise, settle }
  }
  const firstReconcile = deferred()
  const secondReconcile = deferred()
  const deferredQueue = [firstReconcile, secondReconcile]
  let deferredIndex = 0
  const rpcT = {
    async call(channel, method) {
      if (method === 'overview') return { ok: true, value: { status: { sources: [] } } }
      if (method === 'query') return { ok: true, value: mkResult(['binance', 'okx'], marketFacts) }
      if (method === 'reconcile') {
        const slot = deferredQueue[deferredIndex++]
        return slot ? slot.promise : { ok: true, value: divergentReport }
      }
      return { ok: false, error: { code: 'unknown', message: 'unknown' } }
    },
  }
  const translationsT = []
  let tTree
  await act(async () => {
    tTree = create(React.createElement(module.DataBrowse, {
      rpc: rpcT,
      t: (key, params) => { translationsT.push([key, params]); return key },
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.ok(!JSON.stringify(tTree.toJSON()).includes('browse.reconcile.title'), '首次对账未返回时不应提前渲染卡片')
  await act(async () => {
    firstReconcile.settle({ ok: true, value: divergentReport })
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const thresholdSelectT = () => tTree.root.findAll(node =>
    node.type === 'select'
    && typeof node.props.className === 'string'
    && node.props.className.includes('browse-reconcile-threshold-select'))[0]
  assert.equal(thresholdSelectT().props.value, '1', '首次报告回来后下拉应停在报告阈值')
  await act(async () => {
    thresholdSelectT().props.onChange({ target: { value: '5' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(thresholdSelectT().props.value, '5', '选了新档位，下拉要立刻跟着动')
  const inFlightParams = [...translationsT].reverse()
    .find(([key]) => key === 'browse.reconcile.divergent')?.[1]
  assert.equal(inFlightParams?.p, 1, '新报告未到前，头部阈值必须沿用旧报告的 1，不能提前写 5')
  await act(async () => {
    secondReconcile.settle({ ok: true, value: { ...divergentReport, thresholdPct: 5, divergentCount: 0, groups: [] } })
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const tText = JSON.stringify(tTree.toJSON())
  assert.ok(tText.includes('browse.reconcile.ok'), '新报告回来后应显示「一致」')
  const settledParams = [...translationsT].reverse()
    .find(([key]) => key === 'browse.reconcile.ok')?.[1]
  assert.equal(settledParams?.p, 5, '新报告的文案阈值要跟着报告变成 5')
  assert.equal(thresholdSelectT().props.value, '5', '报告回来后下拉仍停在用户选的档位')
  console.log('PASS 跨源对账：切档在途期文案留在旧口径，下拉已是新档位')
  await act(async () => { tTree.unmount() })
}

await act(async () => { tree.unmount(); configTree.unmount() })
