/** 离线冒烟：不联网，验证采集、幂等、状态、重放、质量规则与修订语义。 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CollectorEngine, type CollectorSettings } from '../src/core/collector.ts'
import { validateFact } from '../src/core/quality.ts'
import { FileStore } from '../src/core/store.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { createCollectorRpc } from '../src/ui/rpc.ts'
import { createAdapter } from '../src/sources/registry.ts'

const dataDir = await mkdtemp(join(tmpdir(), 'dsh-collector-'))
const logs: string[] = []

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
  logger: {
    debug: () => {},
    info: message => logs.push(message),
    warn: message => logs.push(message),
    error: message => logs.push(message),
  },
  resolveSecret: async () => undefined,
  createAdapter,
})

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

try {
  const first = await engine.collect({ trigger: 'manual' })
  assert.equal(first.status, 'success')
  assert.equal(first.counts.written, 6)
  assert.equal(first.counts.archived, 1)
  ok('首次采集：6 条事实入库，1 个归档')

  const second = await engine.collect({ trigger: 'manual' })
  assert.equal(second.status, 'success')
  assert.equal(second.counts.written, 0, '相同内容二次采集不应新增事实')
  assert.equal(second.counts.archived, 1, '归档按内容寻址，重复请求仍复用同一归档')
  ok('幂等：重复采集不新增事实')

  const status = await engine.status()
  assert.equal(status.sources[0]?.health, 'ok')
  assert.equal(status.storage.facts, 6)
  assert.equal(status.storage.revisions, 6)
  assert.equal(status.storage.archiveFiles, 2, '一个 .gz 加一个 .meta.json')
  ok('状态：来源健康、事实/修订/归档计数一致')

  const archives = await engine.status().then(async () => {
    const store = new FileStore({ root: dataDir })
    return await store.listArchives(5)
  })
  assert.equal(archives.length, 1)
  const replayed = await engine.replay(archives[0].archiveId)
  assert.equal(replayed.status, 'success')
  assert.equal(replayed.counts.written, 0)
  ok('重放：同归档重放不产生新事实')

  const rejected = validateFact(
    { naturalKey: '{"k":1}', fields: { close: -1 } },
    [{ id: 'close-must-be-positive', kind: 'range', field: 'close', min: 0.000001 }],
  )
  assert.equal(rejected.decision, 'reject')
  ok('质量规则：明显违反数值约束被拒绝')

  const suspicious = validateFact(
    { naturalKey: '{"k":2}', fields: { close: 200 } },
    [{ id: 'close-jump-guard', kind: 'jump', field: 'close', maxJumpPct: 20 }],
    { close: 100 },
  )
  assert.equal(suspicious.decision, 'suspicious')
  assert.deepEqual(suspicious.verdict.rules, ['close-jump-guard'])
  ok('质量规则：跳变标记可疑但照常入库')

  const store = new FileStore({ root: dataDir })
  const input = normalizeFact(
    { naturalKey: '{"source":"demo","symbol":"BTCUSDT","openTime":"2026-11-28T00:00:00.000Z"}', fields: { close: 100 } },
    { sourceId: 'demo-market', category: 'market', collectedAt: new Date().toISOString(), archiveId: 'x' },
  )
  const r1 = await store.writeFact({ ...input, quality: { status: 'ok', rules: [] } })
  const r2 = await store.writeFact({ ...input, quality: { status: 'ok', rules: [] } })
  const r3 = await store.writeFact({
    ...input,
    fields: { close: 101 },
    quality: { status: 'ok', rules: [] },
  })
  assert.deepEqual([r1.inserted, r2.inserted, r3.inserted], [true, false, true])
  assert.deepEqual([r1.revision, r2.revision, r3.revision], [1, 1, 2])
  ok('修订：内容相同复用 revision，内容变化追加新 revision')

  const selfcheck = await engine.selfcheck('quick')
  assert.equal(selfcheck.ok, true)
  ok('自检：快速自检通过')

  const rpc = createCollectorRpc({
    engine: async () => engine,
    version: 'test',
    logger: { warn: () => {} },
  })
  const overview = await rpc('overview', {}, undefined, { principal: { kind: 'owner' } }) as {
    ok: boolean
    value: { status: { storage: { facts: number } }; archives: unknown[]; ui: { version: string } }
  }
  assert.equal(overview.ok, true)
  assert.equal(overview.value.status.storage.facts, 8)
  assert.equal(overview.value.archives.length, 1)
  assert.equal(overview.value.ui.version, 'test')
  ok('采集台 RPC：overview 返回状态、归档与版本')

  const forbidden = await rpc('overview', {}, undefined, { principal: { kind: 'guest' } }) as { ok: boolean; error: { code: string } }
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.error.code, 'collector/forbidden')
  ok('采集台 RPC：非 owner 被拒绝')

  // 未知接口：用 owner 身份调用，验证的是「路由不存在」而不是「没有权限」。
  // （缺 peer 现在会被鉴权拦成 forbidden，这里必须显式给 owner 才能测得路由分支。）
  const unknown = await rpc('drop', {}, undefined, { principal: { kind: 'owner' } }) as { ok: boolean; error: { code: string } }
  assert.equal(unknown.error.code, 'collector/unknown-endpoint')
  ok('采集台 RPC：未知接口返回明确错误')

  // 缺 peer 必须被拒绝：这是安全边界，不能因为「拿不到身份」就当成主人。
  const anonymous = await rpc('drop', {}, undefined, undefined) as { ok: boolean; error: { code: string } }
  assert.equal(anonymous.ok, false)
  assert.equal(anonymous.error.code, 'collector/forbidden', '缺 peer 时必须拒绝，不能走到路由层')
  ok('采集台 RPC：缺 peer 被拒绝（默认拒绝，不当成 owner）')

  const runViaRpc = await rpc('run', { days: 1 }, undefined, { principal: { kind: 'owner' } }) as {
    ok: boolean
    value: { status: string; counts: { written: number } }
  }
  assert.equal(runViaRpc.ok, true)
  assert.equal(runViaRpc.value.status, 'success')
  assert.equal(runViaRpc.value.counts.written, 0)
  ok('采集台 RPC：run 走同一引擎且保持幂等')

  console.log(`\n${passed} checks passed. data dir: ${dataDir}`)
} finally {
  engine.dispose()
  if (!process.env.KEEP_SMOKE_DIR) await rm(dataDir, { recursive: true, force: true })
}
