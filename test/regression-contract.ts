/**
 * 前后端契约一致性回归。
 *
 * 这条测试存在的理由是一个**真实发生过的缺陷**：
 * `QueryResult` / `QueryFactView` 曾经在 `core/query.ts` 和 `client/data-browse.tsx`
 * 里各写了一份手抄副本，结果漂移了三处 ——
 *   - `category`：core 是 `Category` 字面量联合，前端退化成 `string`
 *   - `filters`：core 是 `QueryInput`，前端退化成 `Record<string, unknown>`
 *   - `source`：core 有，前端**完全没有**（加字段时没同步副本）
 *
 * 第三处最危险：`source` 是「查询走了索引还是回退扫目录」的诊断信号。索引有四条退化路径
 * （文件不存在 / 落后 / 损坏行过多 / 无有效行），任意一条触发查询都**正常返回正确结果**，
 * 只是慢 18 倍。前端读不到这个字段，就等于这个信号不存在 —— 用户只会觉得「插件越来越慢」，
 * 没人会来报 bug。
 *
 * 类型漂移本身在编译期抓不到（两份独立的 interface 各自合法），所以这里用**运行期**手段兜：
 * 造一个真实的查询结果，逐字段核对它确实带着契约要求的全部键。
 * 再加一条静态检查：前端文件里不许再出现 `interface QueryResult` 之类的手抄声明。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runQuery } from '../src/core/query.ts'
import type { QueryFactView, QueryResult } from '../src/core/queryContract.ts'
import { FileStore } from '../src/core/store.ts'
import { normalizeFact } from '../src/core/parse.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

// 仓库根目录。用 fileURLToPath 而不是 URL.pathname —— 后者对中文路径返回百分号编码，
// 在本项目（D:\插件\...）上会直接 ENOENT。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

async function tempDir(tag: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `contract-${tag}-`))
}

/**
 * 契约里 QueryResult 必须有的顶层键。新增字段时**必须**同步加到这张表。
 *
 * 注意这张表只兜运行期（对象上真有这个属性）。类型层的漂移由下面的
 * `RESULT_KEYS_SATISFY` 编译期断言兜 —— 两者缺一不可：
 * 运行期检查抓不到「类型定义里删了字段但实现还在返回它」这种漂移
 * （实测过：删掉 QueryResult.source 的类型声明，运行期 `'source' in result` 仍是 true）。
 */
const RESULT_KEYS = [
  'generatedAt', 'filters', 'total', 'returned', 'truncated',
  'order', 'fields', 'quality', 'facts', 'source',
] as const

/** 契约里 QueryFactView 必须有的键。 */
const FACT_KEYS = [
  'factId', 'revision', 'category', 'sourceId', 'symbol', 'unit', 'naturalKey',
  'observedAt', 'period', 'publishedAt', 'collectedAt', 'ingestedAt',
  'rawArchiveId', 'quality', 'fields',
] as const

// ---- 0. 编译期：契约类型必须真的含有这些键 --------------------------------
//
// 这一段是纯类型代码，`npm run typecheck` 时执行，任何不一致都会让构建失败。
// 必须**双向**检查：
//   - 类型里少了键 → `RESULT_KEYS` 里那个键没被 QueryResult 覆盖 → 报错
//   - 类型里多了键（测试清单没跟上）→ 反向覆盖检查报错
//
// 为什么不用「`type _ = AssertNever<Missing<T,K>>`」那种写法：类型别名是**惰性**的，
// 只要没人真正使用它，TypeScript 根本不会去校验约束 —— 实测过一个多余字段
// 完全不会报错，等于装饰品。这里改成**函数参数**，参数类型不满足就必然报错。

/** 正向：清单里的每个键都必须在 T 里。缺了就落到对象分支，类型不等于 `true` 而报错。 */
type KeysCovered<T, K extends string> = K extends keyof T ? true : { 缺少契约键: K }
/**
 * 反向：T 里的每个键都必须在清单里。
 *
 * ⚠️ 这里**不能**写 `Exclude<keyof T, K> extends never ? true : ...`：
 * 若以 `never` 收尾，`never` 是所有类型的子类型，能赋值给 `true`，断言会静默通过。
 * 所以两个分支都必须返回**具体**类型，不能出现 `never`。
 */
type NoExtraKeys<T, K extends string> =
  [Exclude<keyof T, K>] extends [never] ? true : { 清单漏登记: Exclude<keyof T, K> }

/**
 * 编译期断言的载体。
 *
 * 为什么不用 `function assertTrue<T extends true>()`：TypeScript 函数的泛型参数由调用方
 * 显式给出时必须能通过约束校验，但配合上面那两个条件类型时，约束失败有时不会报错
 * （`never` 逃逸）。用**变量声明 + 显式类型标注**是最可靠的：
 * `const _x: true = <条件类型>` —— 条件类型一旦求值成对象类型，赋值给 `true` 立刻报错。
 */
const _resultKeysCovered: KeysCovered<QueryResult, typeof RESULT_KEYS[number]> = true
const _resultNoExtra: NoExtraKeys<QueryResult, typeof RESULT_KEYS[number]> = true
const _factKeysCovered: KeysCovered<QueryFactView, typeof FACT_KEYS[number]> = true
const _factNoExtra: NoExtraKeys<QueryFactView, typeof FACT_KEYS[number]> = true
// 引用一下，避免 noUnusedLocals 报错；同时保证这四行不会被构建工具摇掉。
void [_resultKeysCovered, _resultNoExtra, _factKeysCovered, _factNoExtra]

// ---- 1. 运行期：真实查询结果的键集合 ---------------------------------------

{
  const dir = await tempDir('shape')
  try {
    const store = new FileStore({ root: dir })
    await store.init()
    const input = normalizeFact(
      {
        naturalKey: 'k-1',
        symbol: 'SH000001',
        unit: 'CNY',
        period: '2026-11-30',
        observedAt: '2026-11-30T00:00:00.000Z',
        publishedAt: '2026-11-30T01:00:00.000Z',
        fields: { close: 1 },
      },
      { sourceId: 'src-1', category: 'market', collectedAt: '2026-11-30T02:00:00.000Z', archiveId: 'arch-1' },
    )
    await store.writeFact({ ...input, quality: { status: 'ok', rules: [] } })

    const result = await runQuery(store, { category: 'market' })

    for (const key of RESULT_KEYS) {
      assert.ok(key in result, `QueryResult 缺少契约字段 ${key}`)
    }
    assert.equal(result.facts.length, 1, '应命中一条事实')
    for (const key of FACT_KEYS) {
      assert.ok(key in result.facts[0], `QueryFactView 缺少契约字段 ${key}`)
    }

    // source 必须是两个合法值之一，且与真实路径一致。
    assert.ok(result.source === 'index' || result.source === 'scan', `source 取值非法：${result.source}`)
    assert.equal(result.source, 'index', '有索引时应走索引路径')

    // filters 必须是回显的 QueryInput 形状，不是空的 Record。
    assert.equal(result.filters.category, 'market', 'filters 必须回显查询条件')

    ok('契约：QueryResult / QueryFactView 的运行期键集合与契约一致')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 2. 静态：前端不许再手抄契约 interface --------------------------------

{
  const clientDir = join(ROOT, 'src', 'client')
  const FORBIDDEN = [
    /interface\s+QueryResult\b/,
    /interface\s+QueryFactView\b/,
    /interface\s+QueryQuality\b/,
    /interface\s+QueryInput\b/,
  ]

  /** 递归收集 .ts/.tsx 源文件。 */
  async function collect(dir: string): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...await collect(full))
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full)
    }
    return out
  }

  const offenders: string[] = []
  for (const file of await collect(clientDir)) {
    const text = await readFile(file, 'utf8')
    for (const pattern of FORBIDDEN) {
      if (pattern.test(text)) offenders.push(`${file.replace(ROOT, '')} → ${pattern.source}`)
    }
  }
  assert.deepEqual(
    offenders, [],
    `前端出现手抄的契约 interface，应改为 import type from '../core/queryContract.ts'：\n${offenders.join('\n')}`,
  )

  ok('契约：前端没有手抄 Query* interface，一律从 core/queryContract.ts 引用')
}

// ---- 3. 静态：契约模块必须是叶子（不引入 Node 内置模块）-------------------

{
  // 这个模块会被浏览器 bundle 引用。类型虽然会被擦除，但只要它引入了 node:fs 之类的值，
  // 一旦有人写出非 type 的 import 就会把 Node 依赖拖进前端。钉死它是纯类型文件。
  const text = await readFile(join(ROOT, 'src', 'core', 'queryContract.ts'), 'utf8')
  const valueImports = text
    .split('\n')
    .filter(line => /^\s*import\s/.test(line) && !/^\s*import\s+type\s/.test(line))
  assert.deepEqual(valueImports, [], `queryContract.ts 只允许 import type，实际：\n${valueImports.join('\n')}`)

  const nodeImports = text.match(/from\s+'node:/g)
  assert.equal(nodeImports, null, 'queryContract.ts 不得引用 node: 内置模块')

  ok('契约：queryContract.ts 是纯类型叶子模块，可安全被前端引用')
}

// ---- 4. 静态边界：core 不得引用 sources/registry ----------------------------

{
  // 防止「运行时兜底」被以后再加回去：core 只依赖 `sources/types` 的类型契约，
  // 适配器工厂必须由装配层（index.ts 或测试）显式注入。core 里一旦出现对 registry
  // 的静态 import 或动态兜底 import，打包就会把适配器实现重新拖进 core，耦合边界失效。
  const coreDir = join(ROOT, 'src', 'core')

  async function collectCore(dir: string): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...await collectCore(full))
      else if (entry.name.endsWith('.ts')) out.push(full)
    }
    return out
  }

  const offenders: string[] = []
  for (const file of await collectCore(coreDir)) {
    const text = await readFile(file, 'utf8')
    for (const line of text.split('\n')) {
      if (/sources\/registry/.test(line) && /^\s*import\b|import\s*\(/.test(line)) {
        offenders.push(`${file.replace(ROOT, '')} → ${line.trim()}`)
      }
    }
  }
  assert.deepEqual(
    offenders, [],
    `core 出现对 sources/registry 的引用，适配器工厂必须由装配层注入：\n${offenders.join('\n')}`,
  )

  ok('架构：src/core 不静态（或动态兜底）引用 sources/registry')
}

console.log(`\n${passed} contract checks passed.`)
