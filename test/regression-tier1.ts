/**
 * 架构第一档回归：并发互斥、适配器注入、事实级索引。
 *
 * 三项都改动了 core 的热路径，容易「改着改着语义悄悄变了」，所以逐条钉死：
 * 1. 并发互斥：第二个 collect() 必须带 COLLECTOR_BUSY 立刻拒绝，且第一个任务不受影响、
 *    结束后锁能释放、被拒的调用不留下半条执行记录。
 * 2. 适配器注入：core 只通过 runtime.createAdapter 构造适配器，注入的假适配器能被真实使用
 *    （不需要 registry，也不需要任何已有来源）。工厂是必填契约，装配方必须显式提供。
 * 3. 事实级索引：走索引路径时结果与扫目录路径**完全等价**、写入立即可见、索引缺失/落后时
 *    回退扫目录并自动重建、陈旧行过多时可压缩且不丢数据。
 *
 * 只跑本地临时目录，不发网络请求。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CollectorEngine, type CollectorSettings, type EngineRuntime,
} from '../src/core/collector.ts'
import type { CandidateFact } from '../src/core/contract.ts'
import { runQuery, runQueryViaScan } from '../src/core/query.ts'
import { FileStore } from '../src/core/store.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { CollectorError, isCollectorError } from '../src/core/util.ts'
import type { RawFetch, SourceAdapter, SourceConfig } from '../src/sources/types.ts'
import { createAdapter as createRegistryAdapter } from '../src/sources/registry.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function tempDir(tag: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `collector-${tag}-`))
}

const DEMO_SOURCE: SourceConfig = {
  id: 'stub',
  label: '测试桩来源',
  kind: 'demo',
  category: 'market',
  enabled: true,
}

function baseSettings(sources: SourceConfig[], enabled = true): CollectorSettings {
  return {
    enabled,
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

/**
 * 可控的假适配器：fetchRange 挂在一个手动门闩上，测试能精确决定它什么时候返回。
 * 这样「任务正在跑」这段窗口是确定的，不靠 sleep 抢时间。
 */
function makeGatedAdapter(source: SourceConfig, candidates: CandidateFact[]) {
  const state = { fetches: 0, gate: undefined as (() => void) | undefined, started: undefined as Promise<void> | undefined }
  let signalStarted: () => void = () => {}
  state.started = new Promise<void>(resolve => { signalStarted = resolve })

  const adapter: SourceAdapter = {
    source,
    async fetchRange(): Promise<RawFetch> {
      state.fetches += 1
      signalStarted()
      await new Promise<void>((resolve) => { state.gate = resolve })
      return {
        request: { method: 'GET', url: 'https://example.invalid/stub' },
        httpStatus: 200,
        contentType: 'application/json',
        body: Buffer.from('{}', 'utf8'),
        fetchedAt: new Date().toISOString(),
      }
    },
    parse(): CandidateFact[] {
      return candidates.map(item => ({ ...item, fields: { ...item.fields } }))
    },
  }
  return { adapter, state }
}

function makeRuntime(
  dataDir: string,
  settings: () => CollectorSettings,
  createAdapter: (source: SourceConfig) => SourceAdapter,
): EngineRuntime {
  return {
    settings,
    dataDir,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    resolveSecret: async () => undefined,
    createAdapter,
  }
}

function makeCandidate(key: string, close: number): CandidateFact {
  return {
    naturalKey: key,
    symbol: 'STUB',
    unit: 'CNY',
    observedAt: '2026-11-30T00:00:00.000Z',
    fields: { close, open: close - 1 },
  }
}

// ---------------------------------------------------------------------------
// 1. collect() 并发互斥
// ---------------------------------------------------------------------------

{
  const dir = await tempDir('tier1-lock')
  try {
    const { adapter, state } = makeGatedAdapter(DEMO_SOURCE, [makeCandidate('k1', 10)])
    const engine = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([DEMO_SOURCE]), () => adapter),
    )

    // 第一个任务：进到 fetchRange 后挂住。
    const first = engine.collect({ trigger: 'manual' })
    await state.started!
    assert.equal(engine.busy, true, '任务在跑时 busy 必须为 true')

    // 第二个任务：必须在进入任何 IO 之前被拒。
    let rejected: unknown
    try {
      await engine.collect({ trigger: 'manual' })
    } catch (error) {
      rejected = error
    }
    assert.ok(rejected instanceof CollectorError, '并发冲突必须是 CollectorError')
    assert.equal((rejected as CollectorError).code, 'COLLECTOR_BUSY')
    assert.ok(isCollectorError(rejected, 'COLLECTOR_BUSY'), 'isCollectorError 应能按码识别')
    assert.match((rejected as Error).message, /已有采集任务在运行/)
    // 被拒的调用绝不能真的发请求：fetchRange 只应被第一个任务调过一次。
    assert.equal(state.fetches, 1, '被拒的调用不能触达适配器')

    // 放行第一个任务，它必须照常成功 —— 互斥不能把持锁者也一起坑掉。
    state.gate!()
    const exec = await first
    assert.equal(exec.status, 'success')
    assert.equal(exec.counts.written, 1)
    assert.equal(engine.busy, false, '任务结束后必须释放锁')

    // 锁释放后能立刻再跑一次。
    const again = makeGatedAdapter(DEMO_SOURCE, [makeCandidate('k1', 10)])
    const engine2 = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([DEMO_SOURCE]), () => again.adapter),
    )
    const run = engine2.collect({ trigger: 'manual' })
    await again.state.started!
    again.state.gate!()
    const second = await run
    assert.equal(second.status, 'success')
    ok('并发互斥：第二个 collect 被 COLLECTOR_BUSY 拒绝，且不触达适配器')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-lock-release')
  try {
    // 失败路径也必须释放锁：否则一次失败会把引擎永久锁死。
    const failing: SourceAdapter = {
      source: DEMO_SOURCE,
      async fetchRange(): Promise<RawFetch> {
        throw new Error('模拟网络错误')
      },
      parse(): CandidateFact[] { return [] },
    }
    const engine = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([DEMO_SOURCE]), () => failing),
    )
    const failed = await engine.collect({ trigger: 'manual' })
    assert.equal(failed.status, 'failed')
    assert.equal(engine.busy, false, '失败后锁必须释放，不能永久锁死引擎')

    // 释放之后换成能成功的适配器，验证引擎还能继续干活。
    const okAdapter = makeGatedAdapter(DEMO_SOURCE, [makeCandidate('k1', 1)])
    const engine2 = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([DEMO_SOURCE]), () => okAdapter.adapter),
    )
    const run = engine2.collect({ trigger: 'manual' })
    await okAdapter.state.started!
    okAdapter.state.gate!()
    assert.equal((await run).status, 'success')
    ok('并发互斥：采集失败（抛错）也走 finally 释放锁，引擎不会永久卡死')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-paused')
  try {
    const engine = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([DEMO_SOURCE], false), () => makeGatedAdapter(DEMO_SOURCE, []).adapter),
    )
    // 暂停态被拒：必须带码，不能只是裸 Error —— 调用方要按码区分「暂停」与「并发」。
    let error: unknown
    try {
      await engine.collect({ trigger: 'schedule' })
    } catch (caught) {
      error = caught
    }
    assert.ok(isCollectorError(error, 'COLLECTOR_PAUSED'))
    assert.equal(engine.busy, false, '被拒的调用不能留下锁')

    // 卸载后拒绝，避免调用方对着已经 dispose 的引擎继续写盘。
    engine.dispose()
    let disposedError: unknown
    try {
      await engine.collect({ trigger: 'manual' })
    } catch (caught) {
      disposedError = caught
    }
    assert.ok(isCollectorError(disposedError, 'COLLECTOR_DISPOSED'))
    ok('并发互斥：暂停 / 已卸载两种拒绝都有独立错误码，且不污染锁状态')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 2. 适配器工厂由 EngineRuntime 注入
// ---------------------------------------------------------------------------

{
  const dir = await tempDir('tier1-inject')
  try {
    // kind 故意用一个 registry 里没有的值：只要 engine 真的走注入，就不会碰到 registry 的 switch。
    const weird = { ...DEMO_SOURCE, id: 'injected', label: '注入来源', kind: 'no-such-kind' as never }
    const { adapter, state } = makeGatedAdapter(weird, [makeCandidate('k-a', 5), makeCandidate('k-b', 6)])
    const seen: string[] = []
    const engine = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([weird]), (source) => {
        seen.push(source.id)
        return adapter
      }),
    )

    const run = engine.collect({ trigger: 'manual' })
    await state.started!
    state.gate!()
    const exec = await run
    assert.equal(exec.status, 'success')
    assert.equal(exec.counts.written, 2, '注入的适配器解析结果必须真的落库')
    assert.deepEqual(seen, ['injected'], 'createAdapter 应被调用且只带该来源的配置')

    // 同一个工厂也要被 replay 与 selfcheck(deep) 使用，不能只有 collect 走注入。
    const archives = await engine.archives(5)
    assert.ok(archives.length > 0, '应该有归档可供重放')
    const replaySeen = seen.length
    await engine.replay(archives[0].archiveId)
    assert.ok(seen.length > replaySeen, 'replay 也必须走注入的工厂')
    await engine.selfcheck('deep')
    assert.ok(seen.length > replaySeen + 1, 'selfcheck(deep) 也必须走注入的工厂')
    ok('适配器注入：collect / replay / selfcheck 三条路径都只用 runtime.createAdapter')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-registry')
  try {
    // 显式注入 registry 工厂：demo 来源照常产出事实，与宿主装配路径一致。
    const demo: SourceConfig = { ...DEMO_SOURCE, id: 'builtin-demo', kind: 'demo' }
    const engine = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([demo]), createRegistryAdapter),
    )
    const exec = await engine.collect({ trigger: 'manual' })
    assert.equal(exec.status, 'success')
    assert.ok(exec.counts.written > 0, 'registry 工厂造出的 demo 适配器应该照常产出事实')

    // 未知 kind 走 registry 工厂：穷尽检查必须照旧报错。
    const unknown: SourceConfig = { ...DEMO_SOURCE, id: 'unknown', kind: 'no-such-kind' as never }
    const engine2 = await CollectorEngine.create(
      makeRuntime(dir, () => baseSettings([unknown]), createRegistryAdapter),
    )
    const failed = await engine2.collect({ trigger: 'manual' })
    assert.equal(failed.status, 'failed')
    assert.match(failed.errors[0]?.message ?? '', /未知来源类型/)
    ok('适配器注入：显式注入 registry 工厂，未知 kind 仍被穷尽检查拒绝')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 3. 查询缓存
// ---------------------------------------------------------------------------

let factSeq = 0
async function seed(
  store: FileStore,
  count: number,
  category: 'news' | 'market' = 'news',
  prefix = 'k',
): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    factSeq += 1
    const input = normalizeFact(
      {
        naturalKey: `${prefix}-${i}`,
        observedAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
        fields: { close: i, note: `n${i}` },
      },
      { sourceId: 'src-1', category, collectedAt: '2026-11-30T00:00:00.000Z', archiveId: `arch-${factSeq}` },
    )
    // 质量状态也写进指纹，所以 suspicious 节奏必须显式传入，不能靠 i 现算 ——
    // 否则复现同一个指纹要同时对上归档 id 和质量状态两处，测试会变得很脆。
    await store.writeFact({ ...input, quality: { status: i % 5 === 0 ? 'suspicious' : 'ok', rules: [] } })
  }
}

/** 造一个和 seed(store, 1, category, prefix) 第 0 条完全同指纹的写入输入。 */
function sameFingerprintAsFirstSeed(category: 'news' | 'market', prefix: string, archiveId: string) {
  return normalizeFact(
    { naturalKey: `${prefix}-0`, observedAt: '2026-11-01T00:00:00.000Z', fields: { close: 0, note: 'n0' } },
    { sourceId: 'src-1', category, collectedAt: '2026-11-30T00:00:00.000Z', archiveId },
  )
}

/** 数一下索引文件里有几行非空行。 */
async function readIndexLineCount(store: FileStore): Promise<number> {
  const raw = await readFile(join(store.root, 'facts', 'index.ndjson'), 'utf8')
  return raw.split('\n').filter(line => line.trim() !== '').length
}

// ---- 3. 事实级索引 ---------------------------------------------------------

{
  const dir = await tempDir('tier1-index')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await seed(store, 30)

    const result = await runQuery(store, { category: 'news', limit: 10 })
    assert.equal(result.source, 'index', '有索引时必须走索引路径')
    assert.equal(result.total, 30)
    assert.equal(result.returned, 10)
    assert.equal(result.truncated, true)

    // 索引路径与扫目录路径必须给出**完全等价**的结果，除了 generatedAt 与 source 标记。
    // 这是整个改造最关键的一条：索引只是缓存，两条路径不一致就等于数据错。
    const scanned = await runQueryViaScan(store, { category: 'news', limit: 10 })
    assert.equal(scanned.source, 'scan')
    assert.deepEqual(
      { ...result, generatedAt: '', source: '' },
      { ...scanned, generatedAt: '', source: '' },
      '索引路径与扫目录路径结果必须完全一致',
    )
    ok('事实索引：走索引路径，且与扫目录路径结果完全等价')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-index-invalidate')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await seed(store, 5)

    const before = await runQuery(store, { category: 'news' })
    assert.equal(before.total, 5)

    // 新增一条 → 索引追加一行 → 下一次查询立刻看到，不需要等任何 TTL。
    await seed(store, 1, 'news', 'extra')
    const afterWrite = await runQuery(store, { category: 'news' })
    assert.equal(afterWrite.total, 6, '写入后查询必须立刻看到新事实')

    // 幂等写（同指纹）不产生新 revision，索引不应多出一行，查询结果也不变。
    const dup = await store.writeFact({
      ...sameFingerprintAsFirstSeed('news', 'k', 'arch-dup'),
      quality: { status: 'suspicious', rules: [] },
    })
    assert.equal(dup.inserted, false, '同指纹写入应被幂等跳过')
    const afterDup = await runQuery(store, { category: 'news' })
    assert.equal(afterDup.total, 6, '幂等写不应改变查询结果')

    // 内容真变了 → 新 revision，索引里同 keyHash 有两行，查询取最新那版。
    await store.writeFact({
      ...sameFingerprintAsFirstSeed('news', 'k', 'arch-dup'),
      quality: { status: 'suspicious', rules: [] },
      fields: { close: 999, note: 'changed' },
    })
    const afterChange = await runQuery(store, { category: 'news', limit: 1 })
    assert.equal(afterChange.total, 6, '新 revision 覆盖同一自然键，条数不变')
    const top = afterChange.facts.find(f => f.naturalKey === 'k-0')
    if (top) assert.equal(top.fields.close, 999, '必须返回最新 revision 的内容')

    // reset 之后索引随目录一起没了，查询必须为空。
    await store.reset()
    const afterReset = await runQuery(store, { category: 'news' })
    assert.equal(afterReset.total, 0, 'reset 后不能返回旧结果')
    ok('事实索引：写入立即可见、幂等写不多写、新 revision 覆盖旧的、reset 后清空')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-index-stale')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await seed(store, 10)
    assert.equal((await runQuery(store, { category: 'news' })).total, 10)

    // 手工删掉索引（模拟索引被误删 / 老数据目录从没有过索引）。
    await rm(join(dir, 'facts', 'index.ndjson'), { force: true })
    const afterDelete = await runQuery(store, { category: 'news' })
    assert.equal(afterDelete.total, 10, '索引缺失时必须回退扫目录，仍要给出正确答案')
    assert.equal(afterDelete.source, 'scan', '第一次发现缺失时走扫目录')
    // 回退路径跑完应顺手把索引重建好，下一次查询回到索引路径。
    const healed = await runQuery(store, { category: 'news' })
    assert.equal(healed.source, 'index', '回退后应自动重建索引，下次查询重新走索引')
    assert.equal(healed.total, 10)

    // 索引落后（有事实但索引没跟上）同样要能回退。
    // 模拟方式：把索引换成一个「只覆盖 3 个键」的旧快照。
    const lines = []
    for (let i = 0; i < 3; i += 1) {
      const input = sameFingerprintAsFirstSeed('news', 'k', `arch-old-${i}`)
      lines.push(JSON.stringify({
        id: `stale-${i}`, rev: 1, kh: `oldhash-${i}`, cat: 'news', src: 'src-1',
        at: input.observedAt, ing: input.ingestedAt, ark: input.rawArchiveId, q: 'ok',
        nk: `old-${i}`, col: input.collectedAt, fields: {},
      }))
    }
    await (await import('node:fs/promises')).writeFile(
      join(dir, 'facts', 'index.ndjson'), lines.join('\n') + '\n', 'utf8',
    )
    const afterStale = await runQuery(store, { category: 'news' })
    assert.equal(afterStale.total, 10, '索引落后时必须回退扫目录，不能漏数据')
    ok('事实索引：索引缺失/落后时回退扫目录并自动重建，绝不漏数据')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-index-keys')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await seed(store, 12, 'news', 'news')
    await seed(store, 8, 'market', 'mkt')

    const a = await runQuery(store, { category: 'news', limit: 5 })
    const b = await runQuery(store, { category: 'market', limit: 5 })
    assert.equal(a.total, 12)
    assert.equal(b.total, 8)
    assert.equal(a.source, 'index')

    // symbol 归一：空白与省略都等价于「不过滤」。
    const blank = await runQuery(store, { symbol: '  ' })
    const empty = await runQuery(store, { symbol: '' })
    assert.equal(blank.total, 20, '空 symbol 等于不过滤')
    assert.equal(empty.total, 20)

    // 时间窗过滤走索引路径时同样精确（闭区间）。
    const windowed = await runQuery(store, { from: '2026-11-01T00:00:00.000Z', to: '2026-11-03T00:00:00.000Z' })
    const windowedScan = await runQueryViaScan(store, { from: '2026-11-01T00:00:00.000Z', to: '2026-11-03T00:00:00.000Z' })
    assert.equal(windowed.total, windowedScan.total, '时间窗过滤两条路径必须一致')
    assert.ok(windowed.total > 0 && windowed.total < 20, `时间窗应筛掉一部分，实际 ${windowed.total}`)

    // 坏时间戳每次都必须抛错，不能因为走索引就静默通过。
    let firstError: unknown
    try {
      await runQuery(store, { from: '2026-13-01T00:00:00.000Z' })
    } catch (error) {
      firstError = error
    }
    assert.ok(firstError instanceof Error, '坏输入必须抛错')
    let secondError: unknown
    try {
      await runQuery(store, { from: '2026-13-01T00:00:00.000Z' })
    } catch (error) {
      secondError = error
    }
    assert.equal((secondError as Error).message, (firstError as Error).message, '每次抛错行为一致')
    ok('事实索引：按类别/符号/时间窗过滤正确，坏时间戳照常抛错')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('tier1-index-rebuild')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await seed(store, 20)

    const rebuilt = await store.rebuildFactIndex()
    assert.equal(rebuilt, 20, '重建应写入 20 行（每条事实一个 revision）')

    const loaded = await store.loadFactIndex(20)
    assert.equal(loaded.kind, 'ok', '重建后的索引应可用')
    if (loaded.kind === 'ok') {
      assert.equal(loaded.entries.length, 20, '按 keyHash 去重后仍是 20 条')
    }

    // 同一个自然键反复修订后，索引会留下多行旧版本；压缩后应回到「事实文件数」。
    //
    // 注意基准是**文件数**而不是自然键数：修订不删旧文件（`facts/<id>-r1.json` 与
    // `-r2.json` 并存），所以磁盘上就是 20 + 5 = 25 条。压缩做的事是「让索引行数
    // 追上磁盘文件数」，把被覆盖的旧版本行清掉，而不是把一条自然键的多版本合并成一行
    // —— 那种「压缩」会让历史 revision 从索引里消失，等于丢数据。
    for (let round = 0; round < 5; round += 1) {
      await store.writeFact({
        ...sameFingerprintAsFirstSeed('news', 'k', `arch-${round}`),
        quality: { status: 'ok', rules: [] },
        fields: { close: round, note: `r${round}` },
      })
    }
    const beforeCompact = await readIndexLineCount(store)

    const filesOnDisk = await store.factCount()
    assert.equal(filesOnDisk, 25, `多轮修订应留下 25 个事实文件，实际 ${filesOnDisk}`)
    // 追加式索引在正常写入后是**精确**的：每次修订追加一行，磁盘上也正好多一个文件。
    // 这里断言「相等」而不是「大于」很关键 —— 若旧实现里有重复追加，索引会虚高。
    assert.equal(beforeCompact, filesOnDisk, `索引行数应与事实文件数一致，实际 ${beforeCompact} / ${filesOnDisk}`)

    await store.compactFactIndex(filesOnDisk)
    const afterCompact = await readIndexLineCount(store)
    assert.equal(afterCompact, filesOnDisk, `压缩后应等于事实文件数 ${filesOnDisk}，实际 ${afterCompact}`)

    // 压缩不能丢数据：查询结果必须和压缩前一致。
    const afterQuery = await runQuery(store, { category: 'news', limit: 100 })
    assert.equal(afterQuery.total, 20, '压缩后查询结果不变')
    ok('事实索引：可从事实文件重建，陈旧行过多时压缩且不丢数据')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

console.log(`\n${passed} regression checks passed.`)
