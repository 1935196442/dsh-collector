/**
 * HTTP 请求：超时、有限重试、按站点限流分离、可选代理，错误信息脱敏。
 *
 * 代理这一层不是「顺手加的开关」，而是必须的逃生口：
 * 本机实测 `api.binance.com` / `www.okx.com` 直连 6 秒超时（返回码 000），
 * 而 `push2his.eastmoney.com` 0.42 秒返回 200。也就是说「境外来源采不到」
 * 不是适配器写错了，是网络到不了。没有代理配置，这两个来源就永远只能报错。
 *
 * 实现上用 Node 自带的 `http`/`https` 而不是 `undici` 的 ProxyAgent：
 * 插件是打进宿主进程跑的，多一个运行时依赖就多一份版本冲突风险；
 * 而 HTTP CONNECT 隧道的逻辑本身不到 40 行，自己写反而更好排查。
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import * as tlsModule from 'node:tls'
import * as netModule from 'node:net'
import { errorMessage, redactUrl, sleep } from './util.ts'

export class FetchError extends Error {
  constructor(
    readonly code:
      | 'TIMEOUT'
      | 'NETWORK'
      | 'HTTP_STATUS'
      | 'RATE_LIMITED'
      | 'CANCELLED'
      | 'BODY_TOO_LARGE'
      /** 网络层被阻断：DNS 失败、连接被拒、代理不可用。与「来源返回错误」是两回事。 */
      | 'BLOCKED',
    message: string,
  ) {
    super(message)
    this.name = 'FetchError'
  }
}

/** 这些错误码说明请求根本没到对方机器，重试没有意义，应当引导用户去改网络配置。 */
export const BLOCKING_CODES = new Set(['BLOCKED'])

/**
 * 代理协议白名单。
 *
 * 刻意不含 https: —— 现在的实现是“用明文 http 连代理端点”，对 https 代理会连错端口且不做 TLS，
 * 虽然能通过校验但请求必然失败。与其让用户对着“能配但不能用”的设置猜原因，
 * 不如在校验阶段就明确拒绝，并把可用的替代方案写进错误消息。
 * SOCKS5 不引第三方库，按 RFC 1928 手写握手。
 */
const PROXY_PROTOCOLS = new Set(['http:', 'socks5:', 'socks5h:'])

/**
 * 代理地址的展示标签：只含协议、主机、端口，不含用户名密码。
 *
 * 用途：所有日志、错误消息、UI 提示中的“这是哪个代理”都必须用它，
 * 禁止直接拼 raw 字符串 —— 用户完全可能在代理 URL 里写账号密码。
 */
function proxyLabel(proxy: URL): string {
  return `${proxy.protocol}//${proxy.hostname}${proxy.port ? `:${proxy.port}` : ''}`
}

/**
 * 解析并校验代理地址。
 *
 * - 空值直接拦成 BLOCKED，避免把空串当成直连又在别处报一个看不懂的错。
 * - 漏 scheme（如 `127.0.0.1:7890`）补 `http://`：多数用户的混合端口实际走 HTTP CONNECT，
 *   补一个比让他对着 "Invalid URL" 发呆要好。
 * - 不在白名单内的协议（ftp / socks4 / ...）抛 BLOCKED，并列出支持的协议，方便自查。
 */
function parseProxyUrl(raw: string): URL {
  const text = raw.trim()
  if (text === '') throw new FetchError('BLOCKED', '代理地址为空')
  let parsed: URL
  try {
    parsed = new URL(/^[a-z0-9+.-]+:\/\//i.test(text) ? text : `http://${text}`)
  } catch {
    // 不回显原文：解析失败的输入里可能带着用户名密码。
    throw new FetchError('BLOCKED', '代理地址格式不正确（示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:7891）')
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    // protocol 本身不含凭据，可以安全回显。
    throw new FetchError('BLOCKED', `不支持的代理协议 ${parsed.protocol}（支持 http / socks5 / socks5h；https 代理请改用客户端的 HTTP CONNECT 端口）`)
  }
  return parsed
}

function isSocksProxy(proxy: URL): boolean {
  return proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:'
}

/**
 * 读取响应体，超过上限立刻中断。
 *
 * 早先是 `Buffer.from(await response.arrayBuffer())`：整个响应无条件读进内存，
 * 一个被配置成指向大文件（或恶意返回 10GB）的 endpoint 就能把 DSH 主进程打满。
 * 这里两道防线：① Content-Length 声明超限直接拒绝，连读都不读；② 边读边累计，
 * 真超了就 cancel 掉流并抛错，不会先把内存吃掉再判断。
 */
async function readBodyWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new FetchError(
      'BODY_TOO_LARGE',
      `响应体过大：声明 ${formatBytes(declared)}，上限 ${formatBytes(maxBytes)}`,
    )
  }
  if (!response.body) return Buffer.alloc(0)

  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new FetchError(
          'BODY_TOO_LARGE',
          `响应体过大：已读超过上限 ${formatBytes(maxBytes)}，已中断`,
        )
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** 默认响应体上限：20 MiB。行情/新闻/宏观的单个响应远小于此，超了几乎一定是配置错了或被投毒。 */
export const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024

export interface FetchOptions {
  timeoutMs: number
  retryLimit: number
  headers?: Record<string, string>
  signal?: AbortSignal
  /** 同一站点两次请求之间的最小间隔，避免对来源造成突发压力。 */
  minIntervalMs?: number
  /** 响应体字节上限，超过即中断并报错；默认 20 MiB。 */
  maxBodyBytes?: number
  /** 代理地址，如 http://127.0.0.1:7890（HTTP）或 socks5://127.0.0.1:7891（SOCKS5）。缺省走系统直连。 */
  proxyUrl?: string
}

export interface FetchResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  url: string
}

/**
 * 限流按「站点」记账，而不是全局一条时间线：
 * 采 Binance 不该被迫等东财的上一次请求，两个来源是各自的封禁风险。
 * 多进程不共享这份状态——单机单进程足够，跨进程限流靠来源侧配置间隔。
 */
const lastBySite = new Map<string, number>()

/**
 * 站点串行链：每个站点一条 Promise 队列。
 *
 * 为什么不能在「等待前读、等待后写」上打补丁：读与写之间有 await，
 * 中间的间隔是所有并发请求共同的盲区，读到的永远是「别人还没写进去的旧值」。
 * 只有让“预约”这个动作本身串行，才能保证任意两次发请求的真实间隔 ≥ minIntervalMs。
 */
const siteQueue = new Map<string, Promise<unknown>>()

function siteOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return url
  }
}

/**
 * 带取消语义的等待。util.ts 不能反向 import fetch.ts（避免循环依赖），
 * 所以取消语义只在 fetch.ts 内部闭环；无 signal 时直接走原 sleep。
 */
async function sleepOrCancel(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new FetchError('CANCELLED', '任务已取消')) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 申请该站点的下一个可用时刻：串行执行，返回“可以发了”的时刻。 */
function reserveSiteSlot(site: string, intervalMs: number, signal?: AbortSignal): Promise<void> {
  const prev = siteQueue.get(site) ?? Promise.resolve()
  const mine = prev.catch(() => {}).then(async () => {
    const wait = (lastBySite.get(site) ?? 0) + intervalMs - Date.now()
    if (wait > 0) await sleepOrCancel(wait, signal)
    lastBySite.set(site, Date.now())
  })
  // 链上只留“完成”信号，不传值；用 catch 吞掉，避免一个失败拖死整条链。
  siteQueue.set(site, mine.catch(() => {}))
  return mine
}

/** 仅供测试与自检使用：清空限流账本，避免用例之间互相拖慢。 */
export function resetRateLimit(): void {
  lastBySite.clear()
  siteQueue.clear()
}

/**
 * 把底层错误翻译成有行动意义的错误码。
 *
 * 关键在 `BLOCKED`：DNS 解析失败、连接被拒、代理不可用，这三件事意味着「请求没出门」。
 * 早先它们统统被记成 `NETWORK`，和「对方 500」混在一档，于是
 * 界面上「Binance 采不到」和「东财限流」显示成同一种红色，用户根本不知道该改什么。
 */
function classifyNetworkError(error: unknown, hasProxy: boolean, proxyLabelText?: string): FetchError {
  if (error instanceof FetchError) return error
  const code = (error as { code?: string } | undefined)?.code ?? ''
  const detail = errorMessage(error)
  const hints: Record<string, string> = {
    ENOTFOUND: '域名解析失败，当前网络可能无法访问该站点',
    EAI_AGAIN: '域名解析超时，当前网络可能无法访问该站点',
    ECONNREFUSED: hasProxy
      ? `代理拒绝了连接${proxyLabelText ? `（${proxyLabelText}）` : ''}，请检查代理是否在运行`
      : '连接被拒绝，对端未监听该端口',
    ECONNRESET: '连接被对端重置，可能被中间网络设备拦截',
    ETIMEDOUT: '连接无法建立（超时）',
    EHOSTUNREACH: '主机不可达',
    ENETUNREACH: '网络不可达',
    EPROTO: 'TLS 握手失败，可能被中间设备干扰',
    CERT_HAS_EXPIRED: '证书已过期',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书链无法验证，可能被中间设备替换',
  }
  const hint = hints[code]
  if (hint) return new FetchError('BLOCKED', `${hint}（${code}）`)
  if (/fetch failed|socket hang up/i.test(detail)) {
    return new FetchError('BLOCKED', `连接无法建立：${detail}`)
  }
  return new FetchError('NETWORK', `网络请求失败：${detail}`)
}

async function fetchViaProxy(
  url: string,
  options: FetchOptions,
  proxyUrl: string,
  signal: AbortSignal,
): Promise<FetchResponse> {
  const target = new URL(url)
  const proxy = parseProxyUrl(proxyUrl)
  const proxyLabelText = proxyLabel(proxy)
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const auth = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : undefined
  const defaultPort = target.protocol === 'https:' ? 443 : 80

  let response: import('node:http').IncomingMessage
  if (target.protocol === 'https:') {
    // HTTPS 目标：先在代理上开隧道（HTTP CONNECT 或 SOCKS5 CONNECT），再在隧道里做 TLS。
    const socket = await openTunnelFor(proxy, target, defaultPort, signal, options.timeoutMs, auth)
    response = await new Promise((resolve, reject) => {
      const req = httpsRequest({
        host: target.hostname,
        port: Number(target.port || 443),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: options.headers,
        signal,
        createConnection: () => tlsConnect(socket, target.hostname),
      } as import('node:https').RequestOptions, resolve)
      req.on('error', error => reject(classifyNetworkError(error, true, proxyLabelText)))
      req.end()
    })
  } else if (isSocksProxy(proxy)) {
    // HTTP 目标走 SOCKS5：隧道是透明 TCP，代理不懂 HTTP，请求行必须用 origin-form（path），
    // 不能发绝对形式 URL，否则对端会回 400。
    const socket = await openTunnelFor(proxy, target, defaultPort, signal, options.timeoutMs, auth)
    response = await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: target.hostname,
        port: Number(target.port || 80),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: { ...options.headers, host: target.host },
        signal,
        createConnection: () => socket,
      }, resolve)
      req.on('error', error => reject(classifyNetworkError(error, true, proxyLabelText)))
      req.end()
    })
  } else {
    // HTTP 目标走 HTTP 代理：请求行用绝对形式，连接直连代理，由代理转发。
    response = await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: proxy.hostname,
        port: Number(proxy.port || 80),
        path: url,
        method: 'GET',
        headers: { ...options.headers, host: target.host, ...(auth ? { 'proxy-authorization': auth } : {}) },
        signal,
      }, resolve)
      req.on('error', error => reject(classifyNetworkError(error, true, proxyLabelText)))
      req.end()
    })
  }

  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(response.headers)) {
    if (typeof value === 'string') headers[key] = value
    else if (Array.isArray(value)) headers[key] = value.join(', ')
  }
  const declared = Number(headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.destroy()
    throw new FetchError('BODY_TOO_LARGE', `响应体过大：声明 ${formatBytes(declared)}，上限 ${formatBytes(maxBytes)}`)
  }
  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    response.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        response.destroy()
        reject(new FetchError('BODY_TOO_LARGE', `响应体过大：已读超过上限 ${formatBytes(maxBytes)}，已中断`))
        return
      }
      chunks.push(chunk)
    })
    response.on('end', () => resolve(Buffer.concat(chunks, total)))
    response.on('error', error => reject(classifyNetworkError(error, true, proxyLabelText)))
  })
  return { status: response.statusCode ?? 0, headers, body, url }
}

type RawSocket = import('node:net').Socket

/** 按代理协议分派隧道：SOCKS5 走 RFC 1928 握手，http/https 代理走 HTTP CONNECT。两种产物都是裸 Socket，后续复用同一套 TLS/HTTP 代码。 */
async function openTunnelFor(
  proxy: URL,
  target: URL,
  defaultPort: number,
  signal: AbortSignal,
  timeoutMs: number,
  auth: string | undefined,
): Promise<RawSocket> {
  if (isSocksProxy(proxy)) {
    return await openSocks5Tunnel(proxy, target, defaultPort, signal, timeoutMs)
  }
  return await openHttpTunnel(proxy, target, auth, signal, timeoutMs)
}

/** HTTP CONNECT 隧道（现 `openTunnel` 改名）。补 signal：取消时销毁底层 socket，不留半开连接。 */
function openHttpTunnel(
  proxy: URL,
  target: URL,
  auth: string | undefined,
  signal: AbortSignal,
  _timeoutMs: number,
): Promise<RawSocket> {
  const authority = `${target.hostname}:${target.port || 443}`
  const proxyLabelText = proxyLabel(proxy)
  return new Promise((resolve, reject) => {
    let settled = false
    const req = httpRequest({
      host: proxy.hostname,
      port: Number(proxy.port || 80),
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...(auth ? { 'proxy-authorization': auth } : {}) },
      signal,
    })
    const onAbort = () => {
      if (settled) return
      settled = true
      req.destroy()
      reject(new FetchError('CANCELLED', '任务已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.once('connect', (res, socket) => {
      signal.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new FetchError('BLOCKED', `代理拒绝建立隧道：HTTP ${res.statusCode ?? 0}`))
        return
      }
      resolve(socket)
    })
    req.once('error', error => {
      signal.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      reject(classifyNetworkError(error, true, proxyLabelText))
    })
    req.end()
  })
}

function tlsConnect(socket: RawSocket, servername: string): import('node:tls').TLSSocket {
  return tlsModule.connect({ socket, servername })
}

// ---- SOCKS5（RFC 1928 / RFC 1929，手写，无第三方依赖） ---------------------

/** SOCKS5 REP 码 → 人话（RFC 1928 第 6 节）。文案要能引导用户自己修好。 */
const SOCKS5_REP_MESSAGES: Record<number, string> = {
  0x01: '代理内部错误，请检查代理客户端状态',
  0x02: '代理规则拒绝了这个目标，请检查分流规则',
  0x03: '代理无法到达该网络',
  0x04: '代理无法解析或到达目标主机',
  0x05: '目标拒绝连接',
  0x06: '连接超时',
  0x07: '代理不支持 CONNECT（可能不是 SOCKS5 服务）',
  0x08: '代理不支持该地址类型',
}

/** 连接代理；单步超时，error/abort 统一转成 BLOCKED/CANCELLED。 */
function connectToProxy(host: string, port: number, signal: AbortSignal, timeoutMs: number, proxyLabelText?: string): Promise<RawSocket> {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = netModule.connect({ host, port })
    const cleanup = () => {
      socket.setTimeout(0)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      socket.removeListener('timeout', onTimeout)
      signal.removeEventListener('abort', onAbort)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error instanceof FetchError ? error : classifyNetworkError(error, true, proxyLabelText))
    }
    const onConnect = () => { if (!settled) { cleanup(); settled = true; resolve(socket) } }
    const onError = (error: Error) => fail(error)
    const onTimeout = () => fail(new FetchError('BLOCKED', '连接代理超时（ETIMEDOUT）'))
    const onAbort = () => fail(new FetchError('CANCELLED', '任务已取消'))
    socket.setTimeout(timeoutMs)
    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.on('timeout', onTimeout)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 流式读取：应答可能分多个 TCP 段到达，不能 `await once('data')` 一次了事。
 * 内部维护缓冲区，累积够 n 字节才 resolve；多余字节留给下一次读取。
 */
function createStreamReader(socket: RawSocket, timeoutMs: number, proxyLabelText?: string) {
  let buffer = Buffer.alloc(0)
  let pending: { n: number; resolve: (b: Buffer) => void; reject: (e: unknown) => void } | null = null

  const settle = (error: unknown) => {
    if (!pending) return
    const p = pending
    pending = null
    socket.setTimeout(0)
    p.reject(error instanceof FetchError ? error : classifyNetworkError(error, true, proxyLabelText))
  }
  const onData = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    if (pending && buffer.length >= pending.n) {
      const { n, resolve } = pending
      const out = Buffer.from(buffer.subarray(0, n))
      buffer = buffer.subarray(n)
      pending = null
      socket.setTimeout(0)
      resolve(out)
    }
  }
  const onEnd = () => settle(new FetchError('BLOCKED', '代理连接在握手阶段提前关闭'))
  const onError = (error: Error) => settle(error)
  const onTimeout = () => settle(new FetchError('BLOCKED', 'SOCKS5 握手超时（ETIMEDOUT）'))
  socket.on('data', onData)
  socket.on('end', onEnd)
  socket.on('error', onError)
  socket.on('timeout', onTimeout)

  return {
    readExactly(n: number): Promise<Buffer> {
      return new Promise((resolve, reject) => {
        pending = { n, resolve, reject }
        socket.setTimeout(timeoutMs)
        if (buffer.length >= n) onData(Buffer.alloc(0))
      })
    },
    destroy() {
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('error', onError)
      socket.removeListener('timeout', onTimeout)
      socket.setTimeout(0)
    },
  }
}

function ipv6ToBuffer(addr: string): Buffer {
  const parts = addr.split('::')
  let groups: string[]
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(':') : []
    const right = parts[1] ? parts[1].split(':') : []
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  } else {
    groups = addr.split(':')
  }
  const out = Buffer.alloc(16)
  groups.forEach((group, i) => out.writeUInt16BE(parseInt(group || '0', 16), i * 2))
  return out
}

/**
 * 编码目标地址。socks5h:// 一律走域名（代理解析 DNS）；socks5:// 时 hostname 本身是 IP
 * 就用 IPv4/IPv6 类型，否则仍用域名——本机解析不到也不该把 DNS 失败怪到代理头上。
 */
function encodeTargetAddress(host: string, forceDomain: boolean): { atyp: number; addr: Buffer } {
  if (!forceDomain && netModule.isIPv4(host)) {
    return { atyp: 0x01, addr: Buffer.from(host.split('.').map(Number)) }
  }
  if (!forceDomain && netModule.isIPv6(host)) {
    return { atyp: 0x04, addr: ipv6ToBuffer(host) }
  }
  const domain = Buffer.from(host, 'utf8')
  return { atyp: 0x03, addr: Buffer.concat([Buffer.from([domain.length]), domain]) }
}

async function openSocks5Tunnel(
  proxy: URL,
  target: URL,
  defaultPort: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<RawSocket> {
  const port = Number(proxy.port || 1080)
  const proxyLabelText = proxyLabel(proxy)
  const socket = await connectToProxy(proxy.hostname, port, signal, timeoutMs, proxyLabelText)
  const reader = createStreamReader(socket, timeoutMs, proxyLabelText)

  const onAbort = () => socket.destroy()
  signal.addEventListener('abort', onAbort, { once: true })
  const fail = (error: unknown): never => {
    reader.destroy()
    signal.removeEventListener('abort', onAbort)
    socket.destroy()
    throw error instanceof FetchError ? error : classifyNetworkError(error, true, proxyLabelText)
  }

  try {
    // ① 问候：有凭据时同时给 0x00（无认证）与 0x02（用户名密码），兼容「配了密码但服务端不要求」。
    const username = proxy.username ? decodeURIComponent(proxy.username) : ''
    const password = proxy.password ? decodeURIComponent(proxy.password) : ''
    const methods = proxy.username ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, methods.length, ...methods]))

    // ② 应答：VER=5, METHOD
    const greeting = await reader.readExactly(2)
    if (greeting[0] !== 0x05) fail(new FetchError('BLOCKED', '代理不是 SOCKS5 服务（握手版本不符）'))
    const method = greeting[1]
    if (method === 0xff) fail(new FetchError('BLOCKED', '代理不接受当前认证方式，请检查 SOCKS5 用户名密码'))
    if (method === 0x02) {
      // RFC 1929 用户名密码子协商。
      if (!proxy.username) fail(new FetchError('BLOCKED', '代理要求用户名密码认证，但未在代理地址中提供'))
      const user = Buffer.from(username, 'utf8')
      const pass = Buffer.from(password, 'utf8')
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
      const authReply = await reader.readExactly(2)
      if (authReply[1] !== 0x00) fail(new FetchError('BLOCKED', 'SOCKS5 认证失败（用户名或密码不正确），请检查代理凭据'))
    } else if (method !== 0x00) {
      fail(new FetchError('BLOCKED', `代理返回了不支持的认证方式 0x${method.toString(16)}`))
    }

    // ③ 连接请求：VER=5, CMD=0x01(CONNECT), RSV=0, ATYP, DST.ADDR, DST.PORT
    const forceDomain = proxy.protocol === 'socks5h:'
    const { atyp, addr } = encodeTargetAddress(target.hostname, forceDomain)
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(Number(target.port || defaultPort), 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addr, portBuf]))

    // ④ 应答：VER, REP, RSV, ATYP + BND.ADDR, BND.PORT
    const header = await reader.readExactly(4)
    if (header[0] !== 0x05) fail(new FetchError('BLOCKED', '代理不是 SOCKS5 服务（应答版本不符）'))
    const rep = header[1]
    if (rep !== 0x00) {
      const reason = SOCKS5_REP_MESSAGES[rep] ?? `SOCKS5 连接被拒绝（REP=0x${rep.toString(16)}）`
      fail(new FetchError('BLOCKED', reason))
    }
    const bndAtp = header[3]
    let bndLen = 0
    if (bndAtp === 0x01) bndLen = 4 + 2
    else if (bndAtp === 0x04) bndLen = 16 + 2
    else if (bndAtp === 0x03) bndLen = (await reader.readExactly(1))[0] + 2
    if (bndLen > 0) await reader.readExactly(bndLen)

    reader.destroy()
    socket.setTimeout(0)
    signal.removeEventListener('abort', onAbort)
    return socket
  } catch (error) {
    return fail(error)
  }
}


export async function fetchText(url: string, options: FetchOptions): Promise<FetchResponse> {
  const attempts = Math.max(0, options.retryLimit) + 1
  const site = siteOf(url)
  const proxyUrl = options.proxyUrl?.trim()
  let lastError: unknown

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) throw new FetchError('CANCELLED', '任务已取消')
    if (options.minIntervalMs && options.minIntervalMs > 0) {
      await reserveSiteSlot(site, options.minIntervalMs, options.signal)
    } else {
      lastBySite.set(site, Date.now())
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new FetchError('TIMEOUT', `请求超时（${options.timeoutMs}ms）`)), options.timeoutMs)
    const onAbort = () => controller.abort(new FetchError('CANCELLED', '任务已取消'))
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const response = proxyUrl
        ? await fetchViaProxy(url, options, proxyUrl, controller.signal)
        : await fetchDirect(url, options, controller.signal)
      const { status, headers, body } = response

      // 429 是明确的「慢点」信号，按退避重试；5xx 视为来源暂时故障。
      if ((status >= 500 || status === 429) && attempt < attempts) {
        lastError = status === 429
          ? new FetchError('RATE_LIMITED', `来源限流（429，${redactUrl(url)}）`)
          : new FetchError('HTTP_STATUS', `来源返回 ${status}`)
        await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)))
        continue
      }
      if (status === 429) throw new FetchError('RATE_LIMITED', `来源限流（429，${redactUrl(url)}）`)
      if (status >= 400) {
        throw new FetchError('HTTP_STATUS', `来源返回 ${status}（${redactUrl(url)}）`)
      }
      return { status, headers, body, url }
    } catch (error) {
      const reason = controller.signal.reason
      if (reason instanceof FetchError) {
        if (reason.code === 'CANCELLED') throw reason
        lastError = reason
      } else if (error instanceof FetchError) {
        // HTTP 状态码与响应体超限不属于「重试能解决」的范畴，原样抛出。
        if (error.code === 'HTTP_STATUS' || error.code === 'RATE_LIMITED' || error.code === 'BODY_TOO_LARGE' || error.code === 'CANCELLED') throw error
        lastError = error
      } else {
        lastError = classifyNetworkError(error, Boolean(proxyUrl))
      }
      // 被阻断时不退避重试：DNS 失败重试三次只是把界面卡住 3 倍时间。
      const blocked = lastError instanceof FetchError && lastError.code === 'BLOCKED'
      if (attempt < attempts && !blocked) {
        await sleep(Math.min(4000, 300 * 2 ** (attempt - 1)))
        continue
      }
      if (blocked) break
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  if (lastError instanceof FetchError) throw lastError
  throw new FetchError('NETWORK', `请求失败：${errorMessage(lastError)}`)
}

async function fetchDirect(url: string, options: FetchOptions, signal: AbortSignal): Promise<FetchResponse> {
  const response = await fetch(url, { redirect: 'follow', signal, headers: options.headers })
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const body = await readBodyWithLimit(response, maxBytes)
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => { headers[key] = value })
  return { status: response.status, headers, body, url }
}
