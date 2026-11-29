/** 原始响应归档：先归档再解析；归档失败整批失败，不允许悄悄落库。 */

import { gzipSync, gunzipSync } from 'node:zlib'
import type { ArchiveMeta, Category } from './contract.ts'
import { CONTRACT_VERSION, PARSER_VERSION } from './contract.ts'
import type { FileStore } from './store.ts'
import { sha256, utcDay } from './util.ts'

export interface ArchiveInput {
  sourceId: string
  category: Category
  fetchedAt: string
  request: { method: string; url: string; params?: Record<string, unknown> }
  httpStatus?: number
  contentType?: string
  body: Buffer
}

export class ArchiveService {
  constructor(private readonly store: FileStore) {}

  async put(input: ArchiveInput): Promise<{ meta: ArchiveMeta; deduped: boolean }> {
    const digest = sha256(input.body)
    const day = utcDay(new Date(input.fetchedAt))
    const archiveId = `${input.sourceId}/${day}/${digest.slice(0, 24)}`
    const meta: ArchiveMeta = {
      archiveId,
      sourceId: input.sourceId,
      category: input.category,
      fetchedAt: input.fetchedAt,
      request: input.request,
      httpStatus: input.httpStatus,
      contentType: input.contentType,
      bytes: input.body.byteLength,
      sha256: digest,
      parserVersion: PARSER_VERSION,
      contractVersion: CONTRACT_VERSION,
    }
    const compressed = gzipSync(input.body, { level: 6 })
    const result = await this.store.saveArchive(meta, compressed)
    return { meta, deduped: result.deduped }
  }

  async read(archiveId: string): Promise<{ meta: ArchiveMeta; body: Buffer }> {
    const stored = await this.store.readArchive(archiveId)
    return { meta: stored.meta, body: gunzipSync(stored.body) }
  }

  async list(limit = 50, sourceId?: string): Promise<ArchiveMeta[]> {
    return await this.store.listArchives(limit, sourceId)
  }

  async usage(): Promise<{ files: number; bytes: number }> {
    return await this.store.archiveUsage()
  }

  async prune(retentionDays: number): Promise<number> {
    return await this.store.pruneArchives(retentionDays)
  }
}
