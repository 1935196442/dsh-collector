/**
 * 第三步回归测试：性能与结构优化的正确性保障。
 *
 * 这三项都是「快」的优化，但提速不能换来行为变化，所以逐项验证：
 * 1. writeFact 并行写：事实文件 / current.json / revisions.ndjson 三者必须一致，
 *    且并发压测下 revision 不重号。目录缓存不能在 reset 后误判「目录已存在」。
 * 2. 归档索引：写入自动入索引、列表与扫目录结果一致、清理后索引不留死条目、索引损坏能重建。
 * 3. 报告类型抽离：report.ts 的纯函数行为与抽离前一致（健康度分级、缺口提示、错误归类）。
 *
 * 只跑本地临时目录，不发网络请求。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTRACT_VERSION, PARSER_VERSION, type ArchiveMeta, type Category } from '../src/core/contract.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { FileStore } from '../src/core/store.ts'
import { classifyError, gapHint, healthOf } from '../src/core/report.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function tempDir(tag: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `collector-${tag}-`))
}

let seq = 0
function makeFact(store: FileStore, key: string, fields: Record<string, unknown>, category: Category = 'news') {
  seq += 1
  const input = normalizeFact(
    { naturalKey: key, observedAt: '2026-11-30T00:00:00.000Z', fields },
    { sourceId: 's1', category, collectedAt: '2026-11-30T00:00:00.000Z', archiveId: `arch-${seq}` },
  )
  return store.writeFact({ ...input, quality: { status: 'ok', rules: [] } })
}

function archiveMeta(archiveId: string, sourceId: string, category: Category, fetchedAt: string, bytes = 100): ArchiveMeta {
  return {
    archiveId,
    sourceId,
    category,
    fetchedAt,
    request: { method: 'GET', url: `https://example.invalid/${archiveId}` },
    bytes,
    sha256: '0'.repeat(64),
    parserVersion: PARSER_VERSION,
    contractVersion: CONTRACT_VERSION,
  }
}

// ---------------------------------------------------------------------------
// 1. writeFact 并行写的一致性
// ---------------------------------------------------------------------------

{
  const dir = await tempDir('p2-write')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    const result = await makeFact(store, 'k-1', { v: 1 })
    assert.equal(result.inserted, true)
    assert.equal(result.revision, 1)

    // 三个文件必须都存在，且内容互相指向。
    const keyHashPrefix = result.factId.slice(0, 16)
    const shard = result.factId.slice(0, 2)
    const factFile = join(dir, 'facts', 'news', shard, `${result.factId}.json`)
    const factBody = JSON.parse(await readFile(factFile, 'utf8'))
    assert.equal(factBody.factId, result.factId, '事实文件的 factId 必须与返回值一致')
    assert.equal(factBody.revision, 1)

    // current.json 指针必须指向刚写入的事实。
    let currentPath = ''
    const { readdir } = await import('node:fs/promises')
    for (const shardDir of await readdir(join(dir, 'keys', 'news'))) {
      for (const keyDir of await readdir(join(dir, 'keys', 'news', shardDir))) {
        if (keyDir.startsWith(keyHashPrefix)) currentPath = join(dir, 'keys', 'news', shardDir, keyDir, 'current.json')
      }
    }
    assert.ok(currentPath, '应当能找到 current.json')
    const pointer = JSON.parse(await readFile(currentPath, 'utf8'))
    assert.equal(pointer.factId, result.factId, '指针必须指向同一事实')
    assert.equal(pointer.revision, 1)

    // revisions.ndjson 必须也有一行（并行写不能漏掉它）。
    const ndjson = await readFile(join(currentPath, '..', 'revisions.ndjson'), 'utf8')
    const lines = ndjson.trim().split('\n')
    assert.equal(lines.length, 1, 'revisions.ndjson 应有一行')
    assert.equal(JSON.parse(lines[0]).factId, result.factId)
    ok('并行写：事实文件 / current.json 指针 / revisions.ndjson 三者一致')

    // 同指纹重复写：不新增 revision，且不会多写 ndjson 行。
    const again = await makeFact(store, 'k-1', { v: 1 })
    assert.equal(again.inserted, false)
    assert.equal(again.revision, 1)
    const ndjsonAfter = await readFile(join(currentPath, '..', 'revisions.ndjson'), 'utf8')
    assert.equal(ndjsonAfter.trim().split('\n').length, 1, '幂等写入不应追加 ndjson 行')
    ok('并行写：同指纹幂等，不新增 revision 也不多写日志行')

    // 内容变化：追加 revision 2，旧文件保留。
    const changed = await makeFact(store, 'k-1', { v: 2 })
    assert.equal(changed.inserted, true)
    assert.equal(changed.revision, 2)
    assert.ok(await readFile(factFile, 'utf8'), '旧 revision 文件必须保留')
    ok('并行写：内容变化追加新 revision，旧文件保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// 并发压测：同一自然键 20 个并发写，revision 必须是 1..20 不重号。
{
  const dir = await tempDir('p2-conc')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => makeFact(store, 'same-key', { v: i })),
    )
    const revisions = results.map(item => item.revision).sort((a, b) => a - b)
    assert.deepEqual(revisions, Array.from({ length: 20 }, (_, i) => i + 1), 'revision 必须是 1..20 连续不重号')
    const insertedCount = results.filter(item => item.inserted).length
    assert.equal(insertedCount, 20, '20 个不同指纹都应判为新增')
    ok('并行写：同键 20 并发，revision 连续 1–20 无重号、无丢失')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// 目录缓存：reset 之后必须能重新建目录（缓存不能误判「已存在」）。
{
  const dir = await tempDir('p2-reset')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    await makeFact(store, 'before-reset', { v: 1 })
    await store.reset()
    // reset 删掉了整个数据目录。若目录缓存没清，这里会跳过 mkdir 直接写文件 → ENOENT。
    const after = await makeFact(store, 'after-reset', { v: 1 })
    assert.equal(after.inserted, true)
    assert.equal(after.revision, 1)
    const count = await store.factCount()
    assert.equal(count, 1, 'reset 后只剩新写的那条')
    ok('目录缓存：reset 后缓存作废，重新建目录成功（不会误判已存在）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 2. 归档索引
// ---------------------------------------------------------------------------

{
  const dir = await tempDir('p2-idx')
  try {
    const store = new FileStore({ root: dir })
    await store.init()

    const ids = ['2026/11/28/a', '2026/11/29/b', '2026/11/30/c']
    const times = ['2026-11-28T10:00:00.000Z', '2026-11-29T10:00:00.000Z', '2026-11-30T10:00:00.000Z']
    for (let i = 0; i < ids.length; i += 1) {
      await store.saveArchive(archiveMeta(ids[i], 's1', 'news', times[i]), Buffer.from(`body-${i}`))
    }

    // 索引文件应存在且含三条。
    const indexRaw = await readFile(join(dir, 'archives', 'index.ndjson'), 'utf8')
    const indexLines = indexRaw.trim().split('\n')
    assert.equal(indexLines.length, 3, '三次归档应产生三行索引')
    ok('归档索引：每次 saveArchive 追加一行索引')

    // 列表按 fetchedAt 倒序，且与扫目录结果一致。
    const listed = await store.listArchives(10)
    assert.deepEqual(listed.map(item => item.archiveId), ['2026/11/30/c', '2026/11/29/b', '2026/11/28/a'])
    const scanned = await store.scanArchives(10)
    assert.deepEqual(
      listed.map(item => item.archiveId),
      scanned.map(item => item.archiveId),
      '索引路径与扫目录路径的排序结果必须一致',
    )
    ok('归档索引：列表按时间倒序，与扫目录结果一致')

    // 按来源过滤。
    const other = await store.saveArchive(archiveMeta('2026/11/30/d', 's2', 'market', '2026-11-30T12:00:00.000Z'), Buffer.from('d'))
    assert.equal(other.deduped, false)
    const onlyS1 = await store.listArchives(10, 's1')
    assert.equal(onlyS1.length, 3, 's1 应有 3 条')
    const onlyS2 = await store.listArchives(10, 's2')
    assert.equal(onlyS2.length, 1, 's2 应有 1 条')
    ok('归档索引：按来源过滤正确')

    // 体积统计走索引，不逐个 stat。
    const usage = await store.archiveUsage()
    assert.equal(usage.bytes, 400, '四个归档各 100 字节')
    ok('归档索引：archiveUsage 由索引汇总体积（4 × 100 = 400）')

    // 删除一条后，列表里不应再出现（残留索引条目要被剔除）。
    const { rm: rmFile } = await import('node:fs/promises')
    const paths = store.archivePaths('2026/11/29/b')
    await rmFile(paths.body, { force: true })
    await rmFile(paths.meta, { force: true })
    const afterDelete = await store.listArchives(10)
    assert.ok(!afterDelete.some(item => item.archiveId === '2026/11/29/b'), '已删文件的归档不应出现在列表里')
    ok('归档索引：磁盘上已删除的归档会被剔除，不返回幽灵条目')

    // 索引损坏（半行 JSON）：不能整体崩，其余条目照常可用。
    const indexPath = join(dir, 'archives', 'index.ndjson')
    const good = await readFile(indexPath, 'utf8')
    await writeFile(indexPath, `{"id":"broken-half\n${good}`, 'utf8')
    const afterCorrupt = await store.listArchives(10)
    assert.ok(afterCorrupt.length >= 2, `半行损坏不应拖垮整个索引（实际 ${afterCorrupt.length} 条）`)
    ok('归档索引：半行损坏（进程被杀）跳过该行，其余条目照常可用')

    // 重建索引：从 meta.json 恢复，行数与实际一致。
    const rebuilt = await store.rebuildArchiveIndex()
    assert.equal(rebuilt, 3, '重建后应恢复 3 个仍存在的归档')
    const afterRebuild = await store.listArchives(10)
    assert.equal(afterRebuild.length, 3)
    ok('归档索引：rebuildArchiveIndex 能从 meta.json 完整重建')

    // 索引不存在时（老数据目录）回退扫目录。
    await rmFile(indexPath, { force: true })
    const fallback = await store.listArchives(10)
    assert.equal(fallback.length, 3, '索引缺失时应回退扫目录')
    ok('归档索引：索引缺失时回退扫目录（兼容老数据目录）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// 清理后索引自动压缩：残留条目不应无限增长。
{
  const dir = await tempDir('p2-prune')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    for (let i = 0; i < 6; i += 1) {
      const day = String(i + 20).padStart(2, '0')
      await store.saveArchive(
        archiveMeta(`2026/10/${day}/x`, 's1', 'news', `2026-10-${day}T00:00:00.000Z`),
        Buffer.from('x'),
      )
    }
    // 只留 1 个新的，其余 5 个过期。
    await store.saveArchive(archiveMeta('2026/11/30/new', 's1', 'news', '2026-11-30T00:00:00.000Z'), Buffer.from('n'))
    const removed = await store.pruneArchives(30, new Date('2026-12-01T00:00:00.000Z'))
    assert.equal(removed, 6, '6 个 10 月的都超 30 天')
    const left = await store.listArchives(10)
    assert.equal(left.length, 1, '只剩 11/30 那个')
    assert.equal(left[0].archiveId, '2026/11/30/new')
    // 压缩后索引行数应回到 1，而不是残留 6 行死条目。
    const indexRaw = await readFile(join(dir, 'archives', 'index.ndjson'), 'utf8')
    const lines = indexRaw.trim().split('\n').filter(line => line !== '')
    assert.equal(lines.length, 1, `索引应已被压缩到 1 行，实际 ${lines.length} 行`)
    ok('归档索引：清理后自动压缩索引，死条目不会无限累积')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 3. report.ts 纯函数（抽离后行为不变）
// ---------------------------------------------------------------------------

function state(failures: number, latest?: string) {
  return {
    sourceId: 's1', category: 'news' as Category,
    lastAttemptAt: '2026-11-30T00:00:00.000Z',
    consecutiveFailures: failures,
    latestObservedAt: latest,
    updatedAt: '2026-11-30T00:00:00.000Z',
  }
}

// 暂停优先于一切。
assert.equal(healthOf(state(0), false, true), 'paused', '采集总开关关闭 → paused')
assert.equal(healthOf(state(0), true, false), 'paused', '单个来源关闭 → paused')
assert.equal(healthOf(undefined, true, true), 'unknown', '无状态记录 → unknown')
assert.equal(healthOf(state(0), true, true), 'ok', '0 次失败 → ok')
assert.equal(healthOf(state(1), true, true), 'degraded', '1 次失败 → degraded')
assert.equal(healthOf(state(2), true, true), 'degraded', '2 次失败 → degraded')
assert.equal(healthOf(state(3), true, true), 'failing', '3 次失败 → failing')
assert.equal(healthOf(state(99), true, true), 'failing', '99 次失败 → failing')
ok('report 纯函数：健康度分级 8 种情形与抽离前一致')

const srcWithExpected = { id: 's1', label: 'L', category: 'news', kind: 'http-json', enabled: true, expectedIntervalMinutes: 60, qualityRules: [] } as never
const srcNoExpected = { id: 's1', label: 'L', category: 'news', kind: 'http-json', enabled: true, qualityRules: [] } as never
assert.equal(gapHint(srcWithExpected, undefined, true), '尚无已观测数据')
assert.equal(gapHint({ ...(srcWithExpected as object), enabled: false } as never, state(0, '2026-11-30'), true), undefined)
assert.equal(gapHint(srcWithExpected, state(0), false), undefined, '采集暂停时不提示缺口')
assert.equal(gapHint(srcNoExpected, state(0, '2026-11-30T00:00:00.000Z'), true), undefined, '未声明预期节奏不提示')
// 刚观测过 → 不提示。
assert.equal(gapHint(srcWithExpected, state(0, new Date().toISOString()), true), undefined)
// 超过 3 倍节奏 → 提示（用 7 天前的时间保证跨时区都成立）。
const oldIso = new Date(Date.now() - 7 * 86_400_000).toISOString()
const hint = gapHint(srcWithExpected, state(0, oldIso), true)
assert.ok(hint && hint.includes('超过预期节奏'), `应提示缺口，实际：${hint}`)
ok('report 纯函数：缺口提示 6 种情形与抽离前一致')

const cases: Array<[string, string]> = [
  ['请求超时 30000ms', 'TIMEOUT'],
  ['fetch timeout', 'TIMEOUT'],
  ['任务已取消', 'CANCELLED'],
  ['归档写入失败', 'ARCHIVE_FAILED'],
  ['凭据 X 未配置', 'CREDENTIAL_MISSING'],
  ['来源返回 503', 'HTTP_STATUS'],
  ['网络错误 ECONNRESET', 'NETWORK'],
  ['响应不是合法 JSON', 'PARSE_FAILED'],
  ['自然键缺失', 'PARSE_FAILED'],
  ['字段 close 不是数值：true', 'PARSE_FAILED'],
  ['某种没见过的错误', 'UNKNOWN'],
]
for (const [message, expected] of cases) {
  assert.equal(classifyError(message), expected, `${message} → ${expected}`)
}
ok('report 纯函数：错误归类 11 种情形与抽离前一致')

// 抽离后 collector.ts 仍能从原路径导入这些类型（重新导出有效）。
{
  const mod = await import('../src/core/collector.ts')
  assert.ok(typeof mod.CollectorEngine === 'function', 'collector.ts 仍导出 CollectorEngine')
  ok('report 抽离：collector.ts 重新导出报告类型，既有引用不受影响')
}

console.log(`\n${passed} regression checks passed.`)
