/**
 * 执行记录与拒绝记录。
 *
 * 布局：
 *   execs/<YYYY-MM>/<execId>.json   一次采集的完整记录
 *   rejects/<execId>.ndjson         被质量校验拒掉的条目（单独放，避免撑大执行记录）
 *
 * 执行记录按月分目录而不是全平铺：一天几十次采集 × 一年就是上万文件，
 * 平铺后 `listExecutions` 每次都要 readdir 整个目录。
 */

import { appendFile, readdir, rm, rmdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ExecutionRecord } from '../contract.ts'
import { ensureDir, errorMessage, listFiles, pathExists, readJson, utcMonth, writeJsonAtomic } from '../util.ts'

/** 执行记录树深度：execs/<month>/<id>.json 是 2 层。 */
const EXEC_SCAN_DEPTH = 3

/** 清理结果：供采集末端打一行 info；failures 是单文件删除失败、已跳过的数量。 */
export interface ExecPruneResult {
  execs: number
  rejects: number
  failures: number
}

export class ExecRepo {
  constructor(private readonly root: string) {}

  private path(execId: string, startedAt: string): string {
    return join(this.root, 'execs', utcMonth(new Date(startedAt)), `${execId}.json`)
  }

  async save(record: ExecutionRecord): Promise<void> {
    await writeJsonAtomic(this.path(record.execId, record.startedAt), record)
  }

  async get(execId: string): Promise<ExecutionRecord | undefined> {
    const files = (await listFiles(join(this.root, 'execs'), EXEC_SCAN_DEPTH))
      .filter(file => file.endsWith(`${execId}.json`))
    if (files.length === 0) return undefined
    return await readJson<ExecutionRecord>(files[0])
  }

  async list(limit = 20): Promise<ExecutionRecord[]> {
    const files = (await listFiles(join(this.root, 'execs'), EXEC_SCAN_DEPTH))
      .filter(file => file.endsWith('.json'))
    const out: ExecutionRecord[] = []
    // 只读最近 200 个文件：listFiles 不做排序，但同月目录内的文件名本身带时间戳前缀，
    // 读全部再排序对「最近 20 次」是浪费；200 是「跨两个月也够」的经验值。
    for (const file of files.slice(-200)) {
      const record = await readJson<ExecutionRecord>(file)
      if (record) out.push(record)
    }
    out.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    return out.slice(0, limit)
  }

  async appendRejects(execId: string, rejects: unknown[]): Promise<void> {
    if (rejects.length === 0) return
    const path = join(this.root, 'rejects', `${execId}.ndjson`)
    await ensureDir(join(this.root, 'rejects'))
    await appendFile(path, rejects.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
  }

  /**
   * 按保留期清理执行记录与跟随的拒绝记录。
   *
   * 为什么 rejects 跟着 execs 走：拒绝条目没有独立留存价值，对应的执行记录没了，
   * 它就是孤儿。历史上 execs 从未清理过，所以这里额外扫一遍「execId 已不存在」的
   * 孤儿 rejects，按文件 mtime 早于 cutoff 才删（rejects 自身没有 startedAt 字段）。
   *
   * 幂等：第二轮进来什么都删不掉，不报错。单文件删除失败只记一次失败计数并继续，
   * 不因为一个文件被占用就中断整轮清理。损坏的记录不凭猜测删，跳过即可。
   */
  async prune(
    retentionDays: number,
    now = new Date(),
    onWarn?: (message: string) => void,
  ): Promise<ExecPruneResult> {
    const cutoff = now.getTime() - retentionDays * 86_400_000
    const aliveExecIds = new Set<string>()
    const result: ExecPruneResult = { execs: 0, rejects: 0, failures: 0 }

    const execFiles = (await listFiles(join(this.root, 'execs'), EXEC_SCAN_DEPTH))
      .filter(file => file.endsWith('.json'))
    for (const file of execFiles) {
      let record: ExecutionRecord | undefined
      try {
        record = await readJson<ExecutionRecord>(file)
      } catch (error) {
        onWarn?.(`执行记录读不出来，跳过清理：${errorMessage(error)}`)
        result.failures += 1
        continue
      }
      if (!record || typeof record.execId !== 'string') {
        result.failures += 1
        continue
      }
      const started = Date.parse(record.startedAt)
      if (Number.isNaN(started) || started >= cutoff) {
        aliveExecIds.add(record.execId)
        continue
      }
      const rejectPath = join(this.root, 'rejects', `${record.execId}.ndjson`)
      try {
        await rm(file, { force: true })
        result.execs += 1
      } catch (error) {
        onWarn?.(`执行记录删除失败：${errorMessage(error)}`)
        result.failures += 1
        continue
      }
      if (await pathExists(rejectPath)) {
        try {
          await rm(rejectPath, { force: true })
          result.rejects += 1
        } catch (error) {
          onWarn?.(`拒绝记录删除失败：${errorMessage(error)}`)
          result.failures += 1
        }
      }
    }

    // 历史遗留孤儿 rejects：对应 execs 已不存在（或本轮已删），mtime 也早于 cutoff。
    const rejectFiles = (await listFiles(join(this.root, 'rejects'), 1))
      .filter(file => file.endsWith('.ndjson'))
    for (const file of rejectFiles) {
      const execId = basename(file, '.ndjson')
      if (aliveExecIds.has(execId)) continue
      let mtimeMs: number
      try {
        mtimeMs = (await stat(file)).mtimeMs
      } catch (error) {
        onWarn?.(`拒绝记录读取状态失败，跳过清理：${errorMessage(error)}`)
        result.failures += 1
        continue
      }
      if (mtimeMs >= cutoff) continue
      try {
        await rm(file, { force: true })
        result.rejects += 1
      } catch (error) {
        onWarn?.(`孤儿拒绝记录删除失败：${errorMessage(error)}`)
        result.failures += 1
      }
    }

    await this.removeEmptyMonthDirs(onWarn)
    return result
  }

  /** 删掉清理后变空的月份目录：文件数才是文件系统瓶颈，空目录无害但会让 readdir 变慢。 */
  private async removeEmptyMonthDirs(onWarn?: (message: string) => void): Promise<void> {
    const execRoot = join(this.root, 'execs')
    let entries
    try {
      entries = await readdir(execRoot, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const monthDir = join(execRoot, entry.name)
      let rest: string[]
      try {
        rest = await readdir(monthDir)
      } catch {
        continue
      }
      if (rest.length > 0) continue
      try {
        await rmdir(monthDir)
      } catch (error) {
        onWarn?.(`空月份目录删除失败：${errorMessage(error)}`)
      }
    }
  }
}
