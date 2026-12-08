/**
 * 复核缺陷整改回归（F1~F9）。
 *
 * 与既有 regression-* 用例同一套离线风格：不联网、不写用户目录，需要桩的环节用
 * 本地 node:http 桩服务器或内存假适配器。先红后绿的证据见会话证据文件。
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import net, { type AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEastmoneyAdapter } from '../src/sources/eastmoney.ts'
import { createBinanceAdapter } from '../src/sources/binance.ts'
import { createOkxAdapter } from '../src/sources/okx.ts'
import { createEmNewsAdapter } from '../src/sources/emNews.ts'
import type { FetchContext, RawFetch, SourceAdapter, SourceConfig } from '../src/sources/types.ts'
import type { CandidateFact } from '../src/core/contract.ts'
import { fetchText, resetRateLimit, FetchError } from '../src/core/fetch.ts'
import { apply, type CollectorConfig } from '../src/index.ts'
import {
  CollectorEngine, type CollectorSettings, type EngineRuntime,
} from '../src/core/collector.ts'

const here = dirname(fileURLToPath(import.meta.url))

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

// ---- F1：东财分钟 K 线解析崩溃 -------------------------------------------
// 旧实现不管 klt 都拼 `${date}T15:00:00+08:00`，分钟线 date 带时分时得到 Invalid Date，
// `.toISOString()` 抛 RangeError，整批采集失败。修复后按 klt 分支解析，坏行跳过计数。
{
  const body = await readFile(join(here, '..', 'fixtures', 'eastmoney-klt1.json'))
  const adapter = createEastmoneyAdapter({
    id: 'em-m1',
    label: '茅台分钟线',
    kind: 'eastmoney',
    category: 'market',
    enabled: true,
    secid: '1.600519',
    klt: 1,
  })

  // 1. 不抛错；2. 两条；3. observedAt 按东八区 09:31 → UTC 01:31；4. 自然键组成未变。
  const facts = adapter.parse(body, { fetchedAt: '2026-11-30T08:00:00.000Z' })
  assert.equal(facts.length, 2, '分钟线两条都应解析出来')
  assert.equal(facts[0].observedAt, '2026-11-30T01:31:00.000Z', '分钟线应按东八区解析到分钟再转 UTC')
  assert.equal(
    facts[0].naturalKey,
    '{"date":"2026-11-30 09:31","klt":1,"secid":"1.600519","source":"em-m1"}',
    'naturalKey 组成必须与改动前一致（去重不能失效）',
  )
  ok('F1：分钟线解析不抛错，observedAt 与自然键符合预期')

  // 追加一条坏日期：跳过并计数，整批仍返回 2 条，不抛错。
  const badPayload = {
    data: {
      name: '贵州茅台',
      klines: [
        '2026-11-30 09:31,1500.00,1502.50,1503.00,1499.00,12000,18012000.00,0.27',
        '2026-11-30 09:32,1502.50,1501.00,1503.50,1500.50,9000,13509000.00,0.20',
        'not-a-date,1,2,3,4,5,6,7',
      ],
    },
  }
  const factsBad = adapter.parse(Buffer.from(JSON.stringify(badPayload), 'utf8'), { fetchedAt: '2026-11-30T08:00:00.000Z' })
  assert.equal(factsBad.length, 2, '坏日期行应被跳过，不影响其余记录')
  ok('F1：单条坏日期跳过计数，整批不失效')
}

// ---- F2 分页补齐 + 截断标记 ---------------------------------------------
// 离线桩：四个适配器的生产端点都是 https。fetch.ts 对 https 目标经代理走 HTTP CONNECT
// 隧道（明文绝对形式转发那条只服务 http 目标），所以适配器用例把 proxyUrl 指到一个本地
// 「CONNECT 中继代理」：代理回 200 后把隧道管道接到本地自签 https 桩。全程不联网、
// 不引入第二个 HTTP 客户端；TLS 校验仅在桩存活期间临时关闭，与 regression-socks5 的
// B 用例同一做法，关闭时恢复原值，不进入插件运行时。

const PFX_PATH = join(here, '..', 'fixtures', 'localhost-test.pfx')

type StubHandler = (query: URLSearchParams, callIndex: number) => { body: unknown }

interface HttpStub {
  port: number
  calls: URLSearchParams[]
  close(): Promise<void>
}

/** 直连 http 桩：供不经代理、目标本身就是 127.0.0.1 的用例（F4 串行链）。 */
function startHttpStub(handler: StubHandler): Promise<HttpStub> {
  const calls: URLSearchParams[] = []
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    calls.push(u.searchParams)
    const out = handler(u.searchParams, calls.length)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(out.body))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        port,
        calls,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

interface TunnelStub {
  proxyUrl: string
  calls: URLSearchParams[]
  close(): Promise<void>
}

/** CONNECT 中继代理 + 本地自签 https 桩：适配器经 FetchContext.proxyUrl 指到这里。 */
function startTunnelStub(handler: StubHandler): Promise<TunnelStub> {
  const calls: URLSearchParams[] = []
  const held: Array<{ destroy(): void }> = []
  const savedReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

  const target = createHttpsServer({ pfx: readFileSync(PFX_PATH), passphrase: 'dsh-test' }, (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    calls.push(u.searchParams)
    const out = handler(u.searchParams, calls.length)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(out.body))
  })

  return new Promise((resolve) => {
    target.listen(0, '127.0.0.1', () => {
      const targetPort = (target.address() as AddressInfo).port
      const relay = createServer()
      relay.on('connect', (_req, clientSocket, head) => {
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
          held.push(clientSocket, upstream)
          clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n')
          if (head && head.length) upstream.write(head)
          upstream.pipe(clientSocket)
          clientSocket.pipe(upstream)
        })
        upstream.on('error', () => clientSocket.destroy())
        clientSocket.on('error', () => upstream.destroy())
      })
      relay.listen(0, '127.0.0.1', () => {
        const relayPort = (relay.address() as AddressInfo).port
        resolve({
          proxyUrl: `http://127.0.0.1:${relayPort}`,
          calls,
          close: async () => {
            held.forEach((socket) => socket.destroy())
            await new Promise<void>((done) => relay.close(() => done()))
            await new Promise<void>((done) => target.close(() => done()))
            process.env.NODE_TLS_REJECT_UNAUTHORIZED = savedReject
          },
        })
      })
    })
  })
}

function fetchCtx(from: Date, to: Date, proxyUrl?: string): FetchContext {
  return {
    from,
    to,
    timeoutMs: 2000,
    retryLimit: 0,
    signal: new AbortController().signal,
    maxBodyBytes: 4 * 1024 * 1024,
    proxyUrl,
    resolveSecret: async () => undefined,
  }
}

// 夹具步长取 60s：1000 根满页也要落在测试窗口内，避免被「游标超过 to」的正常退出打断。
const BN_STEP = 60_000
function bnRow(openTime: number): unknown[] {
  return [openTime, 100, 101, 99, 100.5, 1, openTime + BN_STEP - 1, 2, 3]
}

// F2-1 Binance 翻页：第 1 页满 1000，第 2 页 68 根 → 共 168 根，complete=true。
{
  const from = new Date(Date.UTC(2026, 10, 23, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 11, 1, 0, 0, 0))
  const startMs = from.getTime()
  const stub = await startTunnelStub((_q, n) => ({
    body: n === 1
      ? Array.from({ length: 1000 }, (_, i) => bnRow(startMs + i * BN_STEP))
      : Array.from({ length: 68 }, (_, i) => bnRow(startMs + 1000 * BN_STEP + i * BN_STEP)),
  }))
  try {
    const source = {
      id: 'bn-stub', label: 'Binance 桩', kind: 'binance' as const, category: 'market' as const,
      enabled: true, symbol: 'BTCUSDT', interval: '1h', minIntervalMs: 0,
    }
    const adapter = createBinanceAdapter(source)
    const raw = await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    assert.equal(stub.calls.length, 2, '满页之后应翻第二页')
    assert.equal(raw.complete, true)
    const facts = adapter.parse(raw.body, { fetchedAt: '2026-11-30T08:00:00.000Z', from, to })
    // 两页行数相加：1000 + 68 = 1068（文档正文的「168」是旧 100 根上限叙事的残留）。
    assert.equal(facts.length, 1068)
    ok('F2 Binance 翻页：两页合并 1068 根，complete=true')
  } finally {
    await stub.close()
  }
}

// F2-2 Binance 触顶：桩永远满页 → 达 MAX_PAGES 后 complete=false，原因提示缩短回补。
{
  const from = new Date(Date.UTC(2026, 10, 23, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 11, 1, 0, 0, 0))
  const startMs = from.getTime()
  const stub = await startTunnelStub(() => ({
    body: Array.from({ length: 1000 }, () => bnRow(startMs)),
  }))
  try {
    const source = {
      id: 'bn-cap', label: 'Binance 触顶桩', kind: 'binance' as const, category: 'market' as const,
      enabled: true, symbol: 'BTCUSDT', interval: '1h', minIntervalMs: 0,
    }
    const adapter = createBinanceAdapter(source)
    const raw = await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    assert.equal(raw.complete, false)
    assert.match(raw.incompleteReason ?? '', /请缩短回补天数/)
    ok('F2 Binance 触顶：达 MAX_PAGES 标记 complete=false')
  } finally {
    await stub.close()
  }
}

// F2-3 OKX 去重：两页在边界重复一根 → 解析结果无重复 naturalKey。
{
  const OKX_STEP = 3_600_000
  const okxRow = (ts: number): unknown[] => [String(ts), '100', '101', '99', '100.5', '1', '2', '3']
  const from = new Date(Date.UTC(2026, 10, 23, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 11, 1, 0, 0, 0))
  const T0 = to.getTime()
  const stub = await startTunnelStub((_q, n) => {
    if (n === 1) {
      return { body: { code: '0', msg: '', data: Array.from({ length: 100 }, (_, i) => okxRow(T0 - i * OKX_STEP)) } }
    }
    const oldest = T0 - 99 * OKX_STEP
    const data = [okxRow(oldest), ...Array.from({ length: 99 }, (_, i) => okxRow(oldest - (i + 1) * OKX_STEP))]
    return { body: { code: '0', msg: '', data } }
  })
  try {
    const source = {
      id: 'okx-stub', label: 'OKX 桩', kind: 'okx' as const, category: 'market' as const,
      enabled: true, symbol: 'BTC-USDT', interval: '1H', minIntervalMs: 0,
    }
    const adapter = createOkxAdapter(source)
    const raw = await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    const facts = adapter.parse(raw.body, { fetchedAt: '2026-11-30T08:00:00.000Z', from, to })
    const keys = facts.map(fact => fact.naturalKey)
    assert.equal(new Set(keys).size, keys.length, '翻页边界重复根不得产生重复自然键')
    ok('F2 OKX 去重：跨页边界重复一根只保留一条')
  } finally {
    await stub.close()
  }
}

// F2-4a 东财日线：7 天窗口一片即可，只请求 1 次。
{
  const from = new Date(Date.UTC(2026, 10, 24, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 10, 31, 0, 0, 0))
  const stub = await startTunnelStub(() => ({
    body: { data: { name: '上证指数', klines: ['2026-11-24,3000,3001,2999,3000.5,1,2,3'] } },
  }))
  try {
    const source = {
      id: 'em-day', label: '东财日线桩', kind: 'eastmoney' as const, category: 'market' as const,
      enabled: true, secid: '1.000001', klt: 101, minIntervalMs: 0,
    }
    const adapter = createEastmoneyAdapter(source)
    await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    assert.equal(stub.calls.length, 1, '日线 7 天窗口只请求一次')
    ok('F2 东财日线切片：7 天窗口只请求 1 次')
  } finally {
    await stub.close()
  }
}

// F2-4b 东财分钟线：40 天窗口超 MAX_SLICES（30 个自然日）→ complete=false。
{
  const from = new Date(Date.UTC(2026, 9, 22, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 11, 1, 0, 0, 0))
  const stub = await startTunnelStub(() => ({
    body: { data: { name: '上证指数', klines: ['2026-11-01 09:31,3000,3001,2999,3000.5,1,2,3'] } },
  }))
  try {
    const source = {
      id: 'em-min', label: '东财分钟线桩', kind: 'eastmoney' as const, category: 'market' as const,
      enabled: true, secid: '1.000001', klt: 1, minIntervalMs: 0,
    }
    const adapter = createEastmoneyAdapter(source)
    const raw = await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    assert.equal(raw.complete, false)
    assert.match(raw.incompleteReason ?? '', /30 个自然日/)
    ok('F2 东财分钟线切片：40 天窗口超限标记 complete=false，原因含 30 个自然日')
  } finally {
    await stub.close()
  }
}

// F2-4c 东财分钟线：窗口内每个自然日只能发一次请求。
//
// 回归的缺陷：东财 beg/end 只接受 YYYYMMDD，旧实现按「周期毫秒 × 500」切片，
// 同一天内的多个切片会生成完全相同的 beg/end —— 把同一天重复拉 N 次，
// 请求白花钱（每次自带 minIntervalMs 节流），数据仍然补不全。
// 断言口径：3 天窗口必须恰好 3 次请求，且 (beg,end) 三元组互不相同。
{
  const from = new Date(Date.UTC(2026, 10, 1, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 10, 3, 0, 0, 0))
  const stub = await startTunnelStub(() => ({
    body: { data: { name: '上证指数', klines: ['2026-11-01 09:31,3000,3001,2999,3000.5,1,2,3'] } },
  }))
  try {
    const source = {
      id: 'em-min-dup', label: '东财分钟线去重桩', kind: 'eastmoney' as const, category: 'market' as const,
      enabled: true, secid: '1.000001', klt: 1, minIntervalMs: 0,
    }
    const adapter = createEastmoneyAdapter(source)
    const raw = await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    assert.equal(stub.calls.length, 3, '3 天窗口应各请求一次，不能把同一天重复拉')
    const keys = stub.calls.map(q => `${q.get('beg')}~${q.get('end')}`)
    assert.equal(new Set(keys).size, keys.length, `切片不能重复：实际 ${keys.join(', ')}`)
    assert.equal(raw.complete, true, '3 天窗口未超 MAX_SLICES，应标记完整')
    ok('F2 东财分钟线切片：按自然日切片，不重复请求同一天')
  } finally {
    await stub.close()
  }
}

// F2-5 新闻停止条件：第 1 页最早 showTime 早于 from → 只请求 1 次。
{
  const from = new Date(Date.UTC(2026, 10, 25, 0, 0, 0))
  const to = new Date(Date.UTC(2026, 10, 30, 0, 0, 0))
  // 满页（PAGE_LIMIT=50）且最早一条早于 from：唯一停止理由是时间窗，而不是「不满一页」。
  const stub = await startTunnelStub(() => ({
    body: { data: { list: [
      { code: 'n-old', showTime: '2026-10-20 08:00', title: 'old' },
      ...Array.from({ length: 49 }, (_, i) => ({ code: `n-${i}`, showTime: '2026-11-29 08:00', title: 'new' })),
    ] } },
  }))
  try {
    const source = {
      id: 'news-stub', label: '新闻桩', kind: 'em-news' as const, category: 'news' as const,
      enabled: true, column: '344', minIntervalMs: 0,
    }
    const adapter = createEmNewsAdapter(source)
    await adapter.fetchRange(fetchCtx(from, to, stub.proxyUrl))
    assert.equal(stub.calls.length, 1, '最早一条早于 from 即停止，不翻下一页')
    ok('F2 新闻停止条件：最早 showTime 早于 from 只请求 1 次')
  } finally {
    await stub.close()
  }
}

// F2-6 引擎标记：complete=false 的适配器 → record.incomplete 填充，status 仍为 success。
{
  const dir = await mkdtemp(join(tmpdir(), 'collector-f2-marker-'))
  try {
    const markerSource: SourceConfig = {
      id: 'marker', label: '标记桩', kind: 'demo', category: 'market', enabled: true,
    }
    // 缺口默认开启：用例中途翻成 false，验证「下次采集完整 → 旧标记清除」。
    let gap = true
    const markerAdapter: SourceAdapter = {
      source: markerSource,
      async fetchRange(): Promise<RawFetch> {
        return {
          request: { method: 'GET', url: 'https://example.invalid/marker' },
          body: Buffer.from('[]', 'utf8'),
          fetchedAt: new Date().toISOString(),
          ...(gap ? { complete: false, incompleteReason: '分页触顶：窗口内可能还有数据' } : {}),
        }
      },
      parse(): CandidateFact[] { return [] },
    }
    const settings: CollectorSettings = {
      enabled: true,
      intervalMinutes: 0,
      defaultTimeoutMs: 1000,
      maxConcurrency: 1,
      retryLimit: 0,
      maxBackfillDays: 365,
      archiveRetentionDays: 90,
      maxBodyBytes: 1024 * 1024,
      sources: [markerSource],
    }
    const runtime: EngineRuntime = {
      settings: () => settings,
      dataDir: dir,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      resolveSecret: async () => undefined,
      createAdapter: () => markerAdapter,
    }
    const engine = await CollectorEngine.create(runtime)
    const exec = await engine.collect({ trigger: 'manual' })
    const record = exec.sources.find(item => item.sourceId === 'marker')
    assert.ok(record, '应有来源执行记录')
    assert.equal(record?.status, 'success', '数据不齐不判失败')
    assert.equal(record?.incomplete?.reason, '分页触顶：窗口内可能还有数据')

    // 界面不读执行记录，读 status()：缺口必须透到来源状态上，否则用户看不到。
    const afterGap = await engine.status()
    const gapStatus = afterGap.sources.find(item => item.sourceId === 'marker')
    assert.equal(gapStatus?.health, 'ok', '数据不齐不影响健康结论')
    assert.equal(gapStatus?.incomplete?.reason, '分页触顶：窗口内可能还有数据', '缺口应透到 status()')

    // 下次采集完整 → 旧缺口必须清掉，不能一直挂黄标。
    gap = false
    await engine.collect({ trigger: 'manual' })
    const afterFull = await engine.status()
    assert.equal(
      afterFull.sources.find(item => item.sourceId === 'marker')?.incomplete,
      undefined,
      '完整采集后应清除上一次的缺口标记',
    )
    ok('F2 引擎标记：complete=false 适配器落 incomplete，状态仍为 success')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- F4：站点限流并发竞态 --------------------------------------------------
// 旧实现「等待前读、等待后写」，并发请求读到同一旧值同时放行；串行链修复后
// 同一站点两次请求真实间隔 ≥ minIntervalMs。用本地桩快速响应，只测发出时刻。
{
  const stub = await startHttpStub(() => ({ body: [] }))
  try {
    resetRateLimit()
    const start = Date.now()
    await Promise.all([
      fetchText(`http://127.0.0.1:${stub.port}/same`, { timeoutMs: 2000, retryLimit: 0, minIntervalMs: 400 }),
      fetchText(`http://127.0.0.1:${stub.port}/same`, { timeoutMs: 2000, retryLimit: 0, minIntervalMs: 400 }),
      fetchText(`http://127.0.0.1:${stub.port}/same`, { timeoutMs: 2000, retryLimit: 0, minIntervalMs: 400 }),
    ])
    const elapsed = Date.now() - start
    assert.ok(elapsed >= 700, `同一站点 3 个串行请求总耗时应 ≥700ms，实际 ${elapsed}ms`)
    ok('F4 同站点串行：3 个请求按 minIntervalMs 排队，总耗时 ≥700ms')
  } finally {
    await stub.close()
  }
}

// 负向：限流按站点而非全局——两个不相关站点并发，互不排队，总耗时 <200ms。
{
  const stubA = await startHttpStub(() => ({ body: [] }))
  const stubB = await startHttpStub(() => ({ body: [] }))
  try {
    resetRateLimit()
    const start = Date.now()
    await Promise.all([
      fetchText(`http://127.0.0.1:${stubA.port}/a`, { timeoutMs: 2000, retryLimit: 0, minIntervalMs: 400 }),
      fetchText(`http://127.0.0.1:${stubB.port}/b`, { timeoutMs: 2000, retryLimit: 0, minIntervalMs: 400 }),
    ])
    const elapsed = Date.now() - start
    assert.ok(elapsed < 200, `不同站点并发不应被全局锁串行，总耗时应 <200ms，实际 ${elapsed}ms`)
    ok('F4 按站点限流：两个不相关站点并发互不排队')
  } finally {
    await stubA.close()
    await stubB.close()
  }
}

// ---- F5：移除 https 代理协议；F7：代理凭据脱敏 -----------------------------

async function expectBlocked(proxyUrl: string): Promise<FetchError> {
  try {
    await fetchText('https://example.invalid/data', { timeoutMs: 1000, retryLimit: 0, proxyUrl })
    assert.fail('代理路径应抛 BLOCKED')
  } catch (error) {
    assert.ok(error instanceof FetchError, `应抛 FetchError，实际 ${String(error)}`)
    assert.equal((error as FetchError).code, 'BLOCKED')
    return error as FetchError
  }
}

{
  // F5-1：https 代理在校验阶段被拒，消息列出可用协议。
  const e5 = await expectBlocked('https://127.0.0.1:7890')
  assert.match(e5.message, /不支持/)
  assert.match(e5.message, /http \/ socks5 \/ socks5h/)
  ok('F5 https 代理被拒绝，错误文案列出 http/socks5/socks5h')

  // F7-1：解析失败的输入不回显原文，账号密码不得进错误消息。
  const e71 = await expectBlocked('http://alice:s3cret@[bad')
  assert.ok(!e71.message.includes('s3cret'), '错误消息不得包含代理密码')
  assert.ok(!e71.message.includes('alice'), '错误消息不得包含代理用户名')
  ok('F7 解析失败路径：错误消息不含代理凭据')

  // F7-2：指向死端口的带凭据代理，连接被拒路径同样不得回显密码。
  const e72 = await expectBlocked('http://alice:s3cret@127.0.0.1:1')
  assert.ok(!e72.message.includes('s3cret'), '连接被拒路径错误消息不得包含代理密码')
  ok('F7 连接被拒路径：错误消息不含代理凭据')
}

// ---- F8：凭据环境变量回退收紧 ------------------------------------------------
// 旧实现凭据服务未命中时直接 process.env[ref]，等于把进程任意环境变量暴露成凭据源。
// 收紧后：回退默认关闭；开启也只读 DSH_COLLECTOR_<ref> 前缀变量。
{
  const envRef = 'TEST_KEY_F8'
  process.env[envRef] = 'bare-secret'
  process.env[`DSH_COLLECTOR_${envRef}`] = 'prefixed-secret'

  const makeCtx = () => {
    const services = new Map<string, unknown>()
    const disposers: (() => void)[] = []
    services.set('logger', { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
    const ctx = {
      effect(factory: () => (() => void) | void) {
        const dispose = factory()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      inject(_deps: string[], cb: (c: unknown) => void) { cb(ctx) },
      get(name: string) { return services.get(name) },
      provide(name: string, value: unknown) { services.set(name, value); return () => services.delete(name) },
      tools: { register() { return () => {} } },
    }
    return { ctx, services, disposers }
  }

  const baseConfig = (allowEnvFallback: boolean): CollectorConfig => ({
    enabled: false,
    intervalMinutes: 0,
    defaultTimeoutMs: 5000,
    maxConcurrency: 1,
    retryLimit: 0,
    maxBackfillDays: 30,
    archiveRetentionDays: 90,
    maxBodyBytes: 20 * 1024 * 1024,
    archiveRetentionByCategory: {},
    allowEnvFallback,
    sources: [{ id: 'cred-src', label: '凭据桩', kind: 'demo', category: 'market', enabled: false, credentialRef: envRef }],
  }) as unknown as CollectorConfig

  async function collectorOf(allow: boolean, extraServices?: Record<string, unknown>) {
    const { ctx, services, disposers } = makeCtx()
    if (extraServices) {
      for (const [name, value] of Object.entries(extraServices)) services.set(name, value)
    }
    apply(ctx as never, baseConfig(allow))
    let collector: { status(): Promise<{ sources: { sourceId: string; credential?: { configured: boolean } }[] }> } | undefined
    const deadline = Date.now() + 4000
    while (!collector && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
      collector = services.get('collector') as typeof collector
    }
    assert.ok(collector, 'collector 服务应就绪')
    return { collector, disposers }
  }

  try {
    // 关闭回退：凭据服务不存在，裸变量与前缀变量都不读 → configured=false。
    const off = await collectorOf(false)
    const statusOff = await off.collector.status()
    const credOff = statusOff.sources.find(item => item.sourceId === 'cred-src')?.credential
    assert.equal(credOff?.configured, false, 'allowEnvFallback 关闭时不得回退环境变量')
    off.disposers.forEach(dispose => { try { dispose() } catch { /* 忽略 */ } })

    // 开启回退：只读带前缀的变量 → configured=true（裸 TEST_KEY_F8 仍不读）。
    const on = await collectorOf(true)
    const statusOn = await on.collector.status()
    const credOn = statusOn.sources.find(item => item.sourceId === 'cred-src')?.credential
    assert.equal(credOn?.configured, true, 'allowEnvFallback 开启时读取 DSH_COLLECTOR_<ref>')
    on.disposers.forEach(dispose => { try { dispose() } catch { /* 忽略 */ } })

    // 凭据服务存在但 resolve 未命中：与 resolveSecret 口径一致，未命中要继续走 env 回退，
    // 不能在 describe 阶段提前判成 configured=false。
    const missCreds = { resolve: async () => undefined as { value?: string } | undefined }
    const onMiss = await collectorOf(true, { credentials: missCreds })
    const statusOnMiss = await onMiss.collector.status()
    const credOnMiss = statusOnMiss.sources.find(item => item.sourceId === 'cred-src')?.credential
    assert.equal(credOnMiss?.configured, true, '服务未命中且开启回退时应读到前缀环境变量')
    onMiss.disposers.forEach(dispose => { try { dispose() } catch { /* 忽略 */ } })

    const offMiss = await collectorOf(false, { credentials: missCreds })
    const statusOffMiss = await offMiss.collector.status()
    const credOffMiss = statusOffMiss.sources.find(item => item.sourceId === 'cred-src')?.credential
    assert.equal(credOffMiss?.configured, false, '服务未命中且关闭回退时 configured 仍为 false')
    offMiss.disposers.forEach(dispose => { try { dispose() } catch { /* 忽略 */ } })

    ok('F8：环境变量回退默认关闭，开启后仅认 DSH_COLLECTOR_ 前缀')
  } finally {
    delete process.env[envRef]
    delete process.env[`DSH_COLLECTOR_${envRef}`]
  }
}

console.log(`\n${passed} review-fixes checks passed.`)
