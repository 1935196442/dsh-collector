/** 面向 DSH 的工具契约：触发采集、查状态、自检、受控重放。 */

import type { CollectorEngine } from './core/collector.ts'
import { defineTool } from './core/tool.ts'
import { assertIsoBound } from './core/util.ts'

interface ToolRegistry {
  register(definition: unknown): unknown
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
