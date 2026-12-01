/**
 * 单独测量 `store.factCount()` 的目录遍历开销。
 *
 * 为什么要单独量：索引查询路径每次都先调 `factCount()` 拿「事实文件数」，用来判断
 * 索引是否落后。这个遍历是查询里**唯一**与数据量线性相关的成本 —— 如果它占了大头，
 * 那么「索引让查询变快」就打了折扣，得改成由写入侧维护计数。
 *
 * 用法：node build.mjs --test && N=20000 node bench/fact-count.mjs
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileStore } from '../src/core/store.ts'

const N = Number(process.env.N ?? 20000)
const dir = await mkdtemp(join(tmpdir(), 'bench-count-'))

function ms(from) {
  return Number(process.hrtime.bigint() - from) / 1e6
}

try {
  const store = new FileStore({ root: dir })
  await store.init()

  // 直接铺文件，跳过真实写入流程（2 万条要两分钟，纯粹浪费）。
  const content = JSON.stringify({ keyHash: 'x', factId: 'y', revision: 1 })
  for (let i = 0; i < N; i += 1) {
    const shard = join(dir, 'facts', 'market', String(i % 256).padStart(2, '0'))
    if (i < 256) await mkdir(shard, { recursive: true })
    await writeFile(join(shard, `f${i}.json`), content)
  }

  for (let round = 0; round < 3; round += 1) {
    const t = process.hrtime.bigint()
    const n = await store.factCount()
    console.log(`factCount() 第 ${round + 1} 次：${ms(t).toFixed(1)}ms（${n} 个文件）`)
  }
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}
