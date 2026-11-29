/**
 * 内置演示来源：读取包内 fixtures/demo-market.json。
 * 用于离线验证“触发 → 归档 → 解析 → 校验 → 幂等落库”全链路，不发网络请求。
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { CandidateFact } from '../core/contract.ts'
import type { FetchContext, RawFetch, SourceAdapter, SourceConfig } from './types.ts'

interface DemoFixture {
  symbol?: string
  interval?: string
  unit?: string
  records: {
    openTime: string
    closeTime: string
    open: number
    high: number
    low: number
    close: number
    volume: number
  }[]
}

const FIXTURE_URL = new URL('../fixtures/demo-market.json', import.meta.url)

export function demoFixturePath(): string {
  return fileURLToPath(FIXTURE_URL)
}

export function createDemoAdapter(source: SourceConfig): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const body = await readFile(FIXTURE_URL)
      const params = {
        from: context.from.toISOString(),
        to: context.to.toISOString(),
        fixture: demoFixturePath(),
      }
      return {
        request: { method: 'FILE', url: demoFixturePath(), params },
        httpStatus: 200,
        contentType: 'application/json',
        body,
        fetchedAt: new Date().toISOString(),
      }
    },
    parse(body: Buffer): CandidateFact[] {
      const fixture = JSON.parse(body.toString('utf8')) as DemoFixture
      return fixture.records.map((record) => {
        const symbol = fixture.symbol ?? 'DEMO'
        const interval = fixture.interval ?? '1h'
        return {
          naturalKey: JSON.stringify({ source: source.id, symbol, interval, openTime: record.openTime }),
          symbol,
          unit: fixture.unit ?? source.label,
          observedAt: record.closeTime,
          period: `${record.openTime}/${record.closeTime}`,
          fields: {
            open: record.open,
            high: record.high,
            low: record.low,
            close: record.close,
            volume: record.volume,
            interval,
            openTime: record.openTime,
            closeTime: record.closeTime,
          },
        }
      })
    },
    async probe(): Promise<{ ok: boolean; message?: string }> {
      try {
        await readFile(FIXTURE_URL)
        return { ok: true }
      } catch (error) {
        return { ok: false, message: `演示数据不可读：${(error as Error).message}` }
      }
    },
  }
}
