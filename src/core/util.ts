/** 小工具：哈希、稳定序列化、时间、原子写文件与 URL 脱敏。 */

import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

/** 键排序后的 JSON，用于把“同一事实”比较成同一指纹。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function newExecId(): string {
  const stamp = nowIso().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `exec-${stamp}-${randomBytes(3).toString('hex')}`
}

/** 归档目录按 UTC 自然日切分。 */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function utcMonth(date: Date): string {
  return date.toISOString().slice(0, 7)
}

export function parseTimestamp(value: unknown, field: string): Date {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000
    return new Date(ms)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  throw new Error(`${field} 不是可解释的时间：${String(value)}`)
}

export function assertIsoBound(value: string | undefined, field: string): Date | undefined {
  if (value === undefined || value === '') return undefined
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw new Error(`${field} 需要 ISO 时间，收到：${value}`)
  return parsed
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await ensureDir(dirname(path))
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
  await rename(temp, path)
}

export async function appendLine(path: string, line: string): Promise<void> {
  await ensureDir(dirname(path))
  await appendFile(path, `${line}\n`, 'utf8')
}

export async function listFiles(dir: string, depth = 4): Promise<string[]> {
  const out: string[] = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth > 0) out.push(...await listFiles(full, depth - 1))
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

export async function removeTree(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true })
}

export function directorySize(files: { size: number }[]): number {
  return files.reduce((sum, file) => sum + file.size, 0)
}

const SENSITIVE_QUERY = /(token|key|secret|signature|auth|password|passwd|apikey|api_key)/i

/** 日志/归档里只留可审计的 URL，敏感查询参数一律替换。 */
export function redactUrl(input: string): string {
  try {
    const url = new URL(input)
    for (const name of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY.test(name)) url.searchParams.set(name, '***')
    }
    return url.toString()
  } catch {
    return input.replace(/([?&][^=]*(?:token|key|secret|signature|auth|password)[^=]*=)[^&]*/gi, '$1***')
  }
}

const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|x-api-key|proxy-authorization)$/i

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADER.test(name) ? '***' : value
  }
  return out
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : JSON.stringify(error)
}
