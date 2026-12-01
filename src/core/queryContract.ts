/**
 * 查询的对外契约形状：前后端**共用同一份定义**。
 *
 * 为什么单独抽成叶子模块：这些形状原本在 `core/query.ts` 与 `client/data-browse.tsx`
 * 里各写了一份，已经漂移了三处 ——
 *   - `category`：core 是 `Category` 字面量联合，前端退化成 `string`
 *   - `filters`：core 是 `QueryInput`，前端退化成 `Record<string, unknown>`
 *   - `source`：**core 有，前端完全没有**（加这个字段时前端副本没跟着改）
 * 第三处最要命：`source` 是「查询走了索引还是回退扫目录」的诊断信号，
 * 前端读不到就等于这个信号不存在，索引退化成 18 倍慢也没人看得见。
 *
 * 手写副本的初衷是「前端不该 import 后端模块」，怕把 Node 依赖带进浏览器 bundle。
 * 但那是对**值**的顾虑；类型是编译期概念，`import type` 在构建时被完全擦除，零运行期开销。
 * 而且 `tsconfig.client.json` 本来就包含 `src/core` 整个目录，跨层引用没有障碍。
 *
 * 这个文件只依赖 `contract.ts`（零 import 的叶子模块），不引入任何 Node 内置模块，
 * 所以前端引用它绝对安全。
 */

import type { Category } from './contract.ts'

/** 查询条件。时间边界是 ISO 8601 闭区间。 */
export interface QueryInput {
  category?: Category
  symbol?: string
  source?: string
  /** ISO 8601，闭区间 */
  from?: string
  to?: string
  /** 默认 100，硬上限 1000 */
  limit?: number
  order?: 'asc' | 'desc'
}

export interface QueryQuality {
  status: 'ok' | 'suspicious'
  rules: string[]
}

/** 一条事实的对外视图。字段与 `docs/v2-接口契约.md` §3 一一对应，不自造字段。 */
export interface QueryFactView {
  factId: string
  revision: number
  category: Category
  sourceId: string
  symbol?: string
  unit?: string
  naturalKey: string
  observedAt?: string
  period?: string
  publishedAt?: string
  collectedAt: string
  ingestedAt: string
  rawArchiveId: string
  quality: QueryQuality
  fields: Record<string, unknown>
}

/** 查询走了哪条路径。诊断用：长期是 `scan` 说明索引一直建不起来。 */
export type QueryPath = 'index' | 'scan'

export interface QueryResult {
  generatedAt: string
  filters: QueryInput
  /** 截断前命中数 */
  total: number
  returned: number
  truncated: boolean
  order: 'asc' | 'desc'
  /** 返回行的 fields 键并集，稳定排序 */
  fields: string[]
  quality: { ok: number; suspicious: number; sources: string[]; spanFrom?: string; spanTo?: string }
  facts: QueryFactView[]
  /**
   * 本次走的是哪条路径。
   *
   * 这个字段是给**界面和排障**用的，不是内部实现细节：索引有四条退化路径
   * （文件不存在 / 落后 / 损坏行过多 / 无有效行），任意一条触发都只表现为「变慢」，
   * 不会报错。把路径暴露出来，前端才能显示「当前用索引」还是「正在全库扫描」。
   */
  source: QueryPath
}
