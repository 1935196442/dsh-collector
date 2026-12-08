/**
 * SOCKS5 代理回归（T2）。
 *
 * 不引任何 socks 库：测试里手写一个最小 RFC 1928 服务端（无认证 / 用户名密码 /
 * 固定 REP 拒绝），目标是本地 http / https server。覆盖任务书 A–F 与一条附加用例：
 *
 *   A   无认证 SOCKS5 真转发，CONNECT 计数 === 1
 *   A2  HTTP 目标在隧道上走 origin-form 请求行（'/' 开头，不是绝对 URL）
 *   B   HTTPS over SOCKS5：隧道 + TLS 均成立，拿到 200 与正确 body
 *   C   用户名密码认证：正确凭据通过；错密码 → BLOCKED 且文案含「认证」
 *   D   REP=0x05 → BLOCKED 且文案含「拒绝」
 *   E   协议容错：ftp:// 被拦并列出支持协议；漏 scheme 按 http 处理、代理收到绝对形式请求行
 *   F   不回归：由收尾步骤单独跑 regression-trust.mjs（6 checks）
 *   附加：代理端口无人监听 → BLOCKED，进程不挂起
 */

import assert from 'node:assert/strict'
import * as net from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { fetchText, FetchError } from '../src/core/fetch.ts'

const here = dirname(fileURLToPath(import.meta.url))
const PFX_PATH = join(here, '..', 'fixtures', 'localhost-test.pfx')

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

/**
 * 流式读取器：应答可能分多段到达，且首包可能一次带多个字段。
 * 内部保留缓冲区，一次读不完的字节留给下一次 readExactly，不能丢。
 */
function createReader(socket: net.Socket): { readExactly(n: number): Promise<Buffer> } {
  let buffer = Buffer.alloc(0)
  let pending: { n: number; resolve: (b: Buffer) => void; reject: (e: unknown) => void } | null = null
  const settle = (error: unknown): void => {
    if (!pending) return
    const p = pending
    pending = null
    p.reject(error)
  }
  const onData = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk])
    if (pending && buffer.length >= pending.n) {
      const { n, resolve } = pending
      const out = Buffer.from(buffer.subarray(0, n))
      buffer = buffer.subarray(n)
      pending = null
      resolve(out)
    }
  }
  socket.on('data', onData)
  socket.on('end', () => settle(new Error('socket ended early')))
  socket.on('error', settle)
  return {
    readExactly(n: number): Promise<Buffer> {
      return new Promise((resolve, reject) => {
        pending = { n, resolve, reject }
        if (buffer.length >= n) onData(Buffer.alloc(0))
      })
    },
  }
}

interface Socks5Options {
  requireAuth?: boolean
  username?: string
  password?: string
  /** 给定则 CONNECT 后直接回该 REP，不再转发。 */
  replyRep?: number
  connectCount: { n: number }
}

function createSocks5Server(options: Socks5Options): net.Server {
  return net.createServer((socket) => {
    void handleConnection(socket, options).catch(() => socket.destroy())
  })
}

async function handleConnection(socket: net.Socket, options: Socks5Options): Promise<void> {
  const reader = createReader(socket)
  // ① 问候：VER, NMETHODS, METHODS
  const greetingHead = await reader.readExactly(2)
  await reader.readExactly(greetingHead[1])

  if (options.requireAuth) {
    socket.write(Buffer.from([0x05, 0x02]))
    // RFC 1929：VER, ULEN, UNAME, PLEN, PASSWD
    await reader.readExactly(1)
    const ulen = (await reader.readExactly(1))[0]
    const user = (await reader.readExactly(ulen)).toString('utf8')
    const plen = (await reader.readExactly(1))[0]
    const pass = (await reader.readExactly(plen)).toString('utf8')
    const okAuth = user === options.username && pass === options.password
    socket.write(Buffer.from([0x01, okAuth ? 0x00 : 0x01]))
    if (!okAuth) { socket.destroy(); return }
  } else {
    socket.write(Buffer.from([0x05, 0x00]))
  }

  // ② CONNECT 请求：VER, CMD, RSV, ATYP, DST.ADDR, DST.PORT
  const head = await reader.readExactly(4)
  const atyp = head[3]
  let host = ''
  if (atyp === 0x01) {
    host = (await reader.readExactly(4)).join('.')
  } else if (atyp === 0x03) {
    const len = (await reader.readExactly(1))[0]
    host = (await reader.readExactly(len)).toString('utf8')
  } else if (atyp === 0x04) {
    host = (await reader.readExactly(16)).toString('hex')
  }
  const port = (await reader.readExactly(2)).readUInt16BE(0)
  options.connectCount.n += 1

  if (options.replyRep !== undefined) {
    // VER, REP, RSV, ATYP=0x01, BND.ADDR(4), BND.PORT(2)
    socket.write(Buffer.from([0x05, options.replyRep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
    socket.destroy()
    return
  }

  const upstream = net.connect({ host, port })
  await new Promise<void>((resolve, reject) => {
    upstream.once('connect', () => resolve())
    upstream.once('error', reject)
  })
  socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
  upstream.pipe(socket)
  socket.pipe(upstream)
  socket.on('close', () => upstream.destroy())
  upstream.on('close', () => socket.destroy())
}

async function listen(server: net.Server | ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function closeServer(server: net.Server | ReturnType<typeof createHttpServer>): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()))
}

// ---- A / A2：无认证 SOCKS5 真转发，HTTP 目标走 origin-form ------------------
{
  let targetUrl = ''
  const target = createHttpServer((req, res) => {
    targetUrl = req.url ?? ''
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"via":"socks5"}')
  })
  const connectCount = { n: 0 }
  const socks = createSocks5Server({ connectCount })
  try {
    const targetPort = await listen(target)
    const socksPort = await listen(socks)
    const response = await fetchText(`http://127.0.0.1:${targetPort}/api/x?a=1`, {
      timeoutMs: 3000,
      retryLimit: 0,
      proxyUrl: `socks5://127.0.0.1:${socksPort}`,
    })
    assert.equal(response.status, 200)
    assert.ok(response.body.toString('utf8').includes('via'), '响应体应原样返回')
    assert.equal(connectCount.n, 1, '请求必须真的经过 SOCKS5 代理，而不是被静默忽略')
    assert.ok(targetUrl.startsWith('/'), `隧道上的 HTTP 请求行应为 origin-form（path），实际：${targetUrl}`)
    assert.ok(!targetUrl.startsWith('http://'), 'SOCKS5 隧道上不能发绝对形式请求行')
    ok('A/A2：SOCKS5 真转发 + origin-form 请求行，CONNECT 计数 1')
  } finally {
    await closeServer(socks)
    await closeServer(target)
  }
}

// ---- B：HTTPS over SOCKS5（自签证书，进程内临时跳过校验） -------------------
{
  const target = createHttpsServer({
    pfx: readFileSync(PFX_PATH),
    passphrase: 'dsh-test',
  }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"tls":"ok"}')
  })
  const connectCount = { n: 0 }
  const socks = createSocks5Server({ connectCount })
  // 仅本用例内临时关闭 TLS 校验，用于自签证书的本地代理桩；
  // 写在 try/finally 里确保恢复，不进入插件运行时。
  const oldReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  try {
    const targetPort = await listen(target)
    const socksPort = await listen(socks)
    const response = await fetchText(`https://127.0.0.1:${targetPort}/secure`, {
      timeoutMs: 3000,
      retryLimit: 0,
      proxyUrl: `socks5://127.0.0.1:${socksPort}`,
    })
    assert.equal(response.status, 200)
    assert.ok(response.body.toString('utf8').includes('tls'), 'TLS 通道应拿到正确响应体')
    assert.equal(connectCount.n, 1, 'HTTPS 目标也必须经 SOCKS5 隧道')
    ok('B：HTTPS over SOCKS5，隧道 + TLS 均成立')
  } finally {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = oldReject
    await closeServer(socks)
    await closeServer(target)
  }
}

// ---- C：用户名密码认证（正确通过 / 错密码 BLOCKED） -------------------------
{
  const target = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"auth":"ok"}')
  })
  const socks = createSocks5Server({ requireAuth: true, username: 'u', password: 'p', connectCount: { n: 0 } })
  try {
    const targetPort = await listen(target)
    const socksPort = await listen(socks)
    const good = await fetchText(`http://127.0.0.1:${targetPort}/x`, {
      timeoutMs: 3000,
      retryLimit: 0,
      proxyUrl: `socks5://u:p@127.0.0.1:${socksPort}`,
    })
    assert.equal(good.status, 200, '正确凭据应通过认证')

    let caught: unknown
    try {
      await fetchText(`http://127.0.0.1:${targetPort}/x`, {
        timeoutMs: 3000,
        retryLimit: 0,
        proxyUrl: `socks5://u:wrong@127.0.0.1:${socksPort}`,
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof FetchError, '应是 FetchError')
    assert.equal((caught as FetchError).code, 'BLOCKED')
    assert.match((caught as FetchError).message, /认证/, '错密码提示要提到认证')
    ok('C：用户名密码认证通过；错密码 → BLOCKED 且文案含「认证」')
  } finally {
    await closeServer(socks)
    await closeServer(target)
  }
}

// ---- D：REP=0x05（连接被拒）→ BLOCKED 且文案含「拒绝」 ---------------------
{
  const target = createHttpServer((_req, res) => {
    res.writeHead(200)
    res.end('{}')
  })
  const socks = createSocks5Server({ replyRep: 0x05, connectCount: { n: 0 } })
  try {
    const targetPort = await listen(target)
    const socksPort = await listen(socks)
    let caught: unknown
    try {
      await fetchText(`http://127.0.0.1:${targetPort}/x`, {
        timeoutMs: 3000,
        retryLimit: 0,
        proxyUrl: `socks5://127.0.0.1:${socksPort}`,
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof FetchError, '应是 FetchError')
    assert.equal((caught as FetchError).code, 'BLOCKED')
    assert.match((caught as FetchError).message, /拒绝/, 'REP=0x05 应提示目标拒绝连接')
    ok('D：REP=0x05 → BLOCKED 且文案含「拒绝」')
  } finally {
    await closeServer(socks)
    await closeServer(target)
  }
}

// ---- E1：非法协议 ftp → BLOCKED，且列出支持协议 -----------------------------
{
  let caught: unknown
  try {
    await fetchText('http://127.0.0.1:1/x', {
      timeoutMs: 2000,
      retryLimit: 0,
      proxyUrl: 'ftp://127.0.0.1:21',
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof FetchError, '应是 FetchError')
  assert.equal((caught as FetchError).code, 'BLOCKED')
  const msg = (caught as FetchError).message
  assert.match(msg, /http/, '文案应列出支持的 http')
  assert.match(msg, /socks5/, '文案应列出支持的 socks5')
  ok('E1：非法协议 ftp → BLOCKED，且列出支持协议')
}

// ---- E2：漏 scheme → 按 http 代理处理，代理收到绝对形式请求行 ---------------
{
  let proxyUrlSeen = ''
  const fakeProxy = createHttpServer((req, res) => {
    proxyUrlSeen = req.url ?? ''
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"proxy":"abs"}')
  })
  try {
    const proxyPort = await listen(fakeProxy)
    const response = await fetchText('http://127.0.0.1:1/x', {
      timeoutMs: 3000,
      retryLimit: 0,
      proxyUrl: `127.0.0.1:${proxyPort}`,
    })
    assert.equal(response.status, 200)
    assert.ok(
      proxyUrlSeen.startsWith('http://'),
      `漏 scheme 应按 http 代理处理并收到绝对形式请求行，实际：${proxyUrlSeen}`,
    )
    ok('E2：漏 scheme 不报解析错，按 http 代理走绝对形式请求行')
  } finally {
    await closeServer(fakeProxy)
  }
}

// ---- 附加：代理端口无人监听 → BLOCKED，进程不挂起 ---------------------------
{
  const holder = createHttpServer()
  await listen(holder)
  const closedPort = (holder.address() as AddressInfo).port
  await closeServer(holder)

  let caught: unknown
  try {
    await fetchText('http://127.0.0.1:1/x', {
      timeoutMs: 2000,
      retryLimit: 0,
      proxyUrl: `socks5://127.0.0.1:${closedPort}`,
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof FetchError, '应是 FetchError')
  assert.equal((caught as FetchError).code, 'BLOCKED', '代理无人监听必须归为 BLOCKED')
  ok('附加：代理端口无人监听 → BLOCKED，进程可正常退出')
}

console.log(`\n${passed} socks5 checks passed.`)
