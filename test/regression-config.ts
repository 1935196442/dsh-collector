/**
 * 来源配置判别联合回归：按 kind 校验字段。
 *
 * 判别联合的价值一半在编译期（switch 收窄，registry 的穷尽检查会报错），
 * 另一半在运行期 —— 配置是手写的 JSON，编译器管不到。这里只钉运行期那一半：
 * 1. 未知 kind 被丢弃并告警，不会变成运行时「未知来源类型」崩溃；
 * 2. 与本 kind 无关的专属字段被剔除并告警（不再是静默忽略）；
 * 3. 必填专属字段缺失（http-json 的 endpoint）被丢弃；
 * 4. 合法配置原样通过，顺序与内容都不变；
 * 5. id 重复时只保留第一个。
 *
 * 只跑纯函数，不碰磁盘、不发网络请求。
 */

import assert from 'node:assert/strict'
import { normalizeSource, normalizeSources } from '../src/core/settings.ts'
import { DEFAULT_SOURCES } from '../src/sources/templates.ts'
import { KIND_SPECIFIC_FIELDS, SOURCE_KINDS } from '../src/sources/types.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

const BASE = { id: 'x', label: 'X', category: 'market', enabled: true }

// ---- 1. 预置模板全部合法 ----------------------------------------------------

{
  const { sources, warnings } = normalizeSources(DEFAULT_SOURCES)
  assert.equal(sources.length, DEFAULT_SOURCES.length, '预置模板不应有任何一个被丢弃')
  assert.deepEqual(warnings, [], `预置模板不应产生告警，实际：${warnings.join('；')}`)
  // 每个预置来源都必须真的带有自己 kind 的专属字段（否则默认值其实来自适配器兜底，
  // 页面上显示的配置就是假的）。
  for (const source of DEFAULT_SOURCES) {
    const specific = KIND_SPECIFIC_FIELDS[source.kind]
    for (const field of specific) {
      if (field === 'unit') continue
      assert.ok(
        (source as unknown as Record<string, unknown>)[field] !== undefined,
        `预置来源 ${source.id}（${source.kind}）应显式配置 ${field}`,
      )
    }
  }
  ok('判别联合：预置模板全部合法，且各自带齐专属字段')
}

// ---- 2. 未知 kind -----------------------------------------------------------

{
  const { source, warning } = normalizeSource({ ...BASE, kind: 'no-such-kind' })
  assert.equal(source, undefined, '未知 kind 必须丢弃')
  assert.match(warning ?? '', /未知 kind/, '告警要说明是 kind 不认识')

  const { sources, warnings } = normalizeSources([
    { ...BASE, id: 'a', kind: 'no-such-kind' },
    { ...BASE, id: 'b', kind: 'demo' },
  ])
  assert.equal(sources.length, 1, '只保留合法的那一个')
  assert.equal(sources[0].id, 'b', '合法来源不能被一并丢掉')
  assert.equal(warnings.length, 1, '丢弃要留下一条告警，不能静默')
  ok('判别联合：未知 kind 被丢弃且留下告警，其余来源不受影响')
}

// ---- 3. 与本 kind 无关的专属字段 --------------------------------------------

{
  // 早先：给 binance 来源手写 secid/klt，编译器不拦、运行时静默忽略，配错了要等采不到数据才发现。
  const { source, warning } = normalizeSource({
    ...BASE, kind: 'binance', symbol: 'ETHUSDT', secid: '1.000001', klt: 101, column: '344',
  })
  assert.ok(source, '来源本身仍然合法，只是多余字段被剔除')
  const record = source as unknown as Record<string, unknown>
  assert.equal(record.symbol, 'ETHUSDT', '本 kind 的字段必须保留')
  assert.equal(record.secid, undefined, 'secid 不适用于 binance，必须剔除')
  assert.equal(record.klt, undefined, 'klt 不适用于 binance，必须剔除')
  assert.equal(record.column, undefined, 'column 不适用于 binance，必须剔除')
  assert.match(warning ?? '', /secid/, '告警要指出具体是哪些字段')
  assert.match(warning ?? '', /忽略/, '告警要说明处理方式')

  // 反向：eastmoney 带 symbol 同样要被剔除。
  const em = normalizeSource({ ...BASE, kind: 'eastmoney', secid: '1.000001', symbol: 'BTCUSDT' })
  assert.equal((em.source as unknown as Record<string, unknown>).symbol, undefined, 'symbol 不适用于 eastmoney')
  ok('判别联合：非本 kind 的专属字段被剔除并告警，不再是静默忽略')
}

// ---- 4. 必填专属字段缺失 ----------------------------------------------------

{
  const { source, warning } = normalizeSource({ ...BASE, kind: 'http-json' })
  assert.equal(source, undefined, 'http-json 缺 endpoint 必须丢弃')
  assert.match(warning ?? '', /endpoint/, '告警要指出缺哪个字段')

  const filled = normalizeSource({ ...BASE, kind: 'http-json', endpoint: 'https://example.com/a' })
  assert.ok(filled.source, '填了 endpoint 就应通过')
  assert.equal((filled.source as { endpoint?: string }).endpoint, 'https://example.com/a')
  ok('判别联合：必填专属字段缺失时丢弃，填了就通过')
}

// ---- 5. 公共字段的归一化 ----------------------------------------------------

{
  const { source } = normalizeSource({
    id: 'n1', label: 'N', kind: 'em-news', category: 'news', enabled: 1 as unknown as boolean,
    expectedIntervalMinutes: '30', minIntervalMs: 1500, rules: undefined,
  })
  assert.ok(source, '带合法 kind 与 label 就应通过')
  assert.equal(source.enabled, false, 'enabled 只认严格 true，其他一律 false')
  assert.equal(source.category, 'news')
  assert.equal(source.expectedIntervalMinutes, 30, '数字串要转成数字')
  assert.deepEqual(source.rules, [], 'rules 缺省补空数组，不能是 undefined')

  // category 非法时回落 market 而不是留下脏值。
  const bad = normalizeSource({ ...BASE, kind: 'demo', category: 'not-a-category' })
  assert.equal(bad.source?.category, 'market', '非法类别回落到 market')
  ok('判别联合：公共字段（enabled/category/rules/数字串）归一化正确')
}

// ---- 6. 列表级规则：顺序与 id 去重 ------------------------------------------

{
  const { sources, warnings } = normalizeSources([
    { ...BASE, id: 'dup', kind: 'demo' },
    { ...BASE, id: 'other', kind: 'demo' },
    { ...BASE, id: 'dup', kind: 'binance' },
  ])
  assert.deepEqual(sources.map(s => s.id), ['dup', 'other'], '保持顺序，重复 id 只留第一个')
  assert.equal(sources[0].kind, 'demo', '保留的是第一个出现的那个')
  assert.equal(warnings.length, 1, '重复 id 要有告警')
  assert.match(warnings[0], /重复/, '告警要说明是重复')

  // 非数组输入不该炸。
  assert.deepEqual(normalizeSources(undefined).sources, [], 'undefined 输入返回空数组')
  assert.deepEqual(normalizeSources({} as unknown as unknown[]).sources, [], '非数组输入返回空数组')
  assert.deepEqual(normalizeSources([null, 42, 'str']).sources, [], '非对象项被丢弃')
  ok('判别联合：保持配置顺序、id 去重、非数组输入不炸')
}

// ---- 7. kind 清单自洽 --------------------------------------------------------

{
  assert.equal(SOURCE_KINDS.length, 7, `当前应有 7 种 kind，实际 ${SOURCE_KINDS.length}`)
  for (const kind of SOURCE_KINDS) {
    assert.ok(KIND_SPECIFIC_FIELDS[kind] !== undefined, `${kind} 必须登记专属字段表（可以为空）`)
  }
  ok(`判别联合：${SOURCE_KINDS.length} 种 kind 都在专属字段表里登记`)
}

console.log(`\n${passed} source config checks passed.`)
