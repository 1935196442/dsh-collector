/**
 * P1 回归测试：四个已修复缺陷的固定用例，防止回退。
 *
 * 1. 导出撞名覆盖：同一秒导出两次，第二次不能盖掉第一次。
 * 2. 写锁超时：等待超时必须报错放弃，不能删掉别人的锁硬写。
 * 3. 写队列泄漏：串行队列跑完要释放，不能随 key 数量无限增长。
 * 4. RPC 鉴权：peer 缺失必须拒绝，不能当成 owner 放行。
 *
 * 只跑本地临时目录，不发网络请求。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCsv, buildJson, writeExportUnique } from '../src/core/export.ts'
import type { QueryResult } from '../src/core/query.ts'
import { FileStore } from '../src/core/store.ts'
import { createCollectorRpc } from '../src/ui/rpc.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function tempDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'collector-p1-'))
}

function sampleResult(symbol = 'BTCUSDT'): QueryResult {
  return {
    total: 1,
    returned: 1,
    truncated: false,
    fields: ['close'],
    quality: { ok: 1, suspicious: 0 },
    filters: { category: 'market', symbol },
    facts: [
      {
        factId: 'f1',
        category: 'market',
        sourceId: 'demo',
        symbol,
        unit: 'USDT',
        observedAt: '2026-11-30T00:00:00.000Z',
        period: '2026-11-30',
        publishedAt: null,
        revision: 1,
        quality: { status: 'ok', notes: [] },
        fields: { close: 100 },
      } as unknown as QueryResult['facts'][number],
    ],
  } as unknown as QueryResult
}

// ---- 1. 导出绝不覆盖 -------------------------------------------------------

{
  const dir = await tempDir()
  try {
    const result = sampleResult()
    const first = await writeExportUnique(dir, buildCsv(result))
    // 同一 payload 再写两次：文件名（含秒级时间戳）完全相同，必须顺延序号。
    const second = await writeExportUnique(dir, buildCsv(result))
    const third = await writeExportUnique(dir, buildCsv(result))

    assert.notEqual(second.filename, first.filename, '同秒第二次导出不能沿用第一次的文件名')
    assert.notEqual(third.filename, second.filename, '同秒第三次导出不能沿用第二次的文件名')
    assert.match(second.filename, /-1\.csv$/, `第二次应落到 -1.csv，实际 ${second.filename}`)
    assert.match(third.filename, /-2\.csv$/, `第三次应落到 -2.csv，实际 ${third.filename}`)

    const files = await readdir(dir)
    assert.equal(files.length, 3, `应落盘 3 个文件，实际 ${files.length} 个：${files.join(',')}`)
    // 三个文件内容都完整（没被截断或互相覆盖）。
    for (const name of [first.filename, second.filename, third.filename]) {
      const text = await readFile(join(dir, name), 'utf8')
      assert.ok(text.startsWith('\uFEFF'), `${name} 应保留 UTF-8 BOM`)
      assert.ok(text.includes('BTCUSDT'), `${name} 内容应完整`)
    }
    ok('导出：同秒连续导出顺延 -1/-2，绝不覆盖已有文件（P1-1）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir()
  try {
    // 预置一个同名文件（模拟上一次已导出），wx 必须拒绝覆盖它。
    const payload = buildJson(sampleResult())
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, payload.filename), 'IMPORTANT-OLD-CONTENT', 'utf8')
    const written = await writeExportUnique(dir, payload)
    assert.notEqual(written.filename, payload.filename, '已存在的同名文件不能被复用')
    const old = await readFile(join(dir, payload.filename), 'utf8')
    assert.equal(old, 'IMPORTANT-OLD-CONTENT', '已有文件内容必须原封不动')
    ok('导出：已存在的同名文件保持原样，新数据另存（P1-1）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  // 文件名特征：不同 symbol 的导出不应撞名。
  const a = buildCsv(sampleResult('BTCUSDT')).filename
  const b = buildCsv(sampleResult('ETHUSDT')).filename
  assert.notEqual(a, b, `不同标的的文件名必须可区分：${a} vs ${b}`)
  assert.ok(a.includes('BTCUSDT'), `文件名应含标的：${a}`)
  assert.ok(!/[\\/:*?"<>|]/.test(a), `文件名不能含非法字符：${a}`)
  ok('导出：文件名含标的与来源特征，不同筛选条件不撞名（P1-1）')
}

// ---- 2. 写锁超时不得硬写 ---------------------------------------------------

{
  const dir = await tempDir()
  try {
    const store = new FileStore({ root: dir })
    const lockDir = join(dir, 'locks', 'hold.lock')
    await mkdir(lockDir, { recursive: true })
    // 手工持有一个新鲜的（非过期）外部锁，模拟另一个进程正在写。
    const before = Date.now()
    await assert.rejects(
      () => (store as unknown as {
        acquireFileLock(name: string, timeoutMs?: number): Promise<() => Promise<void>>
      }).acquireFileLock('hold', 120),
      /超时/,
      '等待他人持有的锁超时，必须报错放弃，不能删锁硬写',
    )
    const elapsed = Date.now() - before
    assert.ok(elapsed >= 100, `应实际等待过锁（约 120ms），实际 ${elapsed}ms`)
    // 关键：别人的锁必须还在，不能被"抢占"式删除。
    const still = await readdir(join(dir, 'locks'))
    assert.deepEqual(still, ['hold.lock'], `他人持有的锁必须保留，实际：${still.join(',')}`)
    ok('写锁：等待超时报错放弃，不删除他人持有的锁（P1-2）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir()
  try {
    const store = new FileStore({ root: dir })
    const lockDir = join(dir, 'locks', 'stale.lock')
    await mkdir(lockDir, { recursive: true })
    // 把锁目录的 mtime 推到 2 分钟前，模拟持有者已崩溃留下的死锁。
    const old = new Date(Date.now() - 120_000)
    await (await import('node:fs/promises')).utimes(lockDir, old, old)

    const release = await (store as unknown as {
      acquireFileLock(name: string, timeoutMs?: number): Promise<() => Promise<void>>
    }).acquireFileLock('stale', 300)
    assert.equal(typeof release, 'function', '过期锁应能被回收并获取成功')
    await release()
    const left = await readdir(join(dir, 'locks')).catch(() => [])
    assert.equal(left.length, 0, `释放后不应残留锁目录，实际：${left.join(',')}`)
    ok('写锁：崩溃遗留的过期锁能被回收，不会永久卡死（P1-2）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 3. 写队列跑完必须释放 -------------------------------------------------

{
  const dir = await tempDir()
  try {
    const store = new FileStore({ root: dir })
    const queues = (store as unknown as { queues: Map<string, unknown> }).queues
    assert.ok(queues instanceof Map, 'store 应使用 Map 管理串行队列')

    const lock = store as unknown as {
      withLock<T>(name: string, task: () => Promise<T>): Promise<T>
    }
    // 串行跑 20 个不同 key，全部完成后队列必须清空。
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => lock.withLock(`k${i}`, async () => i)),
    )
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(queues.size, 0, `队列跑完必须释放，实际仍残留 ${queues.size} 个：${[...queues.keys()].join(',')}`)

    // 同一个 key 连续 50 次也不能累积。
    for (let i = 0; i < 50; i += 1) await lock.withLock('same', async () => i)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(queues.size, 0, `同 key 反复调用后队列必须释放，实际残留 ${queues.size} 个`)
    ok('写队列：任务完成后条目被清理，不随调用次数增长（P1-3）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir()
  try {
    const store = new FileStore({ root: dir })
    const queues = (store as unknown as { queues: Map<string, unknown> }).queues
    const lock = store as unknown as {
      withLock<T>(name: string, task: () => Promise<T>): Promise<T>
    }
    // 任务抛错也必须释放队列，否则一次失败会永久占位。
    await assert.rejects(() => lock.withLock('boom', async () => { throw new Error('boom') }), /boom/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(queues.size, 0, `任务失败后队列也必须释放，实际残留 ${queues.size} 个`)
    ok('写队列：任务抛错后条目同样被清理（P1-3）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 4. RPC 鉴权默认拒绝 ---------------------------------------------------

{
  const rpc = createCollectorRpc({
    engine: async () => { throw new Error('不该被调用') },
    version: 'test',
    logger: { warn() {} },
  })

  const noPeer = await rpc('overview', {}) as { ok: boolean; error?: { code: string } }
  assert.equal(noPeer.ok, false, 'peer 缺失时必须拒绝')
  assert.equal(noPeer.error?.code, 'collector/forbidden', `应返回 forbidden，实际 ${noPeer.error?.code}`)

  const nullPeer = await rpc('overview', {}, undefined, null) as { ok: boolean; error?: { code: string } }
  assert.equal(nullPeer.ok, false, 'peer 为 null 时必须拒绝')

  const guest = await rpc('overview', {}, undefined, { principal: { kind: 'guest' } }) as { ok: boolean }
  assert.equal(guest.ok, false, '普通 peer 必须拒绝')

  const emptyKind = await rpc('overview', {}, undefined, {}) as { ok: boolean }
  assert.equal(emptyKind.ok, false, 'kind 缺失的 peer 必须拒绝')

  ok('RPC 鉴权：peer 缺失/为空/非 owner 一律拒绝，默认不做放行（P1-4）')
}

{
  // owner 仍然必须能通过：拒绝逻辑不能把主人也挡在外面。
  let called = false
  const rpc = createCollectorRpc({
    engine: async () => {
      called = true
      return {
        status: async () => ({ ok: true }),
        archives: async () => [],
        executions: async () => [],
        dataDir: '/tmp/x',
      } as never
    },
    version: 'test',
    logger: { warn() {} },
  })
  const owner = await rpc('overview', {}, undefined, { principal: { kind: 'owner' } }) as { ok: boolean }
  assert.equal(owner.ok, true, `owner 必须放行，实际 ${JSON.stringify(owner)}`)
  assert.ok(called, 'owner 调用应真正触达引擎')
  ok('RPC 鉴权：owner 仍可正常访问，未被误伤（P1-4）')
}

console.log(`\n${passed} regression checks passed.`)
