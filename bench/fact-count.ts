/**
 * 测量一次目录遍历计数的开销（bench 内用 `factCount()` 数 facts/ 下的事实文件）。
 *
 * 为什么要单独量：索引路径在校准「索引是否落后」时要先数一遍磁盘上的自然键数
 * （`store.keyCount()`，数 keys/ 下的 current.json，**不是**事实文件数）。
 * 这个目录遍历是索引路径上唯一与数据量线性相关的成本 —— 如果它占了大头，
 * 「索引让查询变快」就打了折扣，优化方向是由写入侧维护计数（见 `query.ts` 的注释）。
 * facts/ 与 keys/ 的遍历开销同量级，本 bench 沿用 `factCount()` 作为同量级代理测量。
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
