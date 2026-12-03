/**
 * 存储分层回归：FileStore 拆成 store/ 五个模块后，装配层不能丢东西。
 *
 * 拆分本身是纯搬迁，但「纯搬迁」最容易在两个地方悄悄出错：
 * 1. 某个方法在搬家时把参数默认值弄丢了（比如 pruneArchives 的 now 参数）；
 * 2. 某个子仓的遍历深度写小了，导致深层文件被静默漏数
 *    （旧实现是无限递归，util 的 listFiles 默认只走 4 层）。
 *
 * 这两类错误都不会让编译失败，也不会让任何一条既有用例变红 —— 只会让统计数字
 * 悄悄变小、清理时刻判断悄悄变。所以单独钉一遍。
 *
 * 只跑本地临时目录，不发网络请求。
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ArchiveMeta, Category, ExecutionRecord, SourceState } from '../src/core/contract.ts'
import { CONTRACT_VERSION } from '../src/core/contract.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { FileStore } from '../src/core/store.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function tempDir(tag: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `collector-store-${tag}-`))
}

function seed(category: Category, key: string, value: number) {
  return normalizeFact(
    { naturalKey: key, fields: { value }, observedAt: '2026-11-30T00:00:00.000Z' },
    { sourceId: 's1', category, collectedAt: '2026-11-30T00:00:00.000Z', archiveId: 's1/2026-11-30/a' },
  )
}

function archiveMeta(archiveId: string, fetchedAt: string, category: Category = 'market'): ArchiveMeta {
  return {
    archiveId,
    sourceId: archiveId.split('/')[0],
    category,
    fetchedAt,
    request: { method: 'GET', url: 'https://example.com' },
    bytes: 100,
    sha256: 'x',
    parserVersion: 'test',
    contractVersion: CONTRACT_VERSION,
  }
}

// ---- 1. 遍历深度 -----------------------------------------------------------

{
  const dir = await tempDir('depth')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    // 各子仓的遍历深度是按目录层数硬编码的常量（见 store/*.ts 顶部的 SCAN_DEPTH）。
    // 实测：keys 树是 3 层目录 + 1 个文件，depth 3 才刚好走完；depth 2 会返回 0 个文件。
    // 也就是说深度常量写小 1 就会静默漏数，而不会报错 —— 这正是要钉死的点。
    let written = 0
    for (let i = 0; i < 5; i += 1) {
      await store.writeFact(seed('market', `k${i}`, i))
      written += 1
    }
    assert.equal(await store.revisionCount(), written, 'revisionCount 必须数到全部事实文件')
    assert.equal(await store.factCount('market'), written, 'factCount 按类别同样要数全')
    assert.equal(await store.factCount(), written, 'factCount 不带类别时数全库')

    // diskUsage 要扫全库（archives / execs / facts / keys / rejects / state），是最深的那个。
    const usage = await store.diskUsage()
    assert.ok(usage.files >= written * 3, `diskUsage 至少应看到 3 文件/事实，实际 ${usage.files}`)
    assert.ok(usage.bytes > 0, 'diskUsage 字节数应大于 0')
    ok('存储分层：各子仓遍历深度足以覆盖真实目录层级（计数与用量准确）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 2. 子仓参数默认值 ------------------------------------------------------

{
  const dir = await tempDir('defaults')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    // listArchives 的 limit 默认 50、getExecution/listExecutions 的 limit 默认 20、
    // pruneArchives 的 now 默认当前时间 —— 搬家时最容易被漏掉的三个。
    assert.deepEqual(await store.listArchives(), [], '空库 listArchives 默认参数应返回空数组')
    assert.deepEqual(await store.listExecutions(), [], '空库 listExecutions 默认参数应返回空数组')
    assert.equal(await store.pruneArchives(90), 0, '空库 pruneArchives 默认 now 应正常返回 0')

    // pruneArchives 显式传 now：2026-11-30 的归档在「2027 年看」应被按 1 天保留期删掉。
    await store.saveArchive(archiveMeta('s1/2026-11-30/a', '2026-11-30T00:00:00.000Z'), Buffer.from('a'))
    assert.equal(await store.listArchives(10).then(items => items.length), 1)
    const pruned = await store.pruneArchives(1, new Date('2027-01-01T00:00:00.000Z'))
    assert.equal(pruned, 1, '显式 now 必须真正参与截止时间计算，不能被默认值覆盖')
    assert.equal((await store.listArchives(10)).length, 0, '清理后不应再列出该归档')
    ok('存储分层：各方法默认参数（limit / now）在搬迁后仍然生效')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 3. 五个子仓互不干扰 ----------------------------------------------------

{
  const dir = await tempDir('coexist')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    await store.writeFact(seed('news', 'n1', 1))
    await store.saveArchive(archiveMeta('s1/2026-11-30/a', '2026-11-30T00:00:00.000Z', 'news'), Buffer.from('a'))
    await store.appendRejects('exec-x', [{ reason: 'bad' }])
    const state: SourceState = {
      sourceId: 's1', category: 'news', consecutiveFailures: 0, updatedAt: '2026-11-30T00:00:00.000Z',
    }
    await store.writeSourceState(state)
    const exec: ExecutionRecord = {
      execId: 'exec-x',
      trigger: 'manual',
      status: 'success',
      request: { sourceIds: ['s1'] },
      startedAt: '2026-11-30T00:00:00.000Z',
      counts: { fetched: 1, parsed: 1, written: 1, failed: 0, rejected: 0, suspicious: 0, archived: 1 },
      sources: [],
      errors: [],
      software: { pluginVersion: '2.0.0', contractVersion: CONTRACT_VERSION, parserVersion: '2.0.0' },
    }
    await store.saveExecution(exec)

    // 五块数据落在五个目录，任何一个子仓的路径写错都会在这里暴露。
    assert.equal(await store.factCount('news'), 1, '事实仓可用')
    assert.equal((await store.readArchive('s1/2026-11-30/a')).body.toString(), 'a', '归档仓可用')
    assert.equal((await store.listExecutions()).length, 1, '执行记录仓可用')
    assert.equal((await store.getExecution('exec-x'))?.execId, 'exec-x', '按 id 取执行记录可用')
    assert.equal((await store.readSourceState('s1'))?.sourceId, 's1', '来源状态仓可用')

    // 清空后五个子仓必须一起归零（reset 走的是同一个 root）。
    await store.reset()
    assert.equal(await store.factCount(), 0, 'reset 后事实应清空')
    assert.equal((await store.listArchives()).length, 0, 'reset 后归档应清空')
    assert.equal((await store.listExecutions()).length, 0, 'reset 后执行记录应清空')
    assert.equal(await store.readSourceState('s1'), undefined, 'reset 后来源状态应清空')
    ok('存储分层：五个子仓各就各位，reset 统一清空')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 4. reset 后目录缓存确实作废 --------------------------------------------

{
  const dir = await tempDir('resetcache')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await store.writeFact(seed('market', 'k1', 1))

    // 手工删掉整棵目录但不走 reset —— 模拟外部把数据目录清空。
    await rm(dir, { recursive: true, force: true })
    // 此时 ensureDir 的进程内缓存仍认为目录存在；不 reset 的话下一次写会跳过 mkdir。
    // reset 会先 removeTree（已不存在，force 忽略）再 clearDirCache + init。
    await store.reset()
    await store.writeFact(seed('market', 'k2', 2))
    assert.equal(await store.factCount(), 1, 'reset 后重建目录并写入应成功')
    ok('存储分层：reset 作废目录缓存并在外部删目录后仍可恢复')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 5. 事实写入代数由装配层正确透出 ----------------------------------------

{
  const dir = await tempDir('epoch')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const start = store.factVersion

    await store.writeFact(seed('market', 'k1', 1))
    assert.ok(store.factVersion > start, '写入后 factVersion 必须前进，否则查询缓存永远不失效')

    const afterWrite = store.factVersion
    await store.writeFact(seed('market', 'k1', 1))
    assert.equal(store.factVersion, afterWrite, '幂等写（指纹不变）不应推进代数，否则缓存白失效')

    await store.reset()
    assert.ok(store.factVersion > afterWrite, 'reset 也必须推进代数，页面不能看到已删数据')
    ok('存储分层：factVersion 由装配层透出，写入/reset 语义与拆分前一致')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 6. 索引有效性：修订不应把索引判成 stale ------------------------------

{
  const dir = await tempDir('stale')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    // 同一个自然键写三次 → 3 个事实文件，但只有 1 个自然键。
    // 旧实现拿「索引键数(1)」比「事实文件数(3)」，恒判 stale，每次查询都重建 + 扫全库。
    await store.writeFact(seed('market', 'k1', 1))
    await store.writeFact(seed('market', 'k1', 2))
    await store.writeFact(seed('market', 'k1', 3))
    await store.writeFact(seed('market', 'k2', 9))

    assert.equal(await store.revisionCount(), 4, '4 个事实文件（k1 三个修订 + k2 一个）')
    assert.equal(await store.keyCount(), 2, '只有 2 个自然键')

    const outcome = await store.loadFactIndex(await store.keyCount())
    assert.equal(outcome.kind, 'ok', `有修订时索引仍须可用，实际 ${outcome.kind}（${'detail' in outcome ? outcome.detail : ''}）`)
    if (outcome.kind === 'ok') {
      assert.equal(outcome.entries.length, 2, '去重后应只剩每个键的最新 revision')
      const k1 = outcome.entries.find(entry => entry.nk === 'k1')
      assert.equal(k1?.rev, 3, 'k1 必须取到第 3 版')
    }

    // 反方向不能放过：磁盘上多了一个键、索引没跟上 → 必须判 stale。
    // 正常写入会同步追加索引，所以这里模拟「索引追加失败」的现场：
    // 先重建一次把索引拉齐，再直接把索引文件覆盖成只含 k1/k2 的旧内容。
    await store.rebuildFactIndex()
    await store.writeFact(seed('market', 'k3', 1))
    const indexPath = join(dir, 'facts', 'index.ndjson')
    const kept = (await readFile(indexPath, 'utf8'))
      .split('\n')
      .filter(line => line.trim() !== '' && !line.includes('"k3"'))
    await writeFile(indexPath, `${kept.join('\n')}\n`, 'utf8')
    const stale = await store.loadFactIndex(await store.keyCount())
    assert.equal(stale.kind, 'stale', '索引落后于磁盘时必须判 stale，宁可慢也不能漏数据')

    ok('存储分层：索引有效性按自然键数判定——有修订不失真，真落后仍会被抓到')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 7. 写入顺序：指针永不指向不存在的事实文件 ----------------------------

{
  const dir = await tempDir('order')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    // 并发写同一批键，随后逐个走 latest()：只要写入顺序错（指针先换、事实后落），
    // 必然能抓到「指针存在但指向的文件读不到」的情况。
    const keys = Array.from({ length: 12 }, (_, i) => `ord${i}`)
    await Promise.all(keys.flatMap(key => [1, 2, 3].map(rev => store.writeFact(seed('market', key, rev)))))

    for (const key of keys) {
      const latest = await store.latestFact('market', key)
      assert.ok(latest, `键 ${key} 的指针必须指向一个真实存在的事实文件`)
      assert.equal(latest?.revision, 3, `键 ${key} 应停在最后一版`)
    }
    assert.equal(await store.factCount('market'), keys.length * 3, '每个键 3 个修订文件都应落盘')

    ok('存储分层：事实→指针→日志顺序写入，指针永远指向已落盘的事实文件')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

console.log(`\n${passed} store layering checks passed.`)
