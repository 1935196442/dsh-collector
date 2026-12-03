/**
 * 稳定性压测（离线，压缩时长）：对应验收清单最后一条“连续运行 24 小时无内存泄漏、无重复入库”。
 *
 * 真实的 24h 实跑无法在交付窗口里完成，这里用压缩循环替代，并把替代方式写进输出：
 *   - 阶段 A：300 轮完整采集链路（demo 来源），验证重复入库恒为 0；
 *   - 阶段 B：20 个自然键 × 120 次内容变更写入，验证修订累积但查询只返回最新版；
 *   - 阶段 C：全程采样堆内存，报告首/末与前后段均值差；
 *   - 阶段 D：查询延迟（文件数已到数千）。
 * 不做的事：不改存储布局、不伪造 24h 时长，输出里明确标注“未做 24h 实跑”。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CollectorEngine, type CollectorSettings } from '../src/core/collector.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { runQuery } from '../src/core/query.ts'
import { FileStore } from '../src/core/store.ts'
import { createAdapter } from '../src/sources/registry.ts'

const CYCLES = Number(process.env.SOAK_CYCLES ?? 300)
const KEYS = Number(process.env.SOAK_KEYS ?? 20)
const REVISIONS = Number(process.env.SOAK_REVISIONS ?? 120)

const dataDir = await mkdtemp(join(tmpdir(), 'dsh-collector-soak-'))
const settings = (): CollectorSettings => ({
  enabled: true,
  intervalMinutes: 0,
  defaultTimeoutMs: 5000,
  maxConcurrency: 2,
  retryLimit: 0,
  maxBackfillDays: 30,
  archiveRetentionDays: 90,
  maxBodyBytes: 20 * 1024 * 1024,
  sources: [{
    id: 'demo-market',
    label: '内置演示行情',
    kind: 'demo',
    category: 'market',
    enabled: true,
    expectedIntervalMinutes: 60,
    rules: [
      { id: 'close-must-be-positive', kind: 'range', field: 'close', min: 0.000001 },
      { id: 'close-jump-guard', kind: 'jump', field: 'close', maxJumpPct: 20 },
    ],
  }],
})

const engine = await CollectorEngine.create({
  settings,
  dataDir,
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  resolveSecret: async () => undefined,
  createAdapter,
})

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

const heapSamples: number[] = []
const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`
function sample(): void {
  heapSamples.push(process.memoryUsage().heapUsed)
}

const startedAt = Date.now()
try {
  // ---- 阶段 A：完整采集链路的重复执行 ------------------------------------
  const first = await engine.collect({ trigger: 'manual' })
  assert.equal(first.counts.written, 6)
  let duplicateWrites = 0
  let failures = 0
  for (let i = 0; i < CYCLES; i += 1) {
    const exec = await engine.collect({ trigger: 'manual' })
    duplicateWrites += exec.counts.written
    if (exec.status !== 'success') failures += 1
    if (i % 20 === 0) sample()
  }
  const afterA = await engine.status()
  assert.equal(duplicateWrites, 0, '重复采集不应产生新事实')
  assert.equal(failures, 0, '采集不应失败')
  assert.equal(afterA.storage.facts, 6)
  ok(`阶段 A：${CYCLES} 轮完整采集链路，重复入库 ${duplicateWrites} 条，事实数稳定在 6`)

  // ---- 阶段 B：内容变更导致的修订累积 ------------------------------------
  const store = new FileStore({ root: dataDir })
  await store.init()
  for (let revision = 1; revision <= REVISIONS; revision += 1) {
    for (let key = 0; key < KEYS; key += 1) {
      const input = normalizeFact(
        {
          naturalKey: JSON.stringify({ source: 'soak', symbol: `KEY${key}`, interval: '1h', openTime: '2026-11-30T00:00:00.000Z' }),
          symbol: `KEY${key}`,
          observedAt: '2026-11-30T00:59:59.999Z',
          fields: { close: 100 + revision, open: 100, high: 100 + revision, low: 100 },
        },
        { sourceId: 'soak', category: 'market', collectedAt: new Date().toISOString(), archiveId: 'soak-archive' },
      )
      await store.writeFact(input)
    }
    if (revision % 10 === 0) sample()
  }
  const revisionCount = await store.revisionCount()
  const soakQuery = await runQuery(store, { category: 'market', source: 'soak', limit: 1000 })
  assert.equal(soakQuery.total, KEYS, '查询必须按自然键去重到最新修订')
  assert.equal(new Set(soakQuery.facts.map(fact => fact.naturalKey)).size, KEYS)
  assert.equal(soakQuery.facts.every(fact => fact.revision === REVISIONS), true)
  ok(`阶段 B：${KEYS} 键 × ${REVISIONS} 次变更 = ${KEYS * REVISIONS} 个修订文件，查询只返回 ${soakQuery.total} 条最新版（文件总数 ${revisionCount}）`)

  // ---- 阶段 C：内存趋势 --------------------------------------------------
  sample()
  const firstThird = heapSamples.slice(0, Math.max(1, Math.floor(heapSamples.length / 3)))
  const lastThird = heapSamples.slice(-Math.max(1, Math.floor(heapSamples.length / 3)))
  const avg = (list: number[]): number => list.reduce((sum, item) => sum + item, 0) / list.length
  const growth = avg(lastThird) - avg(firstThird)
  const peak = Math.max(...heapSamples)
  const min = Math.min(...heapSamples)
  console.log(`  堆内存：首段均值 ${mb(avg(firstThird))} → 末段均值 ${mb(avg(lastThird))}（差 ${mb(growth)}），区间 ${mb(min)} ~ ${mb(peak)}，采样 ${heapSamples.length} 次`)
  assert.ok(growth < 32 * 1024 * 1024, `后段堆增长 ${mb(growth)} 超过 32 MiB 阈值`)
  ok('阶段 C：堆内存未出现持续增长（后段均值较首段增长低于 32 MiB 阈值）')

  // ---- 阶段 D：查询延迟 --------------------------------------------------
  const timings: number[] = []
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now()
    await runQuery(store, { category: 'market', limit: 1000 })
    timings.push(performance.now() - t0)
  }
  timings.sort((a, b) => a - b)
  const median = timings[Math.floor(timings.length / 2)]
  const p95 = timings[Math.floor(timings.length * 0.95)]
  console.log(`  查询延迟（${revisionCount} 个修订文件）：P50 ${median.toFixed(1)} ms，P95 ${p95.toFixed(1)} ms`)
  assert.ok(median < 2000, 'P50 查询应低于 2 秒')
  ok('阶段 D：全量查询延迟在可接受范围（P50 低于 2 秒）')

  const seconds = (Date.now() - startedAt) / 1000
  const equivalence = (CYCLES / 96).toFixed(1)
  console.log(`\n${passed} checks passed.`)
  console.log(`压缩压测用时 ${seconds.toFixed(1)} s，数据目录 ${dataDir}`)
  console.log(`等价说明：24h 实跑按 15 分钟间隔约 96 轮；本次 ${CYCLES} 轮完整链路 + ${KEYS * REVISIONS} 次写入，为 96 轮的 ${equivalence} 倍采集轮次。`)
  console.log('声明：未做 24h 连续实跑，本条验收以压缩循环 + 内存采样替代，不宣称完成 24h 长跑。')
} finally {
  engine.dispose()
  if (!process.env.KEEP_SOAK_DIR) await rm(dataDir, { recursive: true, force: true })
}
