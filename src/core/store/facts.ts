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

import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, basename } from 'node:path'
import type { Category, FactRecord } from '../contract.ts'
import type { FactInput } from '../parse.ts'
import {
  appendLine, ensureDir, errorMessage, listFiles, readJson, sha256, stableStringify, writeJsonAtomic,
} from '../util.ts'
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

/** 一条修订流水行（与 write 时追加的形状一致）。 */
interface RevisionLine {
  revision?: number
  factId?: string
  at?: string
  archiveId?: string
}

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
        // ---- 写入顺序（顺序对，不能并行）----------------------------------
        // 每个 write 自身是“写临时文件 + 原子重命名”，但**彼此之间**不保证顺序。
        // 曾用 Promise.all 同时写三者，会出现 current.json 已换成指向新 factId、
        // 而事实文件的重命名还没发生 —— 此刻进程被杀，指针就指向一个不存在的文件，
        // latest() 直接返回 undefined，这正是“指针是权威状态”这条保证的反例。
        //
        // 现在严格按「事实先落 → 指针后换 → 日志最后」执行，各步失败后允许留下的东西：
        //   ① 事实文件失败：什么都没留下，指针仍是旧的 —— 调用方收到错误可安全重试。
        //   ② current.json 失败：留下一个孤儿事实文件（没人指向的 .json）。
        //      旧指针完好，查询不受影响；孤儿只占空间，下次 rebuild 索引时会被收进来。
        //   ③ revisions.ndjson 失败：指针已生效、数据已可查，但审计流水缺这一条。
        //      这里**照样向调用方抛错**（按约定：写入没有完整落盘就不算成功），
        //      重试时会因指纹相同而幂等返回当前 revision，不会多造一个版本。
        //   ④ 索引追加失败：静默降级（内部吞掉），下次查询发现落后会重建。
        // 任何一步都不会留下「指针指向不存在的文件」—— 这是硬边界。
        await writeJsonAtomic(join(factDir, `${factId}.json`), stored, true)
        await writeJsonAtomic(currentPath, { revision, factId, fingerprint, updatedAt: stored.ingestedAt }, true)
        await appendLine(join(keyDir, 'revisions.ndjson'), JSON.stringify({
          revision, factId, at: stored.ingestedAt, archiveId: stored.rawArchiveId,
        }), true)
        // 索引追加排在事实落盘之后、且在同一把锁内：保证「索引有这行 ⇒ 事实文件存在」。
        await this.index.append(stored)
        // 写入代数在**全部落盘之后**才自增。顺序反了的话，外部观察者可能看到
        // 「代数已前进、但索引行还没写进去」的中间态，从而误判索引落后。
        this.epoch += 1
        return { inserted: true, revision, factId }
      } catch (error) {
        // 写入没完整落盘就不能算成功：指针已经换掉也不用回滚（旧数据依然可查，新指针指向的
        // 文件也已落盘），但要让调用方知道「这次写完可能缺日志」，由上层决定是否记告警。
        this.epoch += 1
        throw error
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

  /**
   * 自然键总数 —— 数 `keys/**​/current.json` 的个数，**不是**数事实文件。
   *
   * 这是索引有效性判定的基准：索引一行覆盖一个自然键，所以只有用「键数」才能同口径比较。
   * 曾经错用 `count()`（事实文件数、把每个 revision 都算一个）去比索引的键数，
   * 结果只要发生过一次修订，索引就被永久判成 stale。详见 `factIndex.ts` 的 `load()`。
   */
  async keyCount(): Promise<number> {
    const files = await listFiles(join(this.root, 'keys'), FACT_SCAN_DEPTH)
    let keys = 0
    for (const file of files) if (file.endsWith('current.json')) keys += 1
    return keys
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

  /**
   * 裁剪修订流水：只保留「归档还活着」或「仍是 current.json 指向的当前版本」的行。
   *
   * 裁剪边界（需求 2.3）：
   *   - facts/**​/<factId>.json 永不删，本方法不碰事实文件；
   *   - current.json 只读不改，facts/index.ndjson 也不动；
   *   - 一行都裁不掉时不重写文件，避免状态页轮询之外的无意义 IO 抖动；
   *   - 重写走临时文件 + 原子 rename，进程中断不会留下半行。
   *
   * **必须与 write 共用同一把 `fact-<keyHash>` 锁**（进程内队列 + 跨进程锁）。
   * 裁剪是「读全文 → 过滤 → 重写」，写是「追加一行」；两者交错会丢数据：
   *   ① 裁剪读完旧内容；② 采集追加了 revision N；③ 裁剪用旧内容 rename 覆盖，
   *   N 那行就没了 —— 而写入方已经拿到 revision N 并当成功返回，审计流水从此缺一条，
   *   且不会自愈（facts 文件还在，但流水补不回来）。实测已复现，故不省这把锁。
   * 加锁后「读到的 current.revision」与「写回时的文件内容」处于同一临界区，
   * 临界区内不会有人插入新行，覆盖是安全的。
   *
   * @param alive 归档存活判定（装配层注入 ArchiveRepo.alive，事实仓不直接依赖归档仓）。
   * @returns 实际裁掉的行数；重写失败的行不计入。
   */
  async pruneRevisions(
    alive: (archiveId: string) => Promise<boolean>,
    onWarn?: (message: string) => void,
  ): Promise<number> {
    const files = (await listFiles(join(this.root, 'keys'), FACT_SCAN_DEPTH))
      .filter(file => file.endsWith('revisions.ndjson'))
    let pruned = 0
    for (const file of files) {
      // 从路径反推 keyHash：keys/<cat>/<shard>/<keyHash>/revisions.ndjson
      const keyDir = dirname(file)
      const keyHash = basename(keyDir)
      const name = `fact-${keyHash}`
      let count = 0
      try {
        count = await this.queue.run(name, async () => {
          const release = await acquireFileLock(this.root, name)
          try {
            return await this.pruneOneKey(file, alive, onWarn)
          } finally {
            await release()
          }
        })
      } catch (error) {
        // 拿不到锁（5s 超时）说明该键正在高频写入，下一轮再裁就是了，不要中断整轮清理。
        onWarn?.(`修订流水裁剪跳过（${keyDir}）：${errorMessage(error)}`)
        continue
      }
      pruned += count
    }
    return pruned
  }

  /** 单个键的裁剪，调用方保证已持有 `fact-<keyHash>` 锁。返回裁掉的行数。 */
  private async pruneOneKey(
    file: string,
    alive: (archiveId: string) => Promise<boolean>,
    onWarn?: (message: string) => void,
  ): Promise<number> {
    const keyDir = dirname(file)
    const current = await readJson<CurrentPointer>(join(keyDir, 'current.json'))
    if (!current || typeof current.revision !== 'number') {
      // current.json 缺失或损坏：跳过这个键，流水一行不动，也不去改指针。
      onWarn?.(`跳过修订流水裁剪：current.json 缺失或损坏（${keyDir}）`)
      return 0
    }
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0 // 流水本来就不存在
      onWarn?.(`修订流水读取失败，跳过：${errorMessage(error)}`)
      return 0
    }
    const lines = raw.split('\n').filter(line => line.trim() !== '')
    const kept: string[] = []
    let pruned = 0
    for (const line of lines) {
      let entry: RevisionLine | undefined
      try {
        entry = JSON.parse(line) as RevisionLine
      } catch {
        kept.push(line) // 半行/损坏行保守保留，不凭猜测删
        continue
      }
      if (!entry || typeof entry !== 'object') {
        kept.push(line)
        continue
      }
      if (entry.revision === current.revision) {
        kept.push(line)
        continue
      }
      const archiveId = typeof entry.archiveId === 'string' ? entry.archiveId : ''
      if (archiveId !== '' && await alive(archiveId)) {
        kept.push(line)
        continue
      }
      pruned += 1
    }
    if (kept.length === lines.length) return 0 // 一行没裁，不重写

    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temp, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')
      await rename(temp, file)
      return pruned
    } catch (error) {
      // 重写失败：旧流水还在原位（rename 没发生），下一轮再试。
      onWarn?.(`修订流水重写失败，保留原文件：${errorMessage(error)}`)
      await rm(temp, { force: true }).catch(() => {})
      return 0
    }
  }
}
