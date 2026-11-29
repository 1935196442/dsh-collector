/** HTTP 请求：超时、有限重试、限流分离，错误信息脱敏。 */

import { errorMessage, redactUrl, sleep } from './util.ts'

export class FetchError extends Error {
  constructor(readonly code: 'TIMEOUT' | 'NETWORK' | 'HTTP_STATUS' | 'CANCELLED', message: string) {
    super(message)
    this.name = 'FetchError'
  }
}

export interface FetchOptions {
  timeoutMs: number
  retryLimit: number
  headers?: Record<string, string>
  signal?: AbortSignal
  /** 每次请求前的固定间隔，避免对来源造成突发压力。 */
  minIntervalMs?: number
}

export interface FetchResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  url: string
}

let lastRequestAt = 0

export async function fetchText(url: string, options: FetchOptions): Promise<FetchResponse> {
  const attempts = Math.max(0, options.retryLimit) + 1
  let lastError: unknown

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) throw new FetchError('CANCELLED', '任务已取消')
    if (options.minIntervalMs && options.minIntervalMs > 0) {
      const wait = lastRequestAt + options.minIntervalMs - Date.now()
      if (wait > 0) await sleep(wait)
    }
    lastRequestAt = Date.now()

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

      if (response.status >= 500 && attempt < attempts) {
        lastError = new FetchError('HTTP_STATUS', `来源返回 ${response.status}`)
        await sleep(Math.min(4000, 300 * 2 ** (attempt - 1)))
        continue
      }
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
