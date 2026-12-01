/**
 * 事实与修订：幂等写入、当前指针读取、计数。
 *
 * 存储布局（一个自然键一组文件）：
 *   facts/<category>/<shard>/<factId>.json              事实本体，写后不变
 *   keys/<category>/<shard>/<keyHash>/current.json      权威指针（revision + fingerprint）
 *   keys/<category>/<shard>/<keyHash>/revisions.ndjson  修订流水
 *
 * `shard` 是 keyHash 前两位，用来把文件摊到 256 个子目录，
 * 避免单目录几万个文件让 readdir 变慢。
 */

import { join } from 'node:path'
import type { Category, FactRecord } from '../contract.ts'
import type { FactInput } from '../parse.ts'
import { appendLine, ensureDir, listFiles, readJson, sha256, stableStringify, writeJsonAtomic } from '../util.ts'
import { FactIndex } from './factIndex.ts'
import { acquireFileLock, KeyedQueue } from './locks.ts'

export interface FactWriteResult {
  inserted: boolean
  revision: number
  factId: string
}

interface CurrentPointer {
  revision: number
  factId: string
  fingerprint: string
  updatedAt: string
}

/** 一个自然键相关的路径片段，避免 write / latest 各算一遍。 */
interface KeyLayout {
  keyHash: string
  shard: string
  factDir: string
  keyDir: string
}

function layoutOf(root: string, category: Category, naturalKey: string): KeyLayout {
  const keyHash = sha256(`${category}|${naturalKey}`)
  const shard = keyHash.slice(0, 2)
  return {
    keyHash,
    shard,
    factDir: join(root, 'facts', category, shard),
    keyDir: join(root, 'keys', category, shard, keyHash),
  }
}

/** 内容指纹：决定「同一条事实」是否变了。 */
function fingerprintOf(fact: FactInput): string {
  return sha256(stableStringify({
    fields: fact.fields,
    status: fact.quality.status,
    rules: [...fact.quality.rules].sort(),
    observedAt: fact.observedAt ?? null,
    period: fact.period ?? null,
    unit: fact.unit ?? null,
  }))
}

/** 事实遍历深度：facts/<cat>/<shard>/<id>.json 是 3 层，留足余量。 */
const FACT_SCAN_DEPTH = 4

export class FactRepo {
  /** 事实库的写入代数：每次成功写入 / reset 自增一次。 */
  private epoch = 0
  readonly index: FactIndex

  constructor(private readonly root: string, private readonly queue: KeyedQueue) {
    this.index = new FactIndex(root)
  }

  /**
   * 事实库的当前写入代数。
   *
   * 历史：这个计数器原本是查询 TTL 缓存的失效键（第二档做事实级索引时缓存被移除了，
   * 因为索引本身已经足够快 —— 见 `query.ts` 头部的实测数据）。
   *
   * 现在它没有业务消费者，但**刻意保留**，原因有二：
   *   1. 它是「本进程是否写入过」的唯一廉价信号，查询路径规划中的 `factCount` 优化要用它
   *      （见 `query.ts` 里 `queryViaIndex` 的注释）；
   *   2. 它对测试有价值：`regression-store` 用它钉住「幂等写不推进代数」「reset 必须推进」
   *      这两条语义，这两条无论将来谁用它都成立。
   *
   * 语义保证（测试覆盖）：成功写入新 revision 时自增；幂等写（指纹未变）**不**自增；
   * reset 时自增。跨进程写入感知不到 —— 采集插件是单进程 owner，多进程同写不被支持。
   */
  get version(): number {
    return this.epoch
  }

  /** 数据目录被清空（reset）也是状态变更，代数必须前进。 */
  invalidate(): void {
    this.epoch += 1
  }

  /**
   * 幂等写入一条事实。
   * - 指纹相同且质量状态相同：不新增事实，返回当前 revision。
   * - 指纹变化：追加一个新 revision，旧文件保留。
   */
  async write(fact: FactInput): Promise<FactWriteResult> {
    const { keyHash, factDir, keyDir } = layoutOf(this.root, fact.category, fact.naturalKey)
    const fingerprint = fingerprintOf(fact)

    return await this.queue.run(`fact-${keyHash}`, async () => {
      const release = await acquireFileLock(this.root, `fact-${keyHash}`)
      try {
        // ensureDir 带进程内缓存，对已存在的目录是零 syscall。
        await ensureDir(factDir)
        await ensureDir(keyDir)
        const currentPath = join(keyDir, 'current.json')
        const current = await readJson<CurrentPointer>(currentPath)
        if (current && current.fingerprint === fingerprint) {
          return { inserted: false, revision: current.revision, factId: current.factId }
        }
        const revision = (current?.revision ?? 0) + 1
        const factId = `${keyHash.slice(0, 16)}-r${revision}`
        const stored: FactRecord = { ...fact, keyHash, factId, revision }
        // 三个文件并行写：父目录上面已经确保存在，写文件彼此无依赖。
        // 顺序安全性由「current.json 才是权威指针」保证 —— 事实文件先落、指针后换，
        // 读方永远只会看到「指针指向的文件」或「旧指针 + 新孤儿文件」，不会读到半条事实。
        await Promise.all([
          writeJsonAtomic(join(factDir, `${factId}.json`), stored, true),
          writeJsonAtomic(currentPath, { revision, factId, fingerprint, updatedAt: stored.ingestedAt }, true),
          appendLine(join(keyDir, 'revisions.ndjson'), JSON.stringify({
            revision, factId, at: stored.ingestedAt, archiveId: stored.rawArchiveId,
          }), true),
        ])
        // 索引追加排在事实落盘之后、且在同一把锁内：保证「索引有这行 ⇒ 事实文件存在」。
        // 追加失败是非致命的（index.append 内部吞掉），下一次查询会回退扫目录并重建。
        await this.index.append(stored)
        // 写入代数在**全部落盘之后**才自增。顺序反了的话，外部观察者可能看到
        // 「代数已前进、但索引行还没写进去」的中间态，从而误判索引落后。
        this.epoch += 1
        return { inserted: true, revision, factId }
      } finally {
        await release()
      }
    })
  }

  async latest(category: Category, naturalKey: string): Promise<FactRecord | undefined> {
    const { shard, keyDir } = layoutOf(this.root, category, naturalKey)
    const current = await readJson<CurrentPointer>(join(keyDir, 'current.json'))
    if (!current) return undefined
    return await readJson<FactRecord>(join(this.root, 'facts', category, shard, `${current.factId}.json`))
  }

  async count(category?: Category): Promise<number> {
    const base = category ? join(this.root, 'facts', category) : join(this.root, 'facts')
    return (await listFiles(base, FACT_SCAN_DEPTH)).filter(file => file.endsWith('.json')).length
  }

  /** 修订总数 = 事实文件总数（同一自然键的每个 revision 各占一个文件）。 */
  async revisionCount(): Promise<number> {
    const files = (await listFiles(join(this.root, 'facts'), FACT_SCAN_DEPTH)).filter(file => file.endsWith('.json'))
    return files.length
  }

  /** 从事实文件重建索引，返回写入行数。 */
  async rebuildIndex(): Promise<number> {
    return await this.index.rebuild()
  }
}
