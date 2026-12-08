/**
 * 数据增长边界回归：执行记录/拒绝记录清理、修订流水裁剪、存储统计与磁盘告警。
 *
 * 对应需求 docs/待完成-安全与长期运行改进.md 第 2 节，钉死几条容易悄悄退化的语义：
 * 1. execs 按保留期清理，rejects 跟随对应 execs；历史遗留孤儿 rejects 按 mtime 清理；
 *    重复调用幂等，单文件失败只计数不中断。
 * 2. revisions.ndjson 只裁「归档已删且非当前版本」的行；current.json 逐字节不变，
 *    facts 下文件数不变，latestFact 仍能读；无行可裁时不重写文件。
 * 3. storage 统计带新增字段，超阈值走既有 StatusAlert 通道；新配置默认值正确。
 *
 * 只跑本地临时目录，不发网络请求；全部是真实目录、真实 NDJSON 文件、真实重命名。
 */

import assert from 'node:assert/strict'
import {
  mkdtemp, readFile, rm, stat, utimes, writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionRecord } from '../src/core/contract.ts'
import { CONTRACT_VERSION } from '../src/core/contract.ts'
import type { SourceConfig } from '../src/sources/types.ts'
import {
  DATA_SIZE_WARN_BYTES_DEFAULT, EXEC_RETENTION_DAYS_DEFAULT,
} from '../src/core/limits.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { CollectorEngine, type CollectorSettings } from '../src/core/collector.ts'
import { FileStore } from '../src/core/store.ts'
import { ensureDir, pathExists, sha256, utcMonth } from '../src/core/util.ts'
import { settingsOf, type CollectorConfig } from '../src/index.ts'
import { createAdapter } from '../src/sources/registry.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function tempDir(tag: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `collector-growth-${tag}-`))
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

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

function seedFact(naturalKey: string, value: number) {
  return normalizeFact(
    { naturalKey, fields: { value }, observedAt: '2026-11-30T00:00:00.000Z' },
    { sourceId: 's1', category: 'market', collectedAt: '2026-11-30T00:00:00.000Z', archiveId: 's1/2026-11-30/a' },
  )
}

/** 复刻 facts.ts 的目录布局，测试直接手写事实文件与流水，不走 writeFact。 */
function layout(root: string, naturalKey: string) {
  const keyHash = sha256(`market|${naturalKey}`)
  const shard = keyHash.slice(0, 2)
  return {
    keyHash,
    factDir: join(root, 'facts', 'market', shard),
    keyDir: join(root, 'keys', 'market', shard, keyHash),
  }
}

async function writeFactFile(
  root: string,
  naturalKey: string,
  factId: string,
  revision: number,
  archiveId: string,
): Promise<void> {
  const { factDir, keyHash } = layout(root, naturalKey)
  await ensureDir(factDir)
  const record = {
    contractVersion: CONTRACT_VERSION,
    parserVersion: 'test',
    category: 'market' as const,
    sourceId: 's1',
    naturalKey,
    keyHash,
    factId,
    revision,
    collectedAt: '2026-11-30T00:00:00.000Z',
    ingestedAt: '2026-11-30T00:00:00.000Z',
    rawArchiveId: archiveId,
    quality: { status: 'ok' as const, rules: [] },
    fields: { value: revision },
  }
  await writeFile(join(factDir, `${factId}.json`), JSON.stringify(record, null, 2), 'utf8')
}

function execRecord(execId: string, startedAt: string): ExecutionRecord {
  return {
    execId,
    trigger: 'manual',
    status: 'success',
    request: { sourceIds: ['s1'] },
    startedAt,
    counts: { fetched: 1, parsed: 1, written: 1, failed: 0, rejected: 0, suspicious: 0, archived: 1 },
    sources: [],
    errors: [],
    software: { pluginVersion: '2.0.0', contractVersion: CONTRACT_VERSION, parserVersion: '2.0.0' },
  }
}

// ---- 1. execs / rejects 按保留期清理 ----------------------------------------

{
  const dir = await tempDir('execs')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const now = new Date('2026-12-03T12:00:00.000Z')
    const oldStarted = '2026-10-01T00:00:00.000Z' // 63 天前，超 30 天保留期
    const newStarted = now.toISOString()

    await store.saveExecution(execRecord('exec-old', oldStarted))
    await store.appendRejects('exec-old', [{ reason: 'bad' }])
    await store.saveExecution(execRecord('exec-new', newStarted))
    await store.appendRejects('exec-new', [{ reason: 'ok' }])

    // 历史遗留孤儿 rejects：没有对应 execs。旧 mtime 的该清，新 mtime 的保留。
    const orphanOld = join(dir, 'rejects', 'exec-orphan-old.ndjson')
    await writeFile(orphanOld, '{}\n', 'utf8')
    await utimes(orphanOld, new Date('2026-10-01T00:00:00.000Z'), new Date('2026-10-01T00:00:00.000Z'))
    const orphanNew = join(dir, 'rejects', 'exec-orphan-new.ndjson')
    await writeFile(orphanNew, '{}\n', 'utf8')

    const removed = await store.pruneExecutions(30, now)
    assert.equal(removed.execs, 1, '超期的 1 条执行记录应被删')
    // 跟随删除的旧 rejects + 旧孤儿 rejects，共 2 个拒绝文件。
    assert.equal(removed.rejects, 2, '对应 rejects 与旧孤儿 rejects 应被删')

    assert.equal(await store.getExecution('exec-old'), undefined, '超期执行记录不应再读到')
    assert.equal((await store.getExecution('exec-new'))?.execId, 'exec-new', '未超期执行记录保留')
    assert.equal(await pathExists(orphanOld), false, '旧孤儿 rejects 应被删')
    assert.equal(await pathExists(orphanNew), true, '新孤儿 rejects 保留')
    assert.equal(
      await pathExists(join(dir, 'rejects', 'exec-new.ndjson')), true,
      '未超期执行记录对应的 rejects 保留',
    )

    // 幂等：第二轮什么都删不掉，不报错、不重复计数。
    const again = await store.pruneExecutions(30, now)
    assert.equal(again.execs, 0, '重复调用不应再删执行记录')
    assert.equal(again.rejects, 0, '重复调用不应再删拒绝记录')
    ok('execs/rejects：超期执行记录与跟随 rejects、旧孤儿被清理，未超期保留，重复调用幂等')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 2. revisions.ndjson 裁剪 ----------------------------------------------

{
  const dir = await tempDir('revisions')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    // 一个仍然活着的归档：指向它的流水行必须保留。
    await store.saveArchive({
      archiveId: 'alive/2026-11-01/c',
      sourceId: 's1',
      category: 'market',
      fetchedAt: '2026-11-01T00:00:00.000Z',
      request: { method: 'GET', url: 'https://example.com' },
      bytes: 100,
      sha256: 'x',
      parserVersion: 'test',
      contractVersion: CONTRACT_VERSION,
    }, Buffer.from('c'))

    // 键 A：两个修订。r1 指向已删归档且非当前版本 → 裁；r2 是当前版本，即便归档已删也保留。
    const nkA = 'growth-key-a'
    const A = layout(dir, nkA)
    await ensureDir(A.keyDir)
    await writeFactFile(dir, nkA, 'factA-r1', 1, 'gone/2026-10-01/a')
    await writeFactFile(dir, nkA, 'factA-r2', 2, 'gone/2026-10-01/b')
    await writeFile(
      join(A.keyDir, 'current.json'),
      JSON.stringify({ revision: 2, factId: 'factA-r2', fingerprint: 'fp2', updatedAt: '2026-11-01T00:00:00.000Z' }, null, 2),
      'utf8',
    )
    const revA = join(A.keyDir, 'revisions.ndjson')
    await writeFile(revA, [
      JSON.stringify({ revision: 1, factId: 'factA-r1', at: '2026-10-01T00:00:00.000Z', archiveId: 'gone/2026-10-01/a' }),
      JSON.stringify({ revision: 2, factId: 'factA-r2', at: '2026-11-01T00:00:00.000Z', archiveId: 'gone/2026-10-01/b' }),
    ].join('\n') + '\n', 'utf8')

    // 键 B：唯一修订指向活着的归档 → 保留。
    const nkB = 'growth-key-b'
    const B = layout(dir, nkB)
    await ensureDir(B.keyDir)
    await writeFactFile(dir, nkB, 'factB-r1', 1, 'alive/2026-11-01/c')
    await writeFile(
      join(B.keyDir, 'current.json'),
      JSON.stringify({ revision: 1, factId: 'factB-r1', fingerprint: 'fp1', updatedAt: '2026-11-01T00:00:00.000Z' }, null, 2),
      'utf8',
    )
    const revB = join(B.keyDir, 'revisions.ndjson')
    await writeFile(revB, [
      JSON.stringify({ revision: 1, factId: 'factB-r1', at: '2026-11-01T00:00:00.000Z', archiveId: 'alive/2026-11-01/c' }),
    ].join('\n') + '\n', 'utf8')

    const currentBefore = await readFile(join(A.keyDir, 'current.json'), 'utf8')
    const factsBefore = await store.factCount()

    const pruned = await store.pruneRevisions()
    assert.equal(pruned, 1, '只应裁掉 1 行：已删归档且非当前版本的 r1')

    const linesA = (await readFile(revA, 'utf8')).split('\n').filter(line => line.trim() !== '')
    assert.equal(linesA.length, 1, '键 A 流水只剩当前版本一行')
    assert.match(linesA[0], /factA-r2/, '保留的必须是当前版本那一行')
    const linesB = (await readFile(revB, 'utf8')).split('\n').filter(line => line.trim() !== '')
    assert.equal(linesB.length, 1, '指向活着归档的行保留')

    const currentAfter = await readFile(join(A.keyDir, 'current.json'), 'utf8')
    assert.equal(currentAfter, currentBefore, 'current.json 逐字节不变')
    assert.equal(await store.factCount(), factsBefore, 'facts 下文件数不变，事实文件永不删')
    const latest = await store.latestFact('market', nkA)
    assert.ok(latest, '裁剪后 latestFact 仍能读到当前版本')
    assert.equal(latest?.revision, 2)
    ok('revisions 裁剪：已删归档的非当前版本行被裁，当前版本与活着归档行保留，指针与事实文件不动')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 3. 无行可裁时不重写文件 ------------------------------------------------

{
  const dir = await tempDir('norewrite')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await store.saveArchive({
      archiveId: 'alive/2026-11-01/c',
      sourceId: 's1',
      category: 'market',
      fetchedAt: '2026-11-01T00:00:00.000Z',
      request: { method: 'GET', url: 'https://example.com' },
      bytes: 100,
      sha256: 'x',
      parserVersion: 'test',
      contractVersion: CONTRACT_VERSION,
    }, Buffer.from('c'))

    const nkC = 'growth-key-c'
    const C = layout(dir, nkC)
    await ensureDir(C.keyDir)
    await writeFactFile(dir, nkC, 'factC-r1', 1, 'alive/2026-11-01/c')
    await writeFile(
      join(C.keyDir, 'current.json'),
      JSON.stringify({ revision: 1, factId: 'factC-r1', fingerprint: 'fp1', updatedAt: '2026-11-01T00:00:00.000Z' }, null, 2),
      'utf8',
    )
    const revC = join(C.keyDir, 'revisions.ndjson')
    await writeFile(revC, [
      JSON.stringify({ revision: 1, factId: 'factC-r1', at: '2026-11-01T00:00:00.000Z', archiveId: 'alive/2026-11-01/c' }),
    ].join('\n') + '\n', 'utf8')

    const before = await stat(revC)
    const pruned = await store.pruneRevisions()
    assert.equal(pruned, 0, '没有行可裁')
    const after = await stat(revC)
    assert.equal(after.mtimeMs, before.mtimeMs, '一行没裁就不该重写文件（mtime 不变）')
    ok('revisions 裁剪：无行可裁时不重写文件，避免 IO 抖动')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 4. 存储统计字段与磁盘告警 ----------------------------------------------

{
  const dir = await tempDir('storage')
  try {
    const seed = new FileStore({ root: dir })
    await seed.init()
    await seed.writeFact(seedFact('storage-k1', 1))

    const engine = await CollectorEngine.create({
      settings: () => baseSettings([]),
      dataDir: dir,
      logger: quiet,
      resolveSecret: async () => undefined,
      createAdapter,
    })
    const status = await engine.status()
    assert.ok(status.storage.totalBytes > 0, 'totalBytes 统计整个数据目录')
    assert.equal(typeof status.storage.execFiles, 'number', 'execFiles 字段存在')
    assert.equal(typeof status.storage.rejectFiles, 'number', 'rejectFiles 字段存在')
    assert.equal(status.storage.overThreshold, false, '默认 2 GiB 阈值下小目录不应告警')
    assert.equal(status.storage.facts, 1)

    // 阈值设到 1 字节：小目录也超阈值，告警走既有 StatusAlert 通道。
    const tight = await CollectorEngine.create({
      settings: () => ({ ...baseSettings([]), dataSizeWarnBytes: 1 }),
      dataDir: dir,
      logger: quiet,
      resolveSecret: async () => undefined,
      createAdapter,
    })
    const tightStatus = await tight.status()
    assert.equal(tightStatus.storage.overThreshold, true, 'totalBytes > 阈值时 overThreshold 为 true')
    const diskAlert = tightStatus.alerts.find(item => item.kind === 'storage')
    assert.ok(diskAlert, '磁盘告警应进 alerts 同一通道')
    assert.match(diskAlert?.message ?? '', /数据目录/, '告警文案说明占用与清理建议')
    // 来源告警字段保持原状：连续失败告警不带 kind 也能被旧读取方理解。
    assert.equal(tightStatus.alerts.every(item => 'sourceId' in item && 'label' in item), true)
    ok('存储统计：新增字段齐全，超阈值生成 storage 告警且向后兼容')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 5. 新配置项默认值 -------------------------------------------------------

{
  const settings = settingsOf({} as unknown as CollectorConfig)
  assert.equal(settings.execRetentionDays, EXEC_RETENTION_DAYS_DEFAULT, '执行记录保留期默认 30 天')
  assert.equal(settings.dataSizeWarnBytes, DATA_SIZE_WARN_BYTES_DEFAULT, '磁盘告警阈值默认 2 GiB')
  assert.equal(EXEC_RETENTION_DAYS_DEFAULT, 30)
  assert.equal(DATA_SIZE_WARN_BYTES_DEFAULT, 2 * 1024 * 1024 * 1024)
  ok('配置默认值：execRetentionDays=30，dataSizeWarnBytes=2 GiB')
}

// ---- 5b. 按类别保留期同样做二次钳制 ------------------------------------------

{
  const labels: string[] = []
  // 模拟真实 clamp：把越界值钳到 [1, 3650]，并记录收到的是哪一项。
  const clamp = (days: number, label?: string): number => {
    labels.push(`${label ?? 'archiveRetentionDays'}:${days}`)
    if (!Number.isFinite(days)) return 1
    return Math.min(3650, Math.max(1, days))
  }
  const settings = settingsOf(
    {
      archiveRetentionDays: 0,
      archiveRetentionByCategory: { market: 0, macro: 99999, bogus: 5, news: Number.NaN },
    } as unknown as CollectorConfig,
    undefined,
    clamp,
  )
  assert.equal(settings.archiveRetentionDays, 1, '顶层保留期仍被钳制')
  assert.deepEqual(
    settings.archiveRetentionByCategory,
    { market: 1, macro: 3650 },
    '按类别保留期逐项钳制；未知类别与非法值丢弃',
  )
  assert.ok(labels.includes('archiveRetentionByCategory.market:0'), '告警标签要带类别名 market')
  assert.ok(labels.includes('archiveRetentionByCategory.macro:99999'), '告警标签要带类别名 macro')
  assert.ok(labels.includes('archiveRetentionDays:0'), '顶层标签保持 archiveRetentionDays')
  ok('按类别保留期：逐项钳制、未知类别丢弃、标签带类别名')
}

// ---- 6. 清理遇到单文件失败不中断 ---------------------------------------------

{
  const dir = await tempDir('failure')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const oldStarted = '2026-10-01T00:00:00.000Z'
    // 一条正常超期记录 + 一条损坏记录：损坏那条读不出来必须跳过并计入 failures，
    // 不能中断整轮清理，正常那条仍要被删掉。
    await store.saveExecution(execRecord('exec-good', oldStarted))
    const monthDir = join(dir, 'execs', utcMonth(new Date(oldStarted)))
    await ensureDir(monthDir)
    await writeFile(join(monthDir, 'exec-corrupt.json'), '{ broken json', 'utf8')

    const result = await store.pruneExecutions(30, new Date('2026-12-03T12:00:00.000Z'))
    assert.ok(result.failures >= 1, '损坏记录读取失败应计入 failures')
    assert.equal(result.execs, 1, '损坏记录没挡住其余超期记录的清理')
    assert.equal(await pathExists(join(monthDir, 'exec-corrupt.json')), true, '损坏记录保留原位')
    ok('清理容错：单文件失败只计数并继续，不中断整轮清理')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 7. 裁剪与写入并发：绝不丢修订流水 --------------------------------------

{
  // 曾经的缺陷：pruneRevisions 不加锁，「读全文 → 过滤 → 重写」与 write 的「追加一行」
  // 交错时，重写会用旧内容覆盖掉刚追加的行。写入方已拿到 revision N 并当成功返回，
  // 审计流水却永远缺这一条，且不会自愈。这里把「裁剪进行中插入写入」固化成用例。
  const dir = await tempDir('prune-race')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const nk = 'race-key'
    const { keyDir } = layout(dir, nk)

    // 先攒 10 个真实修订（走 writeFact，值递增 → 指纹不同）。
    const written: number[] = []
    for (let i = 1; i <= 10; i += 1) {
      written.push((await store.writeFact(seedFact(nk, i))).revision)
    }
    assert.equal(written[9], 10, '前置数据：应已产生 10 个修订')

    // 手工补一批「归档已删」的旧流水行：裁剪只有真的走到过滤分支，
    // 才会去 await alive()，本轮用例才能在裁剪的临界区里插入并发写入。
    const revFile = join(keyDir, 'revisions.ndjson')
    const legacy = Array.from({ length: 20 }, (_, i) => JSON.stringify({
      revision: 100 + i, factId: `legacy-${i}`, at: '2026-01-01T00:00:00.000Z', archiveId: 'gone/2026-01-01/x',
    }))
    await writeFile(revFile, `${(await readFile(revFile, 'utf8')).trimEnd()}\n${legacy.join('\n')}\n`, 'utf8')

    // 并发执行裁剪与写入。裁剪的 alive 回调在此期间插入一次写入，
    // 模拟「采集正在写这个键、清理正在裁这个键」的最坏交错。
    // 两次写入的值必须不同，否则指纹相同会被幂等吞掉，测不出并发。
    // 精确构造交错点：裁剪在「读完旧内容、过滤完」之后会 await alive()。
    // 这里让 alive 挂起一小段真实时间，同时把两次写入发出去：
    //   - 有锁的实现：写入排队等锁，裁剪写完再写，互不干扰（期望结果）；
    //   - 没锁的实现：写入直接落盘，裁剪随后用旧内容重写，新行被覆盖（缺陷）。
    // 用一个「已经发出但未等待」的写入 + 真实延时制造这段窗口，不做人为等待裁剪。
    let injected = false
    const writes: Promise<{ revision: number }>[] = []
    const pruneTask = store.pruneRevisions(undefined, async () => {
      if (!injected) {
        injected = true
        // 发出两次写入后立刻让出事件循环，给它们真实的执行机会
        writes.push(store.writeFact(seedFact(nk, 99)))
        writes.push(store.writeFact(seedFact(nk, 100)))
        await new Promise(resolve => setImmediate(resolve))
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      return false // 所有归档都当作已过期
    })
    await pruneTask
    const completed = await Promise.all(writes)
    assert.equal(completed.length, 2, '两次并发写入都应完成')
    const r1 = completed[0].revision
    const r2 = completed[1].revision
    const current = JSON.parse(await readFile(join(keyDir, 'current.json'), 'utf8')) as { revision: number }

    const raw = await readFile(revFile, 'utf8')
    const revisions = raw.split('\n').filter(line => line.trim() !== '')
      .map(line => (JSON.parse(line) as { revision: number }).revision)

    // 两次写入的先后不固定（谁先拿到锁谁先写），只要求：都成功、revision 不同、
    // 且指针指向的就是较大那一个（最后落库的）。
    assert.notEqual(r1, r2, '两次写入应产生不同的 revision')
    const last = Math.max(r1, r2)
    assert.equal(current.revision, last, '指针应指向最后落库的那次写入')
    // 裁剪必须真的发生过：20 条旧流水行全部指向已删归档，应当被裁掉。
    assert.ok(!revisions.some(r => r >= 100), '归档已删的旧流水行应被裁剪')
    // 并发期间写入的两个 revision 都必须在流水里，一条都不能被裁剪覆盖掉。
    assert.ok(revisions.includes(r1), '并发写入的中间修订不能被裁剪覆盖丢失')
    assert.ok(revisions.includes(r2), '并发写入的最新修订不能被裁剪覆盖丢失')
    ok('裁剪与写入并发：共用同一把键锁，并发写入的流水行一条不丢')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

console.log(`\n${passed} growth boundary checks passed.`)
