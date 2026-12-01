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

import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExecutionRecord } from '../contract.ts'
import { ensureDir, listFiles, readJson, utcMonth, writeJsonAtomic } from '../util.ts'

/** 执行记录树深度：execs/<month>/<id>.json 是 2 层。 */
const EXEC_SCAN_DEPTH = 3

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
}
