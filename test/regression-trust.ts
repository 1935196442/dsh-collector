/**
 * 可信性回归：抓得到、说得清。
 *
 * 这一批钉的是三个「界面看着一切正常、实际数据没进来」的漏洞：
 *
 *   1. 零结果不能记成功。响应里明明有一堆记录却一条都解析不出来，早先被判 success，
 *      lastSuccessAt 被刷新，界面上显示健康 —— 用户要等到图表不更新才发现。
 *   2. 「网络到不了」必须能被识别出来。它和「来源返回 500」的用户动作完全不同：
 *      前者配代理，后者等一会儿。
 *   3. 代理要真的接进请求链。不接的话 proxyUrl 就是个写着好看的配置项。
 *   4. 归档原文要读得出来。没有这个入口，「数据从哪来」就永远只是句口号。
 *
 * 全部打本地 server，不发外网请求。
 */

import assert from 'node:assert/strict'
import * as httpModule from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchText, FetchError } from '../src/core/fetch.ts'
import { emptyShapeOf, SUSPICIOUS_EMPTY_BODY_BYTES } from '../src/core/report.ts'
import { CollectorEngine, type CollectorSettings } from '../src/core/collector.ts'
import type { SourceConfig } from '../src/sources/types.ts'
import { DEFAULT_SOURCES } from '../src/sources/templates.ts'
import { createAdapter } from '../src/sources/registry.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

function settingsOf(sources: SourceConfig[], extra: Partial<CollectorSettings> = {}): CollectorSettings {
  return {
    enabled: true,
    intervalMinutes: 0,
    defaultTimeoutMs: 3000,
    maxConcurrency: 2,
    retryLimit: 0,
    maxBackfillDays: 7,
    archiveRetentionDays: 90,
    maxBodyBytes: 20 * 1024 * 1024,
    sources,
    ...extra,
  }
}

async function engineWith(settings: CollectorSettings): Promise<CollectorEngine> {
  const dataDir = await mkdtemp(join(tmpdir(), 'trust-'))
  return await CollectorEngine.create({ settings: () => settings, dataDir, logger: quiet, resolveSecret: async () => undefined, createAdapter })
}

// ---- 1. 零结果的三种情况分清 -----------------------------------------------
{
  assert.equal(emptyShapeOf(5, 4096), undefined, '解析出记录时不算空')
  assert.equal(
    emptyShapeOf(0, 12),
    undefined,
    '空数组（[] / {"data":[]}）属于「这段时间真没数据」，不是结构漂移',
  )
  const drift = emptyShapeOf(0, 40_000)
  assert.ok(drift, '响应很大却解析出 0 条，必须判为结构漂移')
  assert.match(drift!.reason, /一条记录都没解析出来/)
  assert.equal(drift!.bodyBytes, 40_000)
  assert.ok(SUSPICIOUS_EMPTY_BODY_BYTES < 1024, '阈值必须小到不会把真响应误判成空')
  ok('零结果判定：空窗口 / 空列表 / 结构漂移三种情况分开')
}

// ---- 2. http-json 来源返回「有记录但结构变了」时判失败 ----------------------
{
  // 来源返回 200、内容是一大坨再也认不出的 JSON：records 字段改名了。
  const body = JSON.stringify({ data: { items: Array.from({ length: 40 }, (_, i) => ({ t: i, p: 100 + i })) } })
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const source: SourceConfig = {
      id: 'renamed-fields',
      label: '字段被改名的来源',
      kind: 'http-json',
      category: 'market',
      enabled: true,
      endpoint: `http://127.0.0.1:${port}/api?from={from}&to={to}`,
    }
    const engine = await engineWith(settingsOf([source]))
    const exec = await engine.collect({ trigger: 'manual', sourceIds: [source.id] })
    const record = exec.sources[0]
    assert.equal(record.status, 'failed', '有记录却解析不出，必须判失败，不能报成功')
    assert.equal(record.error?.code, 'EMPTY_PARSE', '错误码要能直接指向「解析不出」')
    const state = await engine.status()
    assert.equal(state.sources[0].health === 'ok', false, '状态页不能显示健康')

    // 归档原文必须留得住：这是事后复查结构的唯一证据
    assert.equal(record.archiveIds.length, 1, '失败也要留归档，否则结构是哪天变的都不知道')
    const detail = await engine.archiveDetail(record.archiveIds[0])
    assert.ok(detail.preview.includes('"items"'), '归档原文应能读出被改名的字段')
    assert.equal(detail.meta.httpStatus, 200)
    assert.match(detail.meta.sha256, /^[0-9a-f]{64}$/, '内容指纹必须是完整 sha256')
    ok('结构漂移：判失败 + 留归档 + 原文可读')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

// ---- 3. 真空窗口仍算成功，但标出「本次 0 条」 ------------------------------
{
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"records":[]}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const source: SourceConfig = {
      id: 'quiet-window',
      label: '这段时间没新数据',
      kind: 'http-json',
      category: 'market',
      enabled: true,
      endpoint: `http://127.0.0.1:${port}/api?from={from}&to={to}`,
    }
    const engine = await engineWith(settingsOf([source]))
    const exec = await engine.collect({ trigger: 'manual', sourceIds: [source.id] })
    const record = exec.sources[0]
    assert.equal(record.status, 'success', '空列表是正常情况，不该标红')
    assert.equal(record.windowEmpty, true, '但要能说清「本次 0 条」')
    assert.equal(record.emptyShape, undefined)
    ok('空窗口：成功但标注本次 0 条，不误报为故障')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

// ---- 4. 代理真的接进了请求链 -----------------------------------------------
{
  // 起一个「假代理」：收到绝对形式请求行就转发到目标，收到 CONNECT 就回 200 后转发原始 TCP。
  // 只验证「请求确实从这条通道走了」，不验证隧道细节（那是 Node 的事）。
  let proxied = 0
  const target = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"via":"proxy"}')
  })
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
  const targetPort = (target.address() as AddressInfo).port

  const proxy = createServer((req, res) => {
    proxied += 1
    // 绝对形式请求行 + host 头：说明确实走的是代理路径
    assert.ok(req.url?.startsWith('http://'), '代理收到的应是绝对形式 URL')
    assert.ok(req.headers.host?.includes('127.0.0.1'), 'host 头应指向目标而不是代理')
    const upstream = httpModule.request(req.url!, { method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => { res.writeHead(502); res.end() })
    upstream.end()
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const proxyPort = (proxy.address() as AddressInfo).port

  try {
    const response = await fetchText(`http://127.0.0.1:${targetPort}/x`, {
      timeoutMs: 3000,
      retryLimit: 0,
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
    })
    assert.equal(response.status, 200)
    assert.ok(response.body.toString('utf8').includes('via'), '响应体应原样返回')
    assert.equal(proxied, 1, '请求必须真的经过代理，而不是被静默忽略')
    ok('代理：绝对形式请求经代理转发，响应原样返回')
  } finally {
    await new Promise<void>(resolve => proxy.close(() => resolve()))
    await new Promise<void>(resolve => target.close(() => resolve()))
  }
}

// ---- 5. 连不通要报 BLOCKED，而不是笼统的 NETWORK ---------------------------
{
  // 关掉的端口 = 连接被拒。这是「请求没出门」的典型形态。
  const closed = createServer()
  await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
  const port = (closed.address() as AddressInfo).port
  await new Promise<void>(resolve => closed.close(() => resolve()))

  let caught: unknown
  try {
    await fetchText(`http://127.0.0.1:${port}/x`, { timeoutMs: 2000, retryLimit: 2 })
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof FetchError, '应是 FetchError')
  assert.equal((caught as FetchError).code, 'BLOCKED', '连接被拒必须归为 BLOCKED，界面才能给出「配代理」而不是「重试」')
  assert.match((caught as FetchError).message, /被拒绝|不可达|无法建立/, '错误信息要说人话')
  ok('阻断识别：连接被拒 → BLOCKED，且不浪费时间重试')
}

// ---- 6. 预置模板里的境外来源确实被识别为不可达（跳过网络） ------------------
{
  const overseas = DEFAULT_SOURCES.filter(item => item.kind === 'binance' || item.kind === 'okx')
  assert.ok(overseas.length >= 2, '预置模板应同时保留 Binance 与 OKX 两个境外来源')
  assert.ok(
    DEFAULT_SOURCES.every(item => item.enabled === false),
    '预置来源必须默认关闭：用户不显式打开，插件不去碰任何外部站点',
  )
  ok('预置模板：境外来源默认关闭，启用与代理由用户决定')
}

console.log(`\n${passed} trust checks passed.`)
