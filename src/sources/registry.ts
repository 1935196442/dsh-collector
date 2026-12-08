/**
 * 按配置里的 kind 构造适配器。
 *
 * 这里同时是「判别联合是否真的收窄了」的活证据：每个 case 分支里 source 的类型自动变成
 * 对应的 XxxSource，工厂函数的入参类型与之匹配就编译通过、不匹配就报错。
 *
 * 少写一个 case 时，默认分支会报错。验证方式（实测过）：
 * 删掉 `case 'em-macro'` 后有
 *   error TS1360: Type 'EmMacroSource' does not satisfy the expected type 'never'
 * 注意不能用 `const exhaustive: never = source` —— 判别联合收窄后 source 的类型
 * 在默认分支里是 any，那句会报 `Type 'any' is not assignable to type 'never'`，
 * 反而掩盖了真正的问题。`satisfies never` 才是对的写法。
 */

import { createBinanceAdapter } from './binance.ts'
import { createBinanceDerivAdapter } from './binanceDeriv.ts'
import { createEmMacroAdapter } from './emMacro.ts'
import { createEmQuoteAdapter } from './emQuote.ts'
import { createEmNewsAdapter } from './emNews.ts'
import { createDemoAdapter } from './demo.ts'
import { createEastmoneyAdapter } from './eastmoney.ts'
import { createHttpJsonAdapter } from './httpJson.ts'
import { createOkxAdapter } from './okx.ts'
import { createOkxDerivAdapter } from './okxDeriv.ts'
import type { SourceAdapter, SourceConfig } from './types.ts'
import { CollectorError } from '../core/util.ts'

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
    case 'binance-deriv':
      return createBinanceDerivAdapter(source)
    case 'okx-deriv':
      return createOkxDerivAdapter(source)
    case 'em-quote':
      return createEmQuoteAdapter(source)
    default:
      // 穷尽性检查：新增 kind 却忘了写 case 时，这一行会编译失败。
      throw new CollectorError(
        'COLLECTOR_UNKNOWN_KIND',
        `未知来源类型：${String((source satisfies never as SourceConfig).kind)}`,
      )
  }
}
