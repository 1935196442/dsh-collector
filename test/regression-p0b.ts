/**
 * P0 安全/数据完整性回归测试（第二批）。
 *
 * 1. 半残归档不得让数据永久丢失：meta 在 body 缺、或 body 在 meta 缺，都必须重写。
 * 2. archiveId 不得穿越数据目录：`..`、`.`、空段一律拒绝，正常 id 照常可用。
 * 3. 响应体必须有大小上限：声明超大即拒、流式超大即断。
 *
 * 只跑本地临时目录与本地 HTTP 服务，不发外网请求。
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_MAX_BODY_BYTES, FetchError, fetchText } from '../src/core/fetch.ts'
import type { ArchiveMeta } from '../src/core/contract.ts'
import { FileStore } from '../src/core/store.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

const META: ArchiveMeta = {
  archiveId: 'src/2026-11-30/abc',
  sourceId: 'src',
  category: 'market',
  fetchedAt: '2026-11-30T00:00:00.000Z',
  request: { method: 'GET', url: 'http://example.test/data' },
  bytes: 4,
  sha256: 'x',
  parserVersion: '2.0.0',
  contractVersion: 'collector.fact/v1' as const,
}

// ---- 1. 半残归档必须重写而不是丢弃 -----------------------------------------

{
  const dir = await tempDir('p0-archive-meta-')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const paths = store.archivePaths(META.archiveId)
    await mkdir(join(dir, 'archives', 'src', '2026-11-30'), { recursive: true })
    // 只写 meta，不写 body：模拟 body 写失败/崩溃
    await writeFile(paths.meta, JSON.stringify(META), 'utf8')

    const result = await store.saveArchive(META, Buffer.from('REAL'))
    assert.equal(result.deduped, false, 'meta 在但 body 缺，不能判定为重复')
    const got = await store.readArchive(META.archiveId)
    assert.equal(got.body.toString(), 'REAL', '必须写入真实数据')
    ok('归档：meta 在而 body 缺时重写，数据不会永久丢失')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('p0-archive-body-')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const paths = store.archivePaths(META.archiveId)
    await mkdir(join(dir, 'archives', 'src', '2026-11-30'), { recursive: true })
    // 只写 body，不写 meta：模拟写 meta 前崩溃留下孤儿 body
    await writeFile(paths.body, Buffer.from('ORPHAN'), 'utf8')

    const result = await store.saveArchive(META, Buffer.from('REAL'))
    assert.equal(result.deduped, false, '缺 meta 不能判定为重复')
    const got = await store.readArchive(META.archiveId)
    assert.equal(got.body.toString(), 'REAL', '孤儿 body 应被真实数据覆盖')
    ok('归档：孤儿 body 会被真实数据覆盖')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

{
  const dir = await tempDir('p0-archive-dup-')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const first = await store.saveArchive(META, Buffer.from('FIRST'))
    assert.equal(first.deduped, false, '首次写入不该判重')
    const second = await store.saveArchive(META, Buffer.from('SECOND'))
    assert.equal(second.deduped, true, '完整归档应判为重复')
    const got = await store.readArchive(META.archiveId)
    assert.equal(got.body.toString(), 'FIRST', '重复写入不得改动已有内容')

    const files = await readdir(join(dir, 'archives'), { recursive: true })
    const temps = files.filter(name => name.endsWith('.tmp'))
    assert.equal(temps.length, 0, `不应残留临时文件：${temps.join(',')}`)
    ok('归档：完整归档判重且内容不变，无临时文件残留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 2. archiveId 不得穿越数据目录 -----------------------------------------

{
  const dir = await tempDir('p0-traversal-')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const rootArchives = resolve(join(dir, 'archives'))

    const attacks = [
      '../../etc/passwd', 'a/../../../x', '..', '../', 'a/..', './a', 'a//b', '', 'a/./b/../../..',
    ]
    for (const attack of attacks) {
      assert.throws(
        () => store.archivePaths(attack),
        /非法|逃出/,
        `archiveId ${JSON.stringify(attack)} 必须被拒绝`,
      )
    }
    ok(`归档路径：${attacks.length} 种穿越企图全部被拒绝`)

    const good = [
      'demo/2026-11-30/abcdef0123456789abcdef01',
      'em-news/2026-11-30/x',
      'binance/2026-12-01/aaaaaaaaaaaaaaaaaaaaaaaa',
      'a_b/2026-11-30/a.b-c_d',
    ]
    for (const id of good) {
      const paths = store.archivePaths(id)
      assert.ok(resolve(paths.body).startsWith(rootArchives), `正常 id ${id} 不应被误判：${paths.body}`)
    }
    ok('归档路径：正常 archiveId 仍可用')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 3. 响应体大小上限 -----------------------------------------------------

{
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === '/small') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    if (path === '/declared-large') {
      // 只声明一个超大的 Content-Length，不真的发这么多
      res.writeHead(200, { 'content-length': String(100 * 1024 * 1024) })
      res.write('x')
      return
    }
    if (path === '/stream-huge') {
      // 不声明长度，持续输出，超限必须被中断
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const chunk = Buffer.alloc(64 * 1024, 0x61)
      let sent = 0
      const pump = (): void => {
        while (sent < 200 * 1024 * 1024) {
          sent += chunk.length
          if (!res.write(chunk)) {
            res.once('drain', pump)
            return
          }
        }
        res.end()
      }
      pump()
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`
  try {
    assert.equal(DEFAULT_MAX_BODY_BYTES, 20 * 1024 * 1024, '默认上限应为 20 MiB')

    const small = await fetchText(`${base}/small`, { timeoutMs: 5000, retryLimit: 0 })
    assert.equal(small.body.toString(), '{"ok":true}', '正常小响应不受影响')
    ok('体积上限：正常小响应照常读取')

    const startedAt = Date.now()
    await assert.rejects(
      () => fetchText(`${base}/declared-large`, { timeoutMs: 5000, retryLimit: 0 }),
      (error: unknown) => error instanceof FetchError && error.code === 'BODY_TOO_LARGE',
      '声明的 Content-Length 超限必须直接拒绝',
    )
    assert.ok(Date.now() - startedAt < 2000, '应在声明阶段就拒绝，不应尝试读取')
    ok('体积上限：声明超大 Content-Length 立即拒绝')

    await assert.rejects(
      () => fetchText(`${base}/stream-huge`, { timeoutMs: 20000, retryLimit: 0, maxBodyBytes: 1024 * 1024 }),
      (error: unknown) => error instanceof FetchError && error.code === 'BODY_TOO_LARGE',
      '未声明长度的超大流必须中断',
    )
    ok('体积上限：未声明长度的超大流被中断')

    await assert.rejects(
      () => fetchText(`${base}/stream-huge`, { timeoutMs: 20000, retryLimit: 0, maxBodyBytes: 4096 }),
      (error: unknown) => error instanceof FetchError && error.code === 'BODY_TOO_LARGE',
      '自定义上限必须生效',
    )
    ok('体积上限：自定义 maxBodyBytes 生效')
  } finally {
    server.close()
  }
}

console.log(`\n${passed} regression checks passed.`)
