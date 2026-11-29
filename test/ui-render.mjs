/**
 * 渲染冒烟：用 React 18 + react-test-renderer 直接挂载构建产物里的两个组件。
 * 只验证“能渲染、能读数据、交互入口在”，不依赖 DSH 宿主。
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

const calls = []
const rpc = {
  async call(channel, method, payload) {
    calls.push([channel, method, payload])
    return { ok: true, value: overview }
  },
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

await act(async () => { tree.unmount(); configTree.unmount() })
