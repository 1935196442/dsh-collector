/** HTTP 请求：超时、有限重试、按站点限流分离，错误信息脱敏。 */

import { errorMessage, redactUrl, sleep } from './util.ts'

export class FetchError extends Error {
  constructor(readonly code: 'TIMEOUT' | 'NETWORK' | 'HTTP_STATUS' | 'RATE_LIMITED' | 'CANCELLED', message: string) {
    super(message)
    this.name = 'FetchError'
  }
}

export interface FetchOptions {
  timeoutMs: number
  retryLimit: number
  headers?: Record<string, string>
  signal?: AbortSignal
  /** 同一站点两次请求之间的最小间隔，避免对来源造成突发压力。 */
  minIntervalMs?: number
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
      const body = Buffer.from(await response.arrayBuffer())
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
