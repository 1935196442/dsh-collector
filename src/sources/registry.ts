/** 按配置里的 kind 构造适配器；未知 kind 在配置校验阶段就被拒绝。 */

import { createBinanceAdapter } from './binance.ts'
import { createEmMacroAdapter } from './emMacro.ts'
import { createEmNewsAdapter } from './emNews.ts'
import { createDemoAdapter } from './demo.ts'
import { createEastmoneyAdapter } from './eastmoney.ts'
import { createHttpJsonAdapter } from './httpJson.ts'
import { createOkxAdapter } from './okx.ts'
import type { SourceAdapter, SourceConfig } from './types.ts'

export function createAdapter(source: SourceConfig): SourceAdapter {
  switch (source.kind) {
    case 'demo':
      return createDemoAdapter(source)
    case 'http-json':
      return createHttpJsonAdapter(source)
    case 'binance':
      return createBinanceAdapter(source)
    case 'okx':
      return createOkxAdapter(source)
    case 'eastmoney':
      return createEastmoneyAdapter(source)
    case 'em-news':
      return createEmNewsAdapter(source)
    case 'em-macro':
      return createEmMacroAdapter(source)
    default: {
      const exhaustive: never = source.kind
      throw new Error(`未知来源类型：${String(exhaustive)}`)
    }
  }
}
