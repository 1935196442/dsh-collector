/**
 * 生成采集台的静态预览：用构建产物里的真实组件 + 示例数据渲染成 HTML。
 * 预览不是独立实现，组件与样式都来自 lib/client.js。
 */

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsxRuntime from 'react/jsx-runtime'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const code = await readFile(join(root, 'lib/client.js'), 'utf8')

let registration = null
globalThis.window = {
  __ModuleLoader__: { load(options) { registration = options } },
  confirm: () => true,
}
globalThis.document = {
  documentElement: { lang: 'zh-CN' },
  head: { append() {} },
  createElement() { return { dataset: {}, remove() {} } },
}

new Function('window', 'document', code)(globalThis.window, globalThis.document)
const module = registration.factory((id) => {
  if (id === 'react') return React
  if (id === 'react/jsx-runtime') return jsxRuntime
  throw new Error(`unexpected external: ${id}`)
})

const overview = {
  status: {
    generatedAt: '2026-11-30T03:20:00.000Z',
    contractVersion: 'collector.fact/v1',
    enabled: true,
    intervalMinutes: 30,
    dataDir: 'C:/Users/demo/.dsh/collector',
    sources: [
      {
        sourceId: 'binance-btc-1h',
        label: 'Binance BTC 1小时 K线',
        category: 'market',
        kind: 'binance',
        enabled: true,
        health: 'ok',
        consecutiveFailures: 0,
        latestObservedAt: '2026-11-30T02:59:59.999Z',
        latestAgeMinutes: 12,
      },
      {
        sourceId: 'em-index-000001',
        label: '上证指数日线',
        category: 'market',
        kind: 'eastmoney',
        enabled: true,
        health: 'ok',
        consecutiveFailures: 0,
        latestObservedAt: '2026-11-28T07:00:00.000Z',
        latestAgeMinutes: 1170,
      },
      {
        sourceId: 'em-news-caijing',
        label: '财经新闻',
        category: 'news',
        kind: 'em-news',
        enabled: true,
        health: 'degraded',
        consecutiveFailures: 1,
        latestObservedAt: '2026-11-30T02:10:00.000Z',
        latestAgeMinutes: 62,
        gapHint: '最新数据距今 62 分钟，超过预期节奏 30 分钟的 3 倍，可能存在缺口或来源延迟',
        lastError: { code: 'TIMEOUT', message: '请求超时（10000ms）', at: '2026-11-30T02:40:00.000Z' },
      },
      {
        sourceId: 'em-macro-cpi',
        label: 'CPI 月度指标',
        category: 'macro',
        kind: 'em-macro',
        enabled: false,
        health: 'paused',
        consecutiveFailures: 0,
      },
    ],
    recentExecutions: [],
    storage: { archiveFiles: 18, archiveBytes: 7_340_032, facts: 1264, revisions: 1311 },
  },
  archives: [
    { archiveId: 'binance-btc-1h/2026-11-30/6f2a91c4d8e35b70a1c9', sourceId: 'binance-btc-1h', category: 'market', fetchedAt: '2026-11-30T03:05:00.000Z', bytes: 2_048_000 },
    { archiveId: 'em-news-caijing/2026-11-30/41b7e0aa92c4d15f38de', sourceId: 'em-news-caijing', category: 'news', fetchedAt: '2026-11-30T02:15:00.000Z', bytes: 96_512 },
    { archiveId: 'em-index-000001/2026-11-28/9c34f0de11a7b8c2d5e6', sourceId: 'em-index-000001', category: 'market', fetchedAt: '2026-11-28T05:05:00.000Z', bytes: 2_046_720 },
  ],
  executions: [
    {
      execId: 'exec-20261130030000-9f2c1a', trigger: 'schedule', status: 'partial', startedAt: '2026-11-30T03:00:00.000Z',
      counts: { written: 24, rejected: 1, suspicious: 0, archived: 2, parsed: 25, failed: 1 },
      errors: [{ code: 'TIMEOUT', message: '请求超时（10000ms）', sourceId: 'em-news-caijing' }],
    },
    {
      execId: 'exec-20261130023000-4b71c0', trigger: 'manual', status: 'success', startedAt: '2026-11-30T02:30:00.000Z',
      counts: { written: 12, rejected: 0, suspicious: 0, archived: 1, parsed: 12, failed: 0 },
    },
    {
      execId: 'exec-20261130020000-1d8e77', trigger: 'replay', status: 'success', startedAt: '2026-11-30T02:00:00.000Z',
      counts: { written: 0, rejected: 0, suspicious: 0, archived: 0, parsed: 12, failed: 0 },
    },
  ],
  ui: { version: '2.0.0', dataDir: 'C:/Users/demo/.dsh/collector' },
}

const rpc = { async call() { return { ok: true, value: overview } } }
const zh = module.zh
const t = (key, vars) => {
  const template = zh[key] ?? key
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])))
}

const body = renderToStaticMarkup(React.createElement(module.CollectorDashboard, { rpc, t, initial: overview }))

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>采集台 · 静态预览</title>
<style>
  :root { color-scheme: dark; }
  body {
    margin: 0;
    background: #16171a;
    color: #e6e7ea;
    font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  }
  .preview-note {
    position: sticky; top: 0; z-index: 9;
    padding: 8px 16px; font-size: 12px;
    background: rgba(91,140,255,.16); color: #a9c1ff;
    border-bottom: 1px solid rgba(91,140,255,.3);
  }
  ${module.DASHBOARD_CSS}
  ${module.BROWSE_CSS}
</style>
</head>
<body>
  <div class="preview-note">静态预览 · 示例数据 · 实际界面在 DSH 左侧栏「采集台」，数据由 Host RPC 实时提供</div>
  ${body}
</body>
</html>
`

await writeFile(join(root, 'docs/preview-collector.html'), html, 'utf8')
console.log('wrote docs/preview-collector.html')
