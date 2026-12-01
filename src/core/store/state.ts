/**
 * 来源状态与数据目录级操作（用量统计、清空）。
 *
 * 来源状态是「调度器跨进程重启后仍要知道上次结果」的唯一凭据，所以单独落一个文件，
 * 不塞进执行记录里 —— 执行记录会按月堆积并被清理，状态必须长期保留。
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceState } from '../contract.ts'
import { clearDirCache, listFiles, readJson, removeTree, writeJsonAtomic } from '../util.ts'

/** 全库遍历深度：数据目录下最深的是 keys/<cat>/<shard>/<hash>/<file>，5 层，留余量。 */
const FULL_SCAN_DEPTH = 8

export class StateRepo {
  constructor(private readonly root: string) {}

  async read(sourceId: string): Promise<SourceState | undefined> {
    return await readJson<SourceState>(join(this.root, 'state', `${sourceId}.json`))
  }

  async write(state: SourceState): Promise<void> {
    await writeJsonAtomic(join(this.root, 'state', `${state.sourceId}.json`), state)
  }

  async diskUsage(): Promise<{ bytes: number; files: number }> {
    const files = await listFiles(this.root, FULL_SCAN_DEPTH)
    let bytes = 0
    for (const file of files) bytes += (await stat(file)).size
    return { bytes, files: files.length }
  }
}

/**
 * 清空整个数据目录。
 *
 * 注意 clearDirCache 的必要性：ensureDir 在进程内缓存「这些目录已存在」，
 * 目录整棵被删掉之后缓存必须作废，否则下一次写入会跳过 mkdir 而直接失败。
 */
export async function resetDataDir(root: string, init: () => Promise<void>): Promise<void> {
  await removeTree(root)
  clearDirCache()
  await init()
}
