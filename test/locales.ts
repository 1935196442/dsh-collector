/**
 * 中英文案一致性守卫。
 *
 * 背景：`t('some.key')` 找不到键时界面会显示原始 key（`unknown.key` 那种）。
 * 历史上新增文案只改 zh 不改 en 的情况已经发生过，靠肉眼比对两份对象不可靠。
 * 这里钉死三条：
 *   1. zh 与 en 的键集合完全相同；
 *   2. 同一条文案的插值占位符集合相同（否则一侧 `{s}` 另一侧写死，切换语言就丢参数）；
 *   3. 没有空文案（空串等于「有键但什么都不显示」，比缺键更难排查）。
 */

import assert from 'node:assert/strict'
import { en, zh } from '../src/client/locales.ts'

let passed = 0
function ok(name: string): void {
  passed += 1
  console.log(`PASS ${name}`)
}

function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(match => match[1]))].sort()
}

const zhKeys = Object.keys(zh).sort()
const enKeys = Object.keys(en).sort()

// 1. 键集合相等
const onlyZh = zhKeys.filter(key => !(key in en))
const onlyEn = enKeys.filter(key => !(key in zh))
assert.deepEqual(onlyZh, [], `以下键只在 zh 里，en 缺失：${onlyZh.join(', ')}`)
assert.deepEqual(onlyEn, [], `以下键只在 en 里，zh 缺失：${onlyEn.join(', ')}`)
assert.equal(zhKeys.length, enKeys.length)
ok(`键集合一致：zh/en 各 ${zhKeys.length} 条`)

// 2. 插值占位符一致
const placeholderMismatch: string[] = []
for (const key of zhKeys) {
  if (!(key in en)) continue
  const a = placeholders(zh[key]).join(',')
  const b = placeholders(en[key]).join(',')
  if (a !== b) placeholderMismatch.push(`${key}（zh:{${a}} / en:{${b}}）`)
}
assert.deepEqual(placeholderMismatch, [], `插值占位符不一致：\n${placeholderMismatch.join('\n')}`)
ok('插值占位符一致：切换语言不会丢参数')

// 3. 无空文案
const emptyZh = zhKeys.filter(key => typeof zh[key] !== 'string' || zh[key].trim() === '')
const emptyEn = enKeys.filter(key => typeof en[key] !== 'string' || en[key].trim() === '')
assert.deepEqual(emptyZh, [], `zh 存在空文案：${emptyZh.join(', ')}`)
assert.deepEqual(emptyEn, [], `en 存在空文案：${emptyEn.join(', ')}`)
ok('无空文案：不存在「有键但不显示」的隐性问题')

console.log(`\n${passed} checks passed.`)
