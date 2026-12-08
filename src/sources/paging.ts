/**
 * 分页抓取的共用小工具。
 *
 * 设计原则：
 * 1. 每一页都必须走 fetchText 并带 minIntervalMs —— 翻页会放大请求量，
 *    站点限流是唯一的封禁防线，不能因为"这是内部循环"就绕过。
 * 2. 触达上限必须报告 complete: false，绝不静默返回半截数据。
 * 3. 合并后的 body 要让 parse 能像以前一样一次解析：JSON 数组做拼接，
 *    外层是对象的响应（东财 K 线 / 新闻）在各适配器内按自己的结构合并。
 *
 * 本模块只放纯函数：不联网、不读配置、不读时间。翻页循环留在各适配器的
 * fetchRange 内（每站的游标语义不同），parse 仍然是纯函数。
 */

import { errorMessage } from '../core/util.ts'

/**
 * 解析一页响应并断言它是数组。结构不是数组说明接口漂移，立刻抛错，
 * 不能把半截数据静默带进合并结果。错误信息带上来源名便于定位。
 */
export function extractJsonArray(body: Buffer, label: string): unknown[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (error) {
    throw new Error(`${label} 响应不是合法 JSON：${errorMessage(error)}`)
  }
  if (!Array.isArray(parsed)) throw new Error(`${label} 响应缺少 K 线数组`)
  return parsed
}

/**
 * 把多页 JSON 数组合并成一个大数组，序列化成一份 body。
 * 任一页不是数组则由 extractJsonArray 抛错（结构漂移立刻暴露）。
 */
export function mergeJsonArrays(pages: Buffer[]): Buffer {
  const merged: unknown[] = []
  for (const page of pages) {
    merged.push(...extractJsonArray(page, '分页'))
  }
  return Buffer.from(JSON.stringify(merged), 'utf8')
}
