/**
 * 导出样本：对已存在的数据目录做一次导出，产出真实 CSV，供 Excel 打开验证。
 *
 *   node build.mjs
 *   node scripts/export-sample.mjs <dataDir> [category]
 *
 * 走的是与 collector_export 工具相同的 buildCsv 路径（BOM + CRLF + RFC4180）。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CollectorEngine, DEFAULT_SOURCES, buildCsv } from '../lib/index.js'

const dataDir = process.argv[2]
if (!dataDir) {
  console.error('用法：node scripts/export-sample.mjs <dataDir> [category]')
  process.exit(1)
}
const category = process.argv[3]

const engine = await CollectorEngine.create({
  settings: () => ({
    enabled: false,
    intervalMinutes: 0,
    defaultTimeoutMs: 10000,
    maxConcurrency: 1,
    retryLimit: 0,
    maxBackfillDays: 365,
    archiveRetentionDays: 90,
    sources: DEFAULT_SOURCES,
  }),
  dataDir,
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  resolveSecret: async () => undefined,
})

const result = await engine.query({ category, limit: 1000 })
const payload = buildCsv(result)
const outDir = join(process.cwd(), 'tmp', 'export-check')
await mkdir(outDir, { recursive: true })
const path = join(outDir, payload.filename)
await writeFile(path, payload.content, 'utf8')

console.log(JSON.stringify({
  path,
  rows: payload.rows,
  total: result.total,
  fields: result.fields,
  quality: result.quality,
  head: payload.content.split('\r\n').slice(0, 3),
}, null, 2))

engine.dispose()
