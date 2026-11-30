/**
 * 实采验证（需要网络）：对每条真实来源跑一次真实抓取，打印带时间戳的证据。
 *
 *   node build.mjs && node scripts/live-check.mjs
 *
 * 输出每个来源的 status / parsed / written / rejected / 归档 id / 耗时，
 * 以及采集后的 health 与事实数——这就是“启用后 3 分钟内采到真实数据”的凭据。
 * 采不到时如实打印 error，不吞掉。
 */

import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CollectorEngine, DEFAULT_SOURCES, PLUGIN_VERSION } from '../lib/index.js'

const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const dataDir = join(process.cwd(), 'tmp', 'live-check', stamp)
await mkdir(dataDir, { recursive: true })

const logs = []
/** 插件内部 logger 用 %s/%d 占位符，这里补上格式化否则证据里全是占位符。 */
function formatLog(message, args) {
  let index = 0
  const text = String(message).replace(/%[sdj%]/g, (token) => {
    if (token === '%%') return '%'
    const value = args[index]
    index += 1
    if (token === '%d') return String(value)
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
  const rest = args.slice(index).map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
  return rest.length > 0 ? `${text} ${rest.join(' ')}` : text
}

const logger = {
  debug: () => {},
  info: (message, ...args) => logs.push(`[info] ${formatLog(message, args)}`),
  warn: (message, ...args) => logs.push(`[warn] ${formatLog(message, args)}`),
  error: (message, ...args) => logs.push(`[error] ${formatLog(message, args)}`),
}

/** 每个来源的抓取窗口：K线看最近几天，新闻看最近两天，宏观往回多要几年。 */
const WINDOWS = {
  'binance-btc-1h': 3 * 86_400_000,
  'okx-btc-1h': 3 * 86_400_000,
  'em-index-000001': 10 * 86_400_000,
  'em-stock-000001-pa': 10 * 86_400_000,
  'em-news-caijing': 2 * 86_400_000,
  'em-macro-cpi': 1200 * 86_400_000,
}

const settings = {
  enabled: true,
  intervalMinutes: 0,
  defaultTimeoutMs: 20000,
  maxConcurrency: 1,
  retryLimit: 1,
  maxBackfillDays: 1300,
  archiveRetentionDays: 90,
  archiveRetentionByCategory: {},
  sources: DEFAULT_SOURCES.map(source => ({ ...source, enabled: true })),
}

const engine = await CollectorEngine.create({
  settings: () => settings,
  dataDir,
  logger,
  resolveSecret: async () => undefined,
})

const rows = []
for (const source of settings.sources) {
  const to = new Date()
  const from = new Date(to.getTime() - (WINDOWS[source.id] ?? 86_400_000))
  const startedAt = Date.now()
  const exec = await engine.collect({ sourceIds: [source.id], from, to, trigger: 'manual' })
  const record = exec.sources[0] ?? {}
  rows.push({
    sourceId: source.id,
    kind: source.kind,
    category: source.category,
    status: record.status ?? exec.status,
    parsed: record.counts?.parsed ?? 0,
    written: record.counts?.written ?? 0,
    rejected: record.rejected ?? 0,
    suspicious: record.suspicious ?? 0,
    archiveId: record.archiveIds?.[0] ?? null,
    elapsedMs: Date.now() - startedAt,
    error: record.error?.message ?? exec.errors?.[0]?.message ?? null,
  })
  await new Promise(resolve => setTimeout(resolve, 800))
}

const status = await engine.status()
const report = {
  generatedAt: new Date().toISOString(),
  pluginVersion: PLUGIN_VERSION,
  dataDir,
  sources: rows,
  health: status.sources.map(item => ({
    sourceId: item.sourceId,
    health: item.health,
    consecutiveFailures: item.consecutiveFailures,
    latestObservedAt: item.latestObservedAt,
    gapHint: item.gapHint,
    lastError: item.lastError?.message,
  })),
  storage: status.storage,
  alerts: status.alerts,
  logs: logs.slice(-20),
}

await writeFile(join(dataDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
console.log(JSON.stringify(report, null, 2))

engine.dispose()
if (!process.env.KEEP_LIVE_DIR) {
  // 只删中间数据，保留 report.json 就到上一级目录
  const reportPath = join(process.cwd(), 'tmp', 'live-check', `report-${stamp}.json`)
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8')
  await rm(dataDir, { recursive: true, force: true })
  console.log(`\n报告已保存：${reportPath}`)
}
