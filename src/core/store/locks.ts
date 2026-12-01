/**
 * 写入串行化：进程内队列 + 跨进程目录锁。
 *
 * 从 store.ts 拆出来单独看，是因为这两件事的失败模式完全不同：
 * 进程内队列是「同一实例的并发」，跨进程锁是「多个实例抢同一文件」，
 * 两者的超时语义、放弃策略、可恢复性都不一样，混在 FileStore 里很难看清。
 */

import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureDir, sleep } from '../util.ts'

/** 等锁上限：超时放弃本次写入，而不是抢锁。一次采集失败可重试，数据写坏不可逆。 */
export const LOCK_TIMEOUT_MS = 5_000

/** 锁目录超过此时长未更新，视为持有者进程已消失的遗留锁，允许清理一次。 */
export const STALE_LOCK_MS = 60_000

/**
 * 进程内串行队列。
 *
 * 注意：队列只用于「本进程内的串行」，任务跑完必须把该键从 Map 移除，
 * 否则每个见过的自然键都会永久占一条 Promise 链 —— 采了 5 万个键就长期挂 5 万条。
 * 用 finally 清理，并在清理前比对「当前登记的尾指针是否仍是自己」，
 * 避免把后来者的登记误删（并发排队时 tail 可能已经被下一任务替换）。
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  run<T>(name: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(name) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(name, tail)
    void tail.finally(() => {
      // 只有当自己仍是队尾时才清理；否则说明后面还有排队的任务，不能删。
      if (this.tails.get(name) === tail) this.tails.delete(name)
    })
    return run
  }

  /** 仅供测试与诊断：当前还在排队的键数量。正常情况下应长期为 0。 */
  get size(): number {
    return this.tails.size
  }
}

/**
 * 跨进程文件锁：用 mkdir 的原子性做「独占创建」。
 *
 * 超时策略：等满 timeoutMs 仍拿不到锁就放弃并抛错，由本次采集记为失败。
 * 早先的实现是「超时就 rm 掉别人的锁再抢」——那是夺锁，不是超时：
 * 原持有者毫不知情，两边同时写 current.json，可能都算出同一个 revision。
 * 数据损坏比一次采集失败严重得多，所以宁可失败也不抢。
 *
 * 陈旧锁：若锁目录的 mtime 超过 STALE_LOCK_MS（持有者已崩溃/进程被杀），
 * 视为遗留锁并清理一次，避免永久卡死。
 */
export async function acquireFileLock(
  root: string,
  name: string,
  timeoutMs = LOCK_TIMEOUT_MS,
): Promise<() => Promise<void>> {
  const locksDir = join(root, 'locks')
  const dir = join(locksDir, `${name}.lock`)
  const deadline = Date.now() + timeoutMs
  // 注意：这里绝不能传 recursive:true。mkdir 带 recursive 时若目录已存在会静默成功，
  // 锁就完全失效了 —— 两个进程都会"创建成功"然后同时写。必须靠裸 mkdir 的 EEXIST 做互斥。
  await ensureDir(locksDir)
  for (;;) {
    try {
      await mkdir(dir)
      return async () => { await rm(dir, { recursive: true, force: true }) }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error

      // 只在锁确实「陈旧」时才清理：持有者进程可能已不存在。
      if (await isStaleLock(dir)) {
        await rm(dir, { recursive: true, force: true })
        continue
      }

      if (Date.now() > deadline) {
        throw new Error(`获取写锁超时（${timeoutMs}ms）：${name}。为避免并发写坏数据，本次写入已放弃`)
      }
      await sleep(25)
    }
  }
}

/** 锁目录超过 STALE_LOCK_MS 没有更新，认为持有者已消失。 */
async function isStaleLock(dir: string): Promise<boolean> {
  try {
    const info = await stat(dir)
    return Date.now() - info.mtimeMs > STALE_LOCK_MS
  } catch (error) {
    // stat 失败（已被别人删掉）时交给下一轮循环重试抢锁。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
