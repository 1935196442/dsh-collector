/** 面向 DSH 的工具契约：触发采集、查状态、自检、受控重放、查询与导出。 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { CollectorEngine } from './core/collector.ts'
import { buildCsv, buildJson, writeExportUnique } from './core/export.ts'
import type { QueryInput } from './core/query.ts'
import { reconcileFacts } from './core/reconcile.ts'
import { defineTool } from './core/tool.ts'
import { assertIsoBound } from './core/util.ts'

interface ToolRegistry {
  register(definition: unknown): unknown
}

const CATEGORY_VALUES = ['market', 'news', 'macro', 'holdings', 'derivatives'] as const

/** 工具参数 → QueryInput：时间用 ISO 校验，limit 交给 query 层截断。 */
function queryOf(args: Record<string, unknown>): QueryInput {
  return {
    category: args.category as QueryInput['category'],
    symbol: typeof args.symbol === 'string' && args.symbol.trim() !== '' ? args.symbol.trim() : undefined,
    source: typeof args.source === 'string' && args.source.trim() !== '' ? args.source.trim() : undefined,
    from: assertIsoBound(args.from as string | undefined, 'from')?.toISOString(),
    to: assertIsoBound(args.to as string | undefined, 'to')?.toISOString(),
    limit: args.limit as number | undefined,
    order: args.order as QueryInput['order'],
  }
}

export function registerCollectorTools(tools: ToolRegistry, engine: CollectorEngine): void {
  tools.register(defineTool({
    name: 'collector_run',
    description: '触发一次采集：对已启用的来源抓取、归档原始响应、解析校验并幂等落库。只接受配置中存在的来源 id 与受限时间窗，不能传 URL。',
    parameters: {
      source: { type: 'string', description: '来源 id（配置中的 sources[].id）；省略则采集全部已启用来源' },
      from: { type: 'string', description: '开始时间，ISO 8601；省略为 to 前 24 小时' },
      to: { type: 'string', description: '结束时间，ISO 8601；省略为当前时间' },
      maxItems: { type: 'number', description: '本次每个来源最多处理多少条记录' },
    },
    outputSchema: {
      type: 'object',
      properties: {
        execId: { type: 'string' },
        status: { type: 'string' },
        counts: { type: 'object' },
        sources: { type: 'array', items: { type: 'object' } },
      },
    },
    async execute(args, context) {
      const from = assertIsoBound(args.from as string | undefined, 'from')
      const to = assertIsoBound(args.to as string | undefined, 'to')
      const exec = await engine.collect({
        sourceIds: args.source ? [args.source as string] : undefined,
        from,
        to,
        trigger: 'manual',
        signal: context.signal,
        maxItemsPerSource: args.maxItems as number | undefined,
      })
      return summarize(exec)
    },
  }))

  tools.register(defineTool({
    name: 'collector_status',
    description: '查看采集插件状态：各来源最近成功时间、连续失败次数、最近错误、最新数据时间与缺口提示、最近执行记录和存储占用。',
    parameters: {
      source: { type: 'string', description: '只看某一个来源 id；省略则返回全部来源' },
    },
    outputSchema: { type: 'object' },
    async execute(args) {
      const report = await engine.status()
      if (!args.source) return report
      const wanted = args.source as string
      return { ...report, sources: report.sources.filter(item => item.sourceId === wanted) }
    },
  }))

  tools.register(defineTool({
    name: 'collector_selfcheck',
    description: '采集插件自检：快速自检检查配置、数据目录、契约版本、归档占用与最近执行；deep=true 时额外探测已启用来源的连通性（不触发采集）。',
    parameters: {
      deep: { type: 'boolean', description: '是否执行来源连通性探测' },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        mode: { type: 'string' },
        checks: { type: 'array', items: { type: 'object' } },
      },
    },
    async execute(args) {
      return await engine.selfcheck(args.deep === true ? 'deep' : 'quick')
    },
  }))

  tools.register(defineTool({
    name: 'collector_replay',
    description: '受控重放：用已归档的原始响应重新解析入库，不访问外部来源，不覆盖既有事实；同一内容重复重放不会产生新事实。',
    parameters: {
      archiveId: { type: 'string', required: true, description: '归档 id，格式 <sourceId>/<UTC 日期>/<摘要前 24 位>' },
    },
    outputSchema: {
      type: 'object',
      properties: {
        execId: { type: 'string' },
        status: { type: 'string' },
        counts: { type: 'object' },
      },
    },
    async execute(args, context) {
      const exec = await engine.replay(args.archiveId as string, context.signal)
      return summarize(exec)
    },
  }))

  tools.register(defineTool({
    name: 'collector_query',
    description: '查询已落库的事实：可按类别、来源、标的、时间窗过滤，返回最新修订版与质量状态（ok/suspicious）。只读，不触发采集，不发网络请求。',
    parameters: {
      category: { type: 'string', enum: [...CATEGORY_VALUES], description: '类别；省略为全部' },
      symbol: { type: 'string', description: '标的，如 BTCUSDT / 上证指数；大小写不敏感' },
      source: { type: 'string', description: '来源 id；省略为全部来源' },
      from: { type: 'string', description: '起始时间（ISO 8601，闭区间）；省略不设下界' },
      to: { type: 'string', description: '结束时间（ISO 8601，闭区间）；省略不设上界' },
      limit: { type: 'number', description: '返回条数，默认 100，上限 1000' },
      order: { type: 'string', enum: ['asc', 'desc'], description: '按观测时间排序，默认 desc' },
    },
    outputSchema: {
      type: 'object',
      properties: {
        total: { type: 'number' },
        returned: { type: 'number' },
        truncated: { type: 'boolean' },
        fields: { type: 'array', items: { type: 'string' } },
        quality: { type: 'object' },
        facts: { type: 'array', items: { type: 'object' } },
      },
    },
    async execute(args) {
      return await engine.query(queryOf(args))
    },
  }))

  tools.register(defineTool({
    name: 'collector_reconcile',
    description: '跨源对账：按标的把多个来源在同一统计期的数值放在一起比对，给出偏差率与分歧点。只读查询，不触发采集，不改数据。需要同一标的至少两个来源都采过。',
    parameters: {
      symbol: { type: 'string', description: '标的，如 BTCUSDT（必填）' },
      from: { type: 'string', description: '起始时间（ISO 8601，闭区间）' },
      to: { type: 'string', description: '结束时间（ISO 8601，闭区间）' },
      field: { type: 'string', description: '要比对的数值字段，默认 close' },
      thresholdPct: { type: 'number', description: '偏差率超过该百分比视为分歧，默认 1' },
      limit: { type: 'number', description: '最多取多少条事实参与对账，默认 200，上限 1000' },
    },
    outputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        field: { type: 'string' },
        thresholdPct: { type: 'number' },
        compared: { type: 'number', description: '至少两来源、实际参与对账的统计期数' },
        singleSource: { type: 'number', description: '只有一个来源、无法比对的统计期数' },
        divergentCount: { type: 'number', description: '偏差超阈值的统计期数' },
        factsAnalyzed: { type: 'number', description: '实际参与计算的事实条数' },
        truncated: { type: 'boolean', description: '输入是否被 limit 截断；true 时对账只覆盖部分数据' },
        groups: { type: 'array', items: { type: 'object' } },
      },
    },
    async execute(args) {
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim().toUpperCase() : ''
      if (!symbol) throw new Error('缺少 symbol')
      const result = await engine.query({
        symbol,
        from: assertIsoBound(args.from as string | undefined, 'from')?.toISOString(),
        to: assertIsoBound(args.to as string | undefined, 'to')?.toISOString(),
        limit: (args.limit as number | undefined) ?? 200,
        order: 'desc',
      })
      const thresholdRaw = args.thresholdPct as number | undefined
      return reconcileFacts(result.facts, {
        symbol,
        field: args.field as string | undefined,
        thresholdPct: thresholdRaw !== undefined && Number.isFinite(thresholdRaw) ? thresholdRaw : 1,
        truncated: result.truncated,
      })
    },
  }))

  tools.register(defineTool({
    name: 'collector_export',
    description: '把查询结果导出为 CSV（UTF-8 BOM，Excel 直接打开不乱码）或 JSON 文件，写入插件数据目录的 exports/ 下并返回文件路径。只读查询，不触发采集。',
    parameters: {
      format: { type: 'string', enum: ['csv', 'json'], description: '导出格式，默认 csv' },
      category: { type: 'string', enum: [...CATEGORY_VALUES], description: '类别；省略为全部' },
      symbol: { type: 'string', description: '标的，大小写不敏感' },
      source: { type: 'string', description: '来源 id' },
      from: { type: 'string', description: '起始时间（ISO 8601，闭区间）' },
      to: { type: 'string', description: '结束时间（ISO 8601，闭区间）' },
      limit: { type: 'number', description: '导出行数，默认 100，上限 1000' },
      order: { type: 'string', enum: ['asc', 'desc'], description: '排序方向，默认 desc' },
    },
    outputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        filename: { type: 'string' },
        format: { type: 'string' },
        rows: { type: 'number' },
        bytes: { type: 'number' },
        total: { type: 'number', description: '截断前的命中总数；rows < total 说明导出被 limit 截断' },
        truncated: { type: 'boolean', description: '导出结果是否被截断' },
      },
    },
    async execute(args) {
      const result = await engine.query(queryOf(args))
      const payload = args.format === 'json' ? buildJson(result) : buildCsv(result)
      const dir = join(engine.dataDir, 'exports')
      await mkdir(dir, { recursive: true })
      const written = await writeExportUnique(dir, payload)
      return {
        path: join(dir, written.filename),
        filename: written.filename,
        format: payload.ext,
        mime: payload.mime,
        rows: payload.rows,
        bytes: written.bytes,
        total: payload.total,
        truncated: payload.truncated,
      }
    },
  }))
}

function summarize(exec: Awaited<ReturnType<CollectorEngine['collect']>> | Awaited<ReturnType<CollectorEngine['replay']>>): unknown {
  return {
    execId: exec.execId,
    trigger: exec.trigger,
    status: exec.status,
    startedAt: exec.startedAt,
    finishedAt: exec.finishedAt,
    counts: exec.counts,
    sources: exec.sources.map(source => ({
      sourceId: source.sourceId,
      status: source.status,
      archiveIds: source.archiveIds,
      written: source.counts.written,
      rejected: source.rejected,
      suspicious: source.suspicious,
      error: source.error,
    })),
    errors: exec.errors,
  }
}
