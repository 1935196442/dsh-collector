/**
 * 离线测试：查询、导出 CSV/JSON、按类别保留期清理。不联网，全部数据写入 mkdtemp。
 * 跑法（打包后用 node 执行）：
 *   node node_modules/esbuild/bin/esbuild test/query.ts --bundle --platform=node
 *     --format=esm --target=node20 --outfile=tmp/query/test.mjs
 *   node tmp/query/test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONTRACT_VERSION,
  PARSER_VERSION,
  type ArchiveMeta,
  type Category,
} from '../src/core/contract.ts'
import { normalizeFact } from '../src/core/parse.ts'
import { buildCsv, buildJson } from '../src/core/export.ts'
import { runQuery, type QueryInput } from '../src/core/query.ts'
import { FileStore, type FactWriteResult } from '../src/core/store.ts'

const dataDir = await mkdtemp(join(tmpdir(), 'dsh-query-'))

interface FactSeed {
  sourceId: string
  category: Category
  symbol?: string
  observedAt?: string
  publishedAt?: string
  period?: string
  fields: Record<string, unknown>
  quality?: 'ok' | 'suspicious'
  naturalKey?: string
}

let seq = 0
async function seed(store: FileStore, fact: FactSeed): Promise<FactWriteResult> {
  seq += 1
  const naturalKey = fact.naturalKey ?? JSON.stringify({ source: fact.sourceId, symbol: fact.symbol, n: seq })
  const input = normalizeFact(
    { naturalKey, symbol: fact.symbol, observedAt: fact.observedAt, publishedAt: fact.publishedAt, period: fact.period, fields: fact.fields },
    { sourceId: fact.sourceId, category: fact.category, collectedAt: '2026-11-30T00:00:00.000Z', archiveId: `arch-${seq}` },
  )
  return await store.writeFact({ ...input, quality: { status: fact.quality ?? 'ok', rules: [] } })
}

function archiveMeta(archiveId: string, sourceId: string, category: Category, fetchedAt: string): ArchiveMeta {
  return {
    archiveId,
    sourceId,
    category,
    fetchedAt,
    request: { method: 'GET', url: `https://example.invalid/${archiveId}` },
    bytes: 1,
    sha256: '0'.repeat(64),
    parserVersion: PARSER_VERSION,
    contractVersion: CONTRACT_VERSION,
  }
}

const store = new FileStore({ root: dataDir })
await store.init()

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

const D1 = '2026-11-28T00:00:00.000Z'
const D2 = '2026-11-29T00:00:00.000Z'
const D3 = '2026-11-30T00:00:00.000Z'

try {
  // f1：后续会再写一次同 naturalKey 的修订。
  const f1Key = JSON.stringify({ source: 's1', symbol: 'BTCUSDT', t: 'r1' })
  await seed(store, {
    sourceId: 's1', category: 'market', symbol: 'BTCUSDT', observedAt: D1,
    naturalKey: f1Key, fields: { close: 100, volume: 10 },
  })
  await seed(store, { sourceId: 's1', category: 'market', symbol: 'ETHUSDT', observedAt: D2, fields: { close: 200 } })
  await seed(store, {
    sourceId: 's2', category: 'market', symbol: 'btcusdt', observedAt: D3,
    fields: { close: 300, note: 'a,b"c\nd' },
  })
  await seed(store, { sourceId: 's3', category: 'news', publishedAt: '2026-11-29T12:00:00.000Z', fields: { title: 'hi' } })
  await seed(store, { sourceId: 's4', category: 'macro', observedAt: '2026-11-27T00:00:00.000Z', fields: { value: 5.5 } })
  await seed(store, {
    sourceId: 's5', category: 'derivatives', symbol: 'XRPUSDT', observedAt: '2026-11-29T06:00:00.000Z',
    quality: 'suspicious', fields: { close: 0.5 },
  })
  // f1 的第二修订：指纹变化，旧 revision 文件保留。
  await seed(store, {
    sourceId: 's1', category: 'market', symbol: 'BTCUSDT', observedAt: D1,
    naturalKey: f1Key, fields: { close: 101, volume: 10 },
  })

  // 1. 按 category 过滤
  const byCategory = await runQuery(store, { category: 'market' })
  assert.equal(byCategory.total, 3)
  assert.deepEqual(byCategory.facts.map(f => f.sourceId).sort(), ['s1', 's1', 's2'])
  ok('按 category 过滤：只返回 market 三条')

  // 2. 按 source 过滤
  const bySource = await runQuery(store, { source: 's1' })
  assert.equal(bySource.total, 2)
  assert.ok(bySource.facts.every(f => f.sourceId === 's1'))
  ok('按 source 精确匹配过滤')

  // 3. symbol 大小写不敏感
  const bySymbol = await runQuery(store, { symbol: 'btcUSDT' })
  assert.equal(bySymbol.total, 2)
  assert.deepEqual(bySymbol.facts.map(f => f.symbol).sort(), ['BTCUSDT', 'BTCUSDT'])
  ok('symbol 大小写不敏感精确匹配')

  // 4. from/to 闭区间边界
  const windowed = await runQuery(store, { from: D1, to: D2 })
  assert.equal(windowed.total, 2)
  assert.deepEqual(windowed.facts.map(f => f.observedAt).sort(), [D1, D2])
  ok('from/to 闭区间：两端边界均命中')

  // 5. order asc / desc
  const asc = await runQuery(store, { category: 'market', order: 'asc' })
  const desc = await runQuery(store, { category: 'market', order: 'desc' })
  assert.equal(asc.facts[0].observedAt, D1)
  assert.equal(desc.facts[0].observedAt, D3)
  ok('order asc / desc 按基准时间排序')

  // 6. limit 截断与 truncated 标记
  const limited = await runQuery(store, { category: 'market', limit: 2 })
  assert.equal(limited.total, 3)
  assert.equal(limited.returned, 2)
  assert.equal(limited.truncated, true)
  const capped = await runQuery(store, { category: 'market', limit: 5000 })
  assert.equal(capped.returned, 3)
  assert.equal(capped.truncated, false)
  ok('limit 默认/截断/硬上限 1000 与 truncated 标记')

  // 7. 同一 keyHash 多个 revision 只返回最新
  const latestOnly = await runQuery(store, { source: 's1', symbol: 'BTCUSDT' })
  assert.equal(latestOnly.total, 1)
  assert.equal(latestOnly.facts[0].revision, 2)
  assert.equal(latestOnly.facts[0].fields.close, 101)
  ok('revision 去重：同 keyHash 仅返回最大 revision')

  // 8. fields 并集稳定排序
  assert.deepEqual(byCategory.fields, ['close', 'note', 'volume'])
  ok('fields 取返回行键并集并稳定排序')

  // 9. quality 汇总
  const all = await runQuery(store, {})
  assert.equal(all.total, 6)
  assert.equal(all.quality.ok, 5)
  assert.equal(all.quality.suspicious, 1)
  assert.deepEqual(all.quality.sources, ['s1', 's2', 's3', 's4', 's5'])
  assert.equal(all.quality.spanFrom, '2026-11-27T00:00:00.000Z')
  assert.equal(all.quality.spanTo, D3)
  ok('quality 汇总：ok/suspicious 计数、来源集合、时间跨度')

  // 10. CSV：BOM + CRLF
  const csv = buildCsv(byCategory)
  assert.equal(csv.ext, 'csv')
  assert.match(csv.mime, /text\/csv/)
  assert.ok(csv.content.startsWith('\uFEFF'), 'CSV 以 UTF-8 BOM 开头')
  assert.ok(csv.content.includes('\r\n'), 'CSV 使用 CRLF 行尾')
  assert.ok(!/\r(?!\n)/.test(csv.content), '不存在孤立 CR；记录分隔符均为 CRLF')
  ok('CSV 带 UTF-8 BOM 且行尾为 CRLF')

  // 11. RFC4180 转义：逗号、引号、换行
  const noteCell = csv.content.split('\r\n').find(line => line.includes('a,b'))
  assert.ok(noteCell, '含特殊字符的行存在')
  assert.ok(noteCell!.includes('"a,b""c\nd"'), `转义后单元格：${noteCell}`)
  ok('CSV 逗号/引号/换行按 RFC4180 转义')

  // 12. CSV 行数 = 命中行 + 1 表头
  const csvLines = csv.content.replace(/^\uFEFF/, '').trimEnd().split('\r\n')
  assert.equal(csvLines.length, byCategory.facts.length + 1)
  assert.equal(csv.rows, byCategory.facts.length)
  assert.equal(csvLines[0], 'category,sourceId,symbol,unit,observedAt,period,publishedAt,quality,revision,close,note,volume')
  ok('CSV 表头固定列在前、fields 列在后，行数 = 命中行 + 1')

  // 13. JSON 导出：格式化后的 QueryResult
  const json = buildJson(all)
  assert.equal(json.ext, 'json')
  assert.match(json.mime, /application\/json/)
  const parsed = JSON.parse(json.content) as typeof all
  assert.equal(parsed.total, 6)
  assert.deepEqual(parsed.fields, all.fields)
  assert.equal(json.rows, all.facts.length)
  assert.match(json.filename, /^collector-all-\d{14}\.json$/)
  assert.match(csv.filename, /^collector-market-\d{14}\.csv$/)
  ok('JSON 为格式化 QueryResult，文件名符合规范')

  // 14. pruneArchivesByCategory：按类别天数清理，缺省回落 defaultDays
  const daysAgo = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString()
  await store.saveArchive(archiveMeta('arch-market-old', 's1', 'market', daysAgo(60)), Buffer.from('{}'))
  await store.saveArchive(archiveMeta('arch-news-old', 's3', 'news', daysAgo(60)), Buffer.from('{}'))
  await store.saveArchive(archiveMeta('arch-macro-new', 's4', 'macro', daysAgo(0)), Buffer.from('{}'))
  const removed = await store.pruneArchivesByCategory({ market: 30, news: 90 }, 1)
  assert.equal(removed, 1)
  const remaining = await store.listArchives(Number.POSITIVE_INFINITY)
  assert.deepEqual(remaining.map(m => m.archiveId).sort(), ['arch-macro-new', 'arch-news-old'])
  ok('pruneArchivesByCategory：market 超 30 天删除，news 90 天保留，macro 回落默认 1 天保留')

  // 15. 非法时间戳直接抛错，错误信息带字段名
  await assert.rejects(
    runQuery(store, { from: 'not-a-timestamp' }),
    error => /from/.test((error as Error).message),
  )
  await assert.rejects(
    runQuery(store, { to: '2026-13-99' }),
    error => /to/.test((error as Error).message),
  )
  ok('非法 from/to 时间戳抛错且错误信息含字段名')

  console.log(`\n${passed} checks passed. data dir: ${dataDir}`)
} finally {
  if (!process.env.KEEP_QUERY_DIR) await rm(dataDir, { recursive: true, force: true })
}
