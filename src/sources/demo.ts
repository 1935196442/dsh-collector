/**
 * 内置演示来源：读取包内 fixtures/demo-market.json。
 * 用于离线验证“触发 → 归档 → 解析 → 校验 → 幂等落库”全链路，不发网络请求。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { CandidateFact } from '../core/contract.ts'
import type { FetchContext, RawFetch, SourceAdapter, DemoSource } from './types.ts'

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

/**
 * 夹具位置的候选顺序：产物目录（lib/）、源码目录（src/sources/）、当前工作目录。
 * 允许 `--out` 把产物写到别的目录时仍能找到 fixtures/。
 */
const CANDIDATES = [
  new URL('../fixtures/demo-market.json', import.meta.url),
  new URL('../../fixtures/demo-market.json', import.meta.url),
  pathToFileURL(join(process.cwd(), 'fixtures', 'demo-market.json')),
]

async function resolveFixtureUrl(): Promise<URL> {
  for (const candidate of CANDIDATES) {
    try {
      await readFile(candidate)
      return candidate
    } catch {
      continue
    }
  }
  return CANDIDATES[0]
}

export function demoFixturePath(): string {
  return fileURLToPath(CANDIDATES[0])
}

export function createDemoAdapter(source: DemoSource): SourceAdapter {
  return {
    source,
    async fetchRange(context: FetchContext): Promise<RawFetch> {
      if (context.signal.aborted) throw new Error('任务已取消')
      const fixtureUrl = await resolveFixtureUrl()
      const body = await readFile(fixtureUrl)
      const fixturePath = fileURLToPath(fixtureUrl)
      const params = {
        from: context.from.toISOString(),
        to: context.to.toISOString(),
        fixture: fixturePath,
      }
      return {
        request: { method: 'FILE', url: fixturePath, params },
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
          // source.label 是中文展示名，不是计量单位；缺失就留空，由上层默认单位兜底。
          unit: fixture.unit,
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
        await readFile(await resolveFixtureUrl())
        return { ok: true }
      } catch (error) {
        return { ok: false, message: `演示数据不可读：${(error as Error).message}` }
      }
    },
  }
}
