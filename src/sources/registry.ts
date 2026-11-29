/** 按配置里的 kind 构造适配器；未知 kind 在配置校验阶段就被拒绝。 */

import { createDemoAdapter } from './demo.ts'
import { createHttpJsonAdapter } from './httpJson.ts'
import type { SourceAdapter, SourceConfig } from './types.ts'

export function createAdapter(source: SourceConfig): SourceAdapter {
  switch (source.kind) {
    case 'demo':
      return createDemoAdapter(source)
    case 'http-json':
      return createHttpJsonAdapter(source)
    default: {
      const exhaustive: never = source.kind
      throw new Error(`未知来源类型：${String(exhaustive)}`)
    }
  }
}
