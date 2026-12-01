/**
 * 架构收益实测：事实级索引 + 并发互斥。
 * 一次性测量脚本，不进 npm test（要建几千条事实，跑得慢）。
 *
 * 用法：
 *   node build.mjs --test && node bench/tier1.mjs
 *   N=20000 node bench/tier1.mjs      # 换数据量
 *
 * 第二档把这个脚本从「测 TTL 缓存」改成了「测索引 vs 扫目录」：
 * 缓存已移除，现在的对照是同一份数据下 runQuery（走索引）与
 * runQueryViaScan（强制扫目录）的耗时差，并校验两条路径结果一致。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CollectorEngine } from '../src/core/collector.ts'
import { runQuery, runQueryViaScan } from '../src/core/query.ts'
import { FileStore } from '../src/core/store.ts'
import { normalizeFact } from '../src/core/parse.ts'
import type { SourceConfig } from '../src/sources/types.ts'

const N = Number(process.env.N ?? 5000)
const dir = await mkdtemp(join(tmpdir(), 'tier1-bench-'))

function ms(from) {
  return Number(process.hrtime.bigint() - from) / 1e6
}

let dir2
try {
  // ---- 1. 事实级索引 -----------------------------------------------------
  const store = new FileStore({ root: dir })
  await store.init()

  /** 每写一条都会往索引追加一行，所以写入阶段也顺便量了追加开销。 */
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < N; i += 1) {
    const input = normalizeFact(
      {
        naturalKey: `bench-${i}`,
        symbol: `SYM${i % 50}`,
        observedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
        fields: { close: i, open: i - 1, volume: i * 10 },
      },
      {
        sourceId: `src-${i % 5}`,
        category: 'market',
        collectedAt: '2026-11-30T00:00:00.000Z',
        archiveId: `arch-${i}`,
      },
    )
    await store.writeFact({ ...input, quality: { status: i % 7 === 0 ? 'suspicious' : 'ok', rules: [] } })
  }
  console.log(`写入 ${N} 条事实（含索引追加）：${ms(t0).toFixed(0)}ms`)

  // 索引路径 = 默认路径。这里没有缓存可清，每次都是「读索引 + 内存过滤」。
  const t1 = process.hrtime.bigint()
  const indexed = await runQuery(store, { category: 'market', limit: 100 })
  const indexedMs = ms(t1)

  const t2 = process.hrtime.bigint()
  await runQuery(store, { category: 'market', limit: 100 })
  const indexedMs2 = ms(t2)

  const t3 = process.hrtime.bigint()
  const scanned = await runQueryViaScan(store, { category: 'market', limit: 100 })
  const scanMs = ms(t3)

  console.log(`命中 ${indexed.total} 条事实，路径 ${indexed.source}`)
  console.log(`  索引查询：      ${indexedMs.toFixed(1)}ms`)
  console.log(`  索引查询（再）：${indexedMs2.toFixed(1)}ms`)
  console.log(`  扫目录对照：    ${scanMs.toFixed(1)}ms  → 提速 ${(scanMs / indexedMs).toFixed(0)}×`)
  if (scanned.source !== 'scan') console.log(`  [!] 对照路径标记异常：${scanned.source}`)
  if (indexed.total !== scanned.total) console.log(`  [!] 结果不一致：${indexed.total} vs ${scanned.total}`)
  if (indexed.quality.sources.join() !== scanned.quality.sources.join()) {
    console.log(`  [!] 来源集合不一致：${indexed.quality.sources} vs ${scanned.quality.sources}`)
  }

  // 换 limit / 换过滤条件：索引本身就是全量数据，任何参数都不需要重建。
  const t4 = process.hrtime.bigint()
  const narrow = await runQuery(store, { category: 'market', symbol: 'SYM7', from: '2026-01-01T05:00:00.000Z', limit: 50 })
  console.log(`  换条件（symbol+时间窗）：${ms(t4).toFixed(1)}ms，命中 ${narrow.total} 条`)

  const t4b = process.hrtime.bigint()
  const broad = await runQuery(store, { limit: 1000 })
  console.log(`  无过滤 limit=1000：     ${ms(t4b).toFixed(1)}ms，命中 ${broad.total} 条`)

  // 写入后立即可见：追加式索引每写一行就能被读到，没有失效延迟。
  const t5 = process.hrtime.bigint()
  const extra = normalizeFact(
    { naturalKey: 'bench-extra', observedAt: '2026-11-30T12:00:00.000Z', fields: { close: 1 } },
    { sourceId: 'src-0', category: 'market', collectedAt: '2026-11-30T00:00:00.000Z', archiveId: 'arch-extra' },
  )
  await store.writeFact({ ...extra, quality: { status: 'ok', rules: [] } })
  const after = await runQuery(store, { category: 'market', limit: 100 })
  console.log(`  写入后重查：${ms(t5).toFixed(1)}ms，命中 ${after.total} 条（应为 ${indexed.total + 1}）`)

  // 索引是缓存，不是唯一真相：删掉它，查询应自动重建并给出同样结果。
  const t6 = process.hrtime.bigint()
  await rm(join(dir, 'facts', 'index.ndjson'), { force: true })
  const rebuilt = await runQuery(store, { category: 'market', limit: 100 })
  console.log(`  删索引后首查（自动重建）：${ms(t6).toFixed(1)}ms，命中 ${rebuilt.total} 条`)
  if (rebuilt.total !== after.total) console.log(`  [!] 重建后结果不一致：${rebuilt.total} vs ${after.total}`)

  // ---- 2. 并发互斥 -------------------------------------------------------
  dir2 = await mkdtemp(join(tmpdir(), 'tier1-bench-lock-'))
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const source: SourceConfig = { id: 's', label: 's', kind: 'demo', category: 'market', enabled: true }
  const engine = await CollectorEngine.create({
    settings: () => ({
      enabled: true,
      intervalMinutes: 0,
      defaultTimeoutMs: 1000,
      maxConcurrency: 1,
      retryLimit: 0,
      maxBackfillDays: 30,
      archiveRetentionDays: 90,
      maxBodyBytes: 1024 * 1024,
      sources: [source],
    }),
    dataDir: dir2,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    resolveSecret: async () => undefined,
    createAdapter: () => ({
      source,
      async fetchRange() {
        await gate
        return {
          request: { method: 'GET', url: 'https://example.invalid/s' },
          httpStatus: 200,
          body: Buffer.from('{}'),
          fetchedAt: new Date().toISOString(),
        }
      },
      parse() { return [] },
    }),
  })
  const first = engine.collect({ trigger: 'manual' })
  await new Promise(r => setTimeout(r, 10))
  const t7 = process.hrtime.bigint()
  let code = 'none'
  try {
    await engine.collect({ trigger: 'manual' })
  } catch (error) {
    code = error.code ?? 'no-code'
  }
  console.log(`\n并发：第二个任务被拒 ${ms(t7).toFixed(3)}ms，错误码 ${code}`)
  release()
  await first
  console.log(`并发：第一个任务结束后 busy=${engine.busy}`)
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
  if (dir2) await rm(dir2, { recursive: true, force: true }).catch(() => {})
}
