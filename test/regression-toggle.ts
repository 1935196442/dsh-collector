/**
 * T1 回归：面板内直接开关来源（Host / 引擎侧）。
 *
 * 钉死七条语义：
 * 1. 能写：toggle 成功后目标来源 enabled 翻转，其余来源完全不变，返回的 sources 与当前配置一致；
 * 2. 未知 sourceId 在写之前拦截，持久化回调不被调用，来源列表一字未动；
 * 3. 只读降级：runtime 不提供 persistSourceEnabled 时抛 COLLECTOR_READONLY；
 * 4. 并发冲突经 RPC 映射成 collector/conflict；
 * 5. 只读经 RPC 映射成 collector/readonly；
 * 6. RPC 非法输入（enabled 非布尔、缺 source）在拿到引擎之前拒绝，engine 不被调用；
 * 7. RPC 正常路径返回 { ok: true, value: { ok: true, sources: [...] } }，兼容 source 键。
 *
 * 只跑本地临时目录，不发网络请求。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CollectorEngine, type CollectorSettings, type EngineRuntime,
} from '../src/core/collector.ts'
import { CollectorError } from '../src/core/util.ts'
import { normalizeSources } from '../src/core/settings.ts'
import { createCollectorRpc } from '../src/ui/rpc.ts'
import type { SourceConfig } from '../src/sources/types.ts'
import { createAdapter } from '../src/sources/registry.ts'

const dataDir = await mkdtemp(join(tmpdir(), 'collector-toggle-'))

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

function baseSettings(sources: SourceConfig[]): CollectorSettings {
  return {
    enabled: true,
    intervalMinutes: 0,
    defaultTimeoutMs: 1000,
    maxConcurrency: 2,
    retryLimit: 0,
    maxBackfillDays: 30,
    archiveRetentionDays: 90,
    maxBodyBytes: 1024 * 1024,
    sources,
  }
}

interface World {
  live: SourceConfig[]
  calls: { sourceId: string; enabled: boolean }[]
  persist: (sourceId: string, enabled: boolean) => Promise<{ sources: SourceConfig[]; warning?: string }>
}

function makeWorld(): World {
  const live: SourceConfig[] = [
    { id: 'a', label: 'A', kind: 'demo', category: 'market', enabled: true },
    { id: 'b', label: 'B', kind: 'demo', category: 'market', enabled: false },
  ]
  const calls: { sourceId: string; enabled: boolean }[] = []
  const persist: World['persist'] = async (sourceId, enabled) => {
    calls.push({ sourceId, enabled })
    const index = live.findIndex(source => source.id === sourceId)
    if (index < 0) throw new Error(`未知来源：${sourceId}`)
    live[index] = { ...live[index], enabled }
    const normalized = normalizeSources(live)
    return { sources: normalized.sources, warning: normalized.warnings[0] }
  }
  return { live, calls, persist }
}

/** 与 Host 装配一致：settings() 读到的也是归一化后的列表。 */
function worldSettings(world: World): CollectorSettings {
  return baseSettings(normalizeSources(world.live.map(source => ({ ...source }))).sources)
}

function makeEngine(world: World, extra: Partial<EngineRuntime> = {}): Promise<CollectorEngine> {
  return CollectorEngine.create({
    settings: () => worldSettings(world),
    dataDir,
    logger: noopLogger,
    resolveSecret: async () => undefined,
    persistSourceEnabled: world.persist,
    createAdapter,
    ...extra,
  })
}

const owner = { principal: { kind: 'owner' } }

try {
  // ---- 1. 能写：目标翻转、其余不变、返回值与当前配置一致 -------------------------

  {
    const world = makeWorld()
    const engine = await makeEngine(world)
    const beforeA = worldSettings(world).sources.find(source => source.id === 'a')!

    const result = await engine.toggleSource('b', true)
    assert.equal(result.ok, true)

    const current = engine.listSources()
    const afterB = current.find(source => source.id === 'b')!
    assert.equal(afterB.enabled, true, '目标来源 b 的 enabled 应翻转为 true')
    const afterA = current.find(source => source.id === 'a')!
    assert.deepEqual(afterA, beforeA, '其余来源 a 必须完全不变')
    assert.deepEqual(result.sources, current, '返回的 sources 应与 settings() 当前读到的一致')
    assert.equal(world.calls.length, 1)
    assert.deepEqual(world.calls[0], { sourceId: 'b', enabled: true })
    ok('能写：目标来源翻转、其余来源不变，返回列表与当前配置一致')
  }

  // ---- 2. 未知 sourceId：写之前拦截，持久化回调不被调用，列表不变 ---------------

  {
    const world = makeWorld()
    const engine = await makeEngine(world)
    const snapshot = worldSettings(world).sources

    await assert.rejects(
      () => engine.toggleSource('nope', true),
      (error: unknown) => error instanceof Error && error.message === '未知来源：nope',
    )
    assert.equal(world.calls.length, 0, '未知来源不得触达持久化回调')
    assert.deepEqual(engine.listSources(), snapshot, '来源列表长度与内容必须不变')
    ok('未知来源：写之前拦截，persistSourceEnabled 未被调用，列表一字未动')
  }

  // ---- 3. 只读降级（引擎层）：缺持久化通道抛 COLLECTOR_READONLY ----------------

  {
    const world = makeWorld()
    const engine = await makeEngine(world, { persistSourceEnabled: undefined })

    await assert.rejects(
      () => engine.toggleSource('a', false),
      (error: unknown) => error instanceof CollectorError && error.code === 'COLLECTOR_READONLY',
    )
    assert.equal(world.calls.length, 0, '只读环境不得触达持久化回调')
    ok('只读降级：runtime 不提供 persistSourceEnabled 时抛 COLLECTOR_READONLY')
  }

  // ---- 4. 并发冲突经 RPC：映射 collector/conflict -----------------------------

  {
    const world = makeWorld()
    const conflictPersist = async (): Promise<{ sources: SourceConfig[] }> => {
      throw new CollectorError('COLLECTOR_CONFLICT', '配置已被其他页面修改，请刷新后重试')
    }
    const engine = await CollectorEngine.create({
      settings: () => worldSettings(world),
      dataDir,
      logger: noopLogger,
      resolveSecret: async () => undefined,
      persistSourceEnabled: conflictPersist,
      createAdapter,
    })
    const rpc = createCollectorRpc({ engine: async () => engine, version: 'test', logger: { warn() {} } })

    const res = await rpc('toggleSource', { sourceId: 'a', enabled: false }, undefined, owner) as {
      ok: boolean
      error: { code: string; message: string }
    }
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'collector/conflict')
    assert.match(res.error.message, /配置已被其他页面修改/)
    ok('RPC 并发冲突：COLLECTOR_CONFLICT 映射为 collector/conflict')
  }

  // ---- 5. 只读经 RPC：映射 collector/readonly --------------------------------

  {
    const world = makeWorld()
    const engine = await makeEngine(world, { persistSourceEnabled: undefined })
    const rpc = createCollectorRpc({ engine: async () => engine, version: 'test', logger: { warn() {} } })

    const res = await rpc('toggleSource', { sourceId: 'a', enabled: false }, undefined, owner) as {
      ok: boolean
      error: { code: string }
    }
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'collector/readonly')
    ok('RPC 只读：COLLECTOR_READONLY 映射为 collector/readonly')
  }

  // ---- 6. RPC 非法输入：拿到引擎之前拒绝，engine 不被调用 ----------------------

  {
    const world = makeWorld()
    const engine = await makeEngine(world)
    let engineCalled = false
    const rpc = createCollectorRpc({
      engine: async () => {
        engineCalled = true
        return engine
      },
      version: 'test',
      logger: { warn() {} },
    })

    const badEnabled = await rpc('toggleSource', { sourceId: 'a', enabled: 'yes' }, undefined, owner) as {
      ok: boolean
      error: { code: string; message: string }
    }
    assert.equal(badEnabled.ok, false)
    assert.equal(badEnabled.error.message, 'enabled 必须是布尔值')
    assert.equal(engineCalled, false, 'enabled 非布尔时不得调用 engine')

    const missingSource = await rpc('toggleSource', { enabled: true }, undefined, owner) as {
      ok: boolean
      error: { code: string; message: string }
    }
    assert.equal(missingSource.ok, false)
    assert.equal(missingSource.error.message, '缺少 source')
    assert.equal(engineCalled, false, '缺 source 时不得调用 engine')
    ok('RPC 非法输入：enabled 非布尔 / 缺 source 均在引擎调用前拒绝')
  }

  // ---- 7. RPC 正常路径：信封 { ok, value: { ok, sources } }，兼容 source 键 ----

  {
    const world = makeWorld()
    const engine = await makeEngine(world)
    const rpc = createCollectorRpc({ engine: async () => engine, version: 'test', logger: { warn() {} } })

    const res = await rpc('toggleSource', { source: 'b', enabled: true }, undefined, owner) as {
      ok: boolean
      value: { ok: true; sources: SourceConfig[] }
    }
    assert.equal(res.ok, true)
    assert.equal(res.value.ok, true)
    assert.deepEqual(res.value.sources, engine.listSources())
    assert.equal(res.value.sources.find(source => source.id === 'b')?.enabled, true)
    ok('RPC 正常路径：返回 { ok: true, value: { ok: true, sources } }，source 键兼容')
  }

  console.log(`\n${passed} toggle checks passed.`)
} finally {
  if (!process.env.KEEP_TOGGLE_DIR) await rm(dataDir, { recursive: true, force: true })
}
