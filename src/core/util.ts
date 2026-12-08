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

/**
 * 不带时区的时间串一律按 UTC 解析。
 *
 * `new Date("2026-11-30 10:00:00")` 在 V8 里按**机器本地时区**解析：同一份数据在
 * 北京机器上得到 02:00Z，在伦敦机器上却得到 10:00Z，同一事实的 observedAt 会随部署机而变，
 * 进而污染去重、时间窗过滤与跳变判断。这里把「没有显式时区」的串钉死为 UTC。
 *
 * 判定规则：
 *   - 纯日期 `2026-11-30` → 本来就是 UTC（ES 规范），不动
 *   - 已带 `Z` / `+08:00` / `+0800` 等偏移 → 尊重原样，不动
 *   - 其余（`2026-11-30 10:00:00`、`2026-11-30T10:00:00`、`2026/11/30 10:00`）→ 补 `Z`
 */
const HAS_TIMEZONE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

function normalizeToUtc(text: string): string {
  const trimmed = text.trim()
  if (DATE_ONLY.test(trimmed)) return trimmed
  if (HAS_TIMEZONE.test(trimmed)) return trimmed
  // `2026-11-30 10:00:00` → `2026-11-30T10:00:00Z`；斜杠写法先交给 Date 认识再补 Z 不现实，
  // 所以统一把日期与时间之间的空格换成 T，再补 Z。
  return `${trimmed.replace(' ', 'T')}Z`
}

/** Date 能表示的绝对毫秒上限（±100,000,000 天）；越界时 toISOString 会抛 RangeError。 */
const MAX_DATE_MS = 8.64e15

/**
 * 把来源时间归一成 UTC 毫秒。
 *
 * 数字时间戳按量级分段，而不是 `> 1e12 ? ms : s * 1000` 一刀切：
 * 秒 / 毫秒 / 微秒 / 纳秒在交易所与行情接口里都出现过，微秒被当毫秒会算出万年后的年份，
 * 纳秒则直接溢出 Date；随后 `.toISOString()` 抛 RangeError，被上层误报成 STRUCTURE_INVALID。
 * 这里先缩放到毫秒、再校验可表示范围，越界和非法输入统一给明确错误，便于归因。
 *
 * `unit: 'ms'` 供「已经算好的 epoch 毫秒」使用（例如 K 线周期区间）：
 * 这类数字不能再被当成秒放大，否则早于 1973 年的毫秒值会被解释错。
 */
export function toUtcMs(value: unknown, field: string, unit: 'auto' | 'ms' = 'auto'): number {
  const invalid = (detail?: string): CollectorError => new CollectorError(
    'COLLECTOR_INVALID_TIMESTAMP',
    `${field} 不是可解释的时间：${String(value)}${detail ? `（${detail}）` : ''}`,
  )
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid()
    const magnitude = Math.abs(value)
    const ms = unit === 'ms'
      ? value
      : magnitude < 1e11
        ? value * 1000          // 秒
        : magnitude < 1e14
          ? value               // 毫秒
          : magnitude < 1e17
            ? value / 1000      // 微秒
            : value / 1e6       // 纳秒
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) throw invalid('超出 Date 可表示范围')
    return ms
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(normalizeToUtc(value))
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS) return parsed
  }
  throw invalid()
}

export function parseTimestamp(value: unknown, field: string): Date {
  return new Date(toUtcMs(value, field))
}

export function assertIsoBound(value: string | undefined, field: string): Date | undefined {
  if (value === undefined || value === '') return undefined
  const parsed = new Date(normalizeToUtc(value))
  if (Number.isNaN(parsed.getTime())) throw new Error(`${field} 需要 ISO 时间，收到：${value}`)
  return parsed
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 同一进程内已确认存在的目录，避免对每个文件都重复 mkdir。
 *
 * `ensureDir` 是 `mkdir(recursive)`，目录已存在时虽然不报错，但仍要下发一次系统调用；
 * 写一条事实要写 3 个文件，等于每条事实多付 3 次 syscall。缓存只在「本进程确实创建过」
 * 之后才登记，且被外部清理时（reset / 手工删目录）由 clearDirCache 清空，不会误判。
 */
const knownDirs = new Set<string>()

export async function ensureDir(path: string): Promise<void> {
  if (knownDirs.has(path)) return
  await mkdir(path, { recursive: true })
  knownDirs.add(path)
}

/** 清空目录缓存。删除工作目录（reset / 测试 teardown）后必须调用。 */
export function clearDirCache(): void {
  knownDirs.clear()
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

/**
 * 原子写 JSON（临时文件 + rename，任何时刻断电都不会留下半个文件）。
 * @param skipEnsure 调用方已确认父目录存在时置 true，省掉一次 mkdir syscall。
 */
export async function writeJsonAtomic(path: string, value: unknown, skipEnsure = false): Promise<void> {
  if (!skipEnsure) await ensureDir(dirname(path))
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
  await rename(temp, path)
}

/**
 * 追加一行（NDJSON 日志用）。
 * @param skipEnsure 调用方已确认父目录存在时置 true。
 */
export async function appendLine(path: string, line: string, skipEnsure = false): Promise<void> {
  if (!skipEnsure) await ensureDir(dirname(path))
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

/**
 * 带错误码的运行时错误。
 * 存在的理由：调用方（工具、RPC、其他插件）需要按码分支，而 message 是人类可读的中文，
 * 两者不该互相耦合 —— 靠正则匹配中文来判断「是不是并发冲突」太脆。
 */
export class CollectorError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'CollectorError'
  }
}

export function isCollectorError(error: unknown, code: string): boolean {
  return error instanceof CollectorError && error.code === code
}
