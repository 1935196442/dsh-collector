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
import {
  EXPECTED_INTERVAL_MINUTES_MAX, EXPECTED_INTERVAL_MINUTES_MIN,
  MAX_BODY_BYTES_MAX, MAX_BODY_BYTES_MIN, MIN_INTERVAL_MS_MIN,
} from '../src/core/limits.ts'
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
      // 资金费率是「按结算点」的时点值，没有周期参数：只有持仓量才需要 interval。
      // 强行给 funding 模板塞一个 interval 会落进适配器的周期白名单校验，
      // 反而把一个不存在的配置项变成「回退告警」。
      if (field === 'interval' && (source as unknown as Record<string, unknown>).dataset === 'funding') continue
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
  // 写全清单而不是只比数量：新增 kind 时必须显式来这里登记，
  // 数量对比只能说「多了/少了」，说不出多的是哪一个。
  assert.deepEqual(
    [...SOURCE_KINDS].sort(),
    ['binance', 'binance-deriv', 'demo', 'eastmoney', 'em-macro', 'em-news', 'em-quote', 'http-json', 'okx', 'okx-deriv'],
    `kind 清单发生变化：${SOURCE_KINDS.join(' / ')}`,
  )
  for (const kind of SOURCE_KINDS) {
    assert.ok(KIND_SPECIFIC_FIELDS[kind] !== undefined, `${kind} 必须登记专属字段表（可以为空）`)
  }
  ok(`判别联合：${SOURCE_KINDS.length} 种 kind 都在专属字段表里登记`)
}

// ---- 8. 质量规则逐项校验 ----------------------------------------------------

{
  // 合法规则原样保留（含原 id，因为 quality.rules 里上报的就是它）。
  const good = normalizeSource({
    ...BASE,
    kind: 'demo',
    rules: [
      { id: 'need-price', kind: 'required', field: 'price' },
      { id: 'price-band', kind: 'range', field: 'price', min: 0, max: 1e6 },
      { id: 'only-max', kind: 'range', field: 'price', max: 100 },
      { id: 'no-jump', kind: 'jump', field: 'price', maxJumpPct: 20 },
      { id: 'ohlc-order', kind: 'invariant', field: 'high', other: 'low', op: 'gte' },
    ],
  })
  assert.ok(good.source, '合法规则不应影响来源本身')
  assert.equal(good.source!.rules!.length, 5, '5 条合法规则都要留下')
  assert.equal(good.source!.rules![1].id, 'price-band', 'id 必须原样保留')
  assert.equal(good.source!.rules![3].maxJumpPct, 20)
  assert.equal(good.source!.rules![4].op, 'gte', 'invariant 的比较方向必须原样保留')
  assert.equal(good.source!.rules![4].other, 'low', 'invariant 的右操作数必须原样保留')

  // 各类坏规则：一律丢弃 + 告警，且不污染其余合法规则。
  const cases: Array<{ name: string; rule: unknown; hint: string }> = [
    { name: '未知 kind', rule: { id: 'r1', kind: 'rnage', field: 'p', min: 1 }, hint: 'kind' },
    { name: 'required 缺 field', rule: { id: 'r2', kind: 'required' }, hint: 'required' },
    { name: 'range 缺 field', rule: { id: 'r3', kind: 'range', min: 1 }, hint: 'range' },
    { name: 'range 的 min 不是数值', rule: { id: 'r4', kind: 'range', field: 'p', min: 'abc' }, hint: 'min' },
    { name: 'range 上下限颠倒', rule: { id: 'r5', kind: 'range', field: 'p', min: 10, max: 1 }, hint: 'min' },
    { name: 'range 无边界', rule: { id: 'r6', kind: 'range', field: 'p' }, hint: 'min' },
    { name: 'jump 缺 maxJumpPct', rule: { id: 'r7', kind: 'jump', field: 'p' }, hint: 'maxJumpPct' },
    { name: 'jump 的 maxJumpPct 为 0', rule: { id: 'r8', kind: 'jump', field: 'p', maxJumpPct: 0 }, hint: 'maxJumpPct' },
    // invariant：三者缺一都会让「恒通过 / 全量拒收」伪装成正常配置，必须逐项卡死。
    { name: 'invariant 缺 field', rule: { id: 'r9', kind: 'invariant', other: 'p', op: 'gte' }, hint: 'field' },
    { name: 'invariant 缺 other', rule: { id: 'r10', kind: 'invariant', field: 'p', op: 'gte' }, hint: 'other' },
    { name: 'invariant 的 other 与 field 相同', rule: { id: 'r11', kind: 'invariant', field: 'p', other: 'p', op: 'gte' }, hint: 'other' },
    { name: 'invariant 的 op 无效', rule: { id: 'r12', kind: 'invariant', field: 'p', other: 'q', op: 'ge' }, hint: 'op' },
    { name: 'invariant 缺 op', rule: { id: 'r13', kind: 'invariant', field: 'p', other: 'q' }, hint: 'op' },
    { name: '缺 id', rule: { kind: 'range', field: 'p', max: 1 }, hint: 'id' },
    { name: '不是对象', rule: 'range', hint: '对象' },
  ]
  for (const item of cases) {
    const { source, warning } = normalizeSource({ ...BASE, kind: 'demo', rules: [item.rule] })
    assert.ok(source, `坏规则不该连累整条来源（${item.name}）`)
    assert.equal(source?.rules?.length, 0, `坏规则必须被丢弃：${item.name}`)
    assert.ok(warning && warning.includes(item.hint), `必须留下告警且提到「${item.hint}」：${item.name}，实际 ${warning}`)
  }

  // 同 id 重复：只留第一条，并在告警里说明。
  const dup = normalizeSource({
    ...BASE,
    kind: 'demo',
    rules: [
      { id: 'same', kind: 'required', field: 'a' },
      { id: 'same', kind: 'required', field: 'b' },
    ],
  })
  assert.equal(dup.source!.rules!.length, 1, '同 id 只保留第一条')
  assert.equal(dup.source!.rules![0].field, 'a')
  assert.ok(dup.warning?.includes('重复'), '重复 id 必须告警')

  // 合法与非法混在一起：只丢坏的。
  const mixed = normalizeSource({
    ...BASE,
    kind: 'demo',
    rules: [
      { id: 'ok1', kind: 'range', field: 'p', min: 0, max: 10 },
      { id: 'bad', kind: 'range', field: 'p', min: 9, max: 1 },
      { id: 'ok2', kind: 'jump', field: 'p', maxJumpPct: 5 },
    ],
  })
  assert.deepEqual(mixed.source!.rules!.map(rule => rule.id), ['ok1', 'ok2'], '只丢弃坏规则')

  // rules 不是数组：整组忽略并告警，来源本身保留。
  const notArray = normalizeSource({ ...BASE, kind: 'demo', rules: { id: 'x' } })
  assert.ok(notArray.source, 'rules 类型错不应丢弃来源')
  assert.equal(notArray.source!.rules!.length, 0)
  assert.ok(notArray.warning?.includes('不是数组'), 'rules 非数组必须告警')

  ok('判别联合：质量规则逐项校验——坏规则丢弃并告警，好规则原样保留')
}

// ---- 9. 数值字段区间钳制：越界钳到边界并告警，合法值原样通过 -------------------

{
  const cases: Array<{ field: 'expectedIntervalMinutes' | 'minIntervalMs' | 'maxBodyBytes'; value: number; clamped: number }> = [
    { field: 'expectedIntervalMinutes', value: 0, clamped: EXPECTED_INTERVAL_MINUTES_MIN },
    { field: 'expectedIntervalMinutes', value: -5, clamped: EXPECTED_INTERVAL_MINUTES_MIN },
    { field: 'expectedIntervalMinutes', value: 5000, clamped: EXPECTED_INTERVAL_MINUTES_MAX },
    { field: 'minIntervalMs', value: -1000, clamped: MIN_INTERVAL_MS_MIN },
    { field: 'maxBodyBytes', value: 0, clamped: MAX_BODY_BYTES_MIN },
    { field: 'maxBodyBytes', value: 1e12, clamped: MAX_BODY_BYTES_MAX },
  ]
  for (const item of cases) {
    const { source, warning } = normalizeSource({ ...BASE, kind: 'demo', [item.field]: item.value })
    assert.ok(source, `越界值不应丢弃整条来源：${item.field}=${item.value}`)
    assert.equal(
      (source as unknown as Record<string, unknown>)[item.field], item.clamped,
      `${item.field}=${item.value} 应钳到 ${item.clamped}`,
    )
    assert.ok(warning && warning.includes(item.field), `必须告警且提到字段 ${item.field}，实际 ${warning}`)
    assert.ok(warning?.includes(String(item.clamped)), `告警要写出钳制后的边界值 ${item.clamped}，实际 ${warning}`)
  }

  // 列表级：告警汇总进 normalizeSources 的 warnings。
  const { sources, warnings } = normalizeSources([{ ...BASE, id: 'clamp', kind: 'demo', expectedIntervalMinutes: 0 }])
  assert.equal(sources.length, 1, '被钳制的来源仍要保留')
  assert.equal(warnings.length, 1, '越界告警要汇总到列表级')
  assert.match(warnings[0], /expectedIntervalMinutes/, '列表级告警字段名要保留')
  ok('区间钳制：越界值钳到边界并留下告警，列表级汇总一致')
}

{
  // 合法值原样通过，不产生额外告警。
  const { source, warning } = normalizeSource({
    ...BASE, kind: 'demo',
    expectedIntervalMinutes: 15,
    minIntervalMs: 2000,
    maxBodyBytes: 5 * 1024 * 1024,
  })
  assert.ok(source)
  assert.equal(source.expectedIntervalMinutes, 15)
  assert.equal(source.minIntervalMs, 2000)
  assert.equal(source.maxBodyBytes, 5 * 1024 * 1024)
  assert.equal(warning, undefined, '合法配置不应产生告警')
  ok('区间钳制：合法值原样通过，零告警')
}

{
  // 未配置的字段保持 undefined：不塞默认值，也不为缺省告警。
  const { source, warning } = normalizeSource({ ...BASE, kind: 'demo' })
  assert.ok(source)
  assert.equal(source.expectedIntervalMinutes, undefined, '缺省的 expectedIntervalMinutes 保持 undefined')
  assert.equal(source.minIntervalMs, undefined, '缺省的 minIntervalMs 保持 undefined')
  assert.equal(source.maxBodyBytes, undefined, '缺省的 maxBodyBytes 保持 undefined')
  assert.equal(warning, undefined, '未配置字段不应告警')
  ok('区间钳制：缺省字段保持 undefined，不塞默认值、不告警')
}

console.log(`\n${passed} source config checks passed.`)
