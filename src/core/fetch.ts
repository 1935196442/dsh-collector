/** HTTP 请求：超时、有限重试、按站点限流分离，错误信息脱敏。 */

import { errorMessage, redactUrl, sleep } from './util.ts'

export class FetchError extends Error {
  constructor(
    readonly code: 'TIMEOUT' | 'NETWORK' | 'HTTP_STATUS' | 'RATE_LIMITED' | 'CANCELLED' | 'BODY_TOO_LARGE',
    message: string,
  ) {
    super(message)
    this.name = 'FetchError'
  }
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

function siteOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return url
  }
}

/** 仅供测试与自检使用：清空限流账本，避免用例之间互相拖慢。 */
export function resetRateLimit(): void {
  lastBySite.clear()
}

export async function fetchText(url: string, options: FetchOptions): Promise<FetchResponse> {
  const attempts = Math.max(0, options.retryLimit) + 1
  const site = siteOf(url)
  let lastError: unknown

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) throw new FetchError('CANCELLED', '任务已取消')
    if (options.minIntervalMs && options.minIntervalMs > 0) {
      const wait = (lastBySite.get(site) ?? 0) + options.minIntervalMs - Date.now()
      if (wait > 0) await sleep(wait)
    }
    lastBySite.set(site, Date.now())

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new FetchError('TIMEOUT', `请求超时（${options.timeoutMs}ms）`)), options.timeoutMs)
    const onAbort = () => controller.abort(new FetchError('CANCELLED', '任务已取消'))
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const response = await fetch(url, {
        redirect: 'follow',
        signal: controller.signal,
        headers: options.headers,
      })
      const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
      const body = await readBodyWithLimit(response, maxBytes)
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => { headers[key] = value })

      // 429 是明确的「慢点」信号，按退避重试；5xx 视为来源暂时故障。
      if ((response.status >= 500 || response.status === 429) && attempt < attempts) {
        lastError = response.status === 429
          ? new FetchError('RATE_LIMITED', `来源限流（429，${redactUrl(url)}）`)
          : new FetchError('HTTP_STATUS', `来源返回 ${response.status}`)
        await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)))
        continue
      }
      if (response.status === 429) throw new FetchError('RATE_LIMITED', `来源限流（429，${redactUrl(url)}）`)
      if (response.status >= 400) {
        throw new FetchError('HTTP_STATUS', `来源返回 ${response.status}（${redactUrl(url)}）`)
      }
      return { status: response.status, headers, body, url }
    } catch (error) {
      const reason = controller.signal.reason
      if (reason instanceof FetchError) {
        if (reason.code === 'CANCELLED') throw reason
        lastError = reason
      } else if (error instanceof FetchError) {
        throw error
      } else {
        lastError = new FetchError('NETWORK', `网络请求失败：${errorMessage(error)}`)
      }
      if (attempt < attempts) {
        await sleep(Math.min(4000, 300 * 2 ** (attempt - 1)))
        continue
      }
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  if (lastError instanceof FetchError) throw lastError
  throw new FetchError('NETWORK', `请求失败：${errorMessage(lastError)}`)
}
