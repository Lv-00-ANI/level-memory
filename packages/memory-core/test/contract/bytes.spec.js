/**
 * UTF-8 字节窗口（P1-4）。
 *
 * ## 要钉住什么
 *
 * 1. **绝不切出半个字符**——中文一个字 3 字节，切中间就得到 `�`，
 *    模型读到的是垃圾
 * 2. **续读能完整走完**：把所有窗口拼起来必须逐字节等于原文
 * 3. **截断必须自报**：`truncated` / `total_bytes` / `next_offset` 要如实
 *
 * 第 2 条是最强的一条：它同时证明了"不丢内容"和"不重复内容"。
 *
 * @module test/contract/bytes.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  byteLength,
  describeWindow,
  sliceUtf8,
  truncateUtf8,
} from '../../src/contract/bytes.js'

describe('byteLength', () => {
  test('按 UTF-8 计字节', () => {
    assert.equal(byteLength('abc'), 3)
    assert.equal(byteLength('中文'), 6) // 每字 3 字节
    assert.equal(byteLength('😀'), 4) // astral 平面 4 字节
    assert.equal(byteLength(''), 0)
  })

  test('非字符串安全', () => {
    assert.equal(byteLength(/** @type {any} */ (undefined)), 0)
    assert.equal(byteLength(/** @type {any} */ (null)), 0)
  })
})

describe('sliceUtf8：绝不切出半个字符', () => {
  test('ASCII', () => {
    const window = sliceUtf8('abcdefghij', 0, 4)
    assert.equal(window.text, 'abcd')
    assert.equal(window.truncated, true)
    assert.equal(window.next_offset, 4)
    assert.equal(window.total_bytes, 10)
  })

  test('中文：切在 4 字节处会落在第 2 个字的中间 → 退回到 3', () => {
    // "中文" = 6 字节，每字 3 字节。限制 4 字节时只能给出第一个字。
    const window = sliceUtf8('中文', 0, 4)
    assert.equal(window.text, '中')
    assert.equal(byteLength(window.text), 3, '不能给出半个字')
    assert.equal(window.next_offset, 3)
    assert.equal(window.total_bytes, 6)
  })

  test('emoji（4 字节字符）同样不切碎', () => {
    const window = sliceUtf8('😀😀😀', 0, 6)
    assert.equal(window.text, '😀')
    assert.equal(byteLength(window.text), 4)
    assert.equal(window.next_offset, 4)
  })

  test('限制足够大时不截断', () => {
    const window = sliceUtf8('中文', 0, 100)
    assert.equal(window.text, '中文')
    assert.equal(window.truncated, false)
    assert.equal(window.next_offset, null)
  })

  test('空文本', () => {
    const window = sliceUtf8('', 0, 4096)
    assert.equal(window.text, '')
    assert.equal(window.truncated, false)
    assert.equal(window.next_offset, null)
    assert.equal(window.total_bytes, 0)
  })

  test('offset 落在半个字符里 → 往后对齐到下一个字符起点', () => {
    // "中文" 的字节：中 = E4 B8 AD，文 = E6 96 87。
    // offset=1 落在"中"的中间 → 应对齐到 3（"文"的起点）。
    const window = sliceUtf8('中文', 1, 100)
    assert.equal(window.offset, 3, 'offset 必须被对齐到字符边界')
    assert.equal(window.text, '文')
  })

  test('offset 超出长度 → 空窗口，不抛错', () => {
    const window = sliceUtf8('abc', 999, 10)
    assert.equal(window.text, '')
    assert.equal(window.truncated, false)
    assert.equal(window.next_offset, null)
  })
})

describe('续读能完整走完（最强的一条）', () => {
  /** 各种混合文本。 */
  const SAMPLES = [
    'abc',
    '构建一律使用 pnpm 而不是 npm，因为 lockfile 更严格。',
    '😀 emoji 混排 中文 and ASCII',
    'a'.repeat(1000),
    '中'.repeat(500),
  ]

  for (const [index, sample] of SAMPLES.entries()) {
    test(`样本 ${index + 1}：逐窗口拼起来等于原文`, () => {
      const total = byteLength(sample)
      // 用一个故意不对齐的窗口大小（7 字节），逼出所有边界情况。
      const CHUNK = 7
      let offset = 0
      let assembled = ''
      let rounds = 0

      for (;;) {
        const window = sliceUtf8(sample, offset, CHUNK)
        assembled += window.text
        rounds += 1
        assert.ok(rounds <= total + 2, '窗口循环没有终止——next_offset 没有推进')
        if (window.next_offset === null) break
        assert.ok(
          window.next_offset > offset,
          `next_offset 必须严格推进：${offset} → ${window.next_offset}`,
        )
        offset = window.next_offset
      }

      assert.equal(assembled, sample, '拼接结果必须逐字符等于原文')
      assert.equal(byteLength(assembled), total)
    })
  }
})

describe('truncateUtf8', () => {
  test('等价于从头取一个窗口', () => {
    assert.equal(truncateUtf8('abcdefghij', 4), 'abcd')
    assert.equal(truncateUtf8('中文', 4), '中')
  })

  test('不超限时原样返回', () => {
    assert.equal(truncateUtf8('短', 100), '短')
  })
})

describe('describeWindow：只在真的截断时才提示', () => {
  test('没截断 → 空串（不能撒谎说有更多）', () => {
    assert.equal(describeWindow({ offset: 0, next_offset: null, truncated: false, total_bytes: 10 }), '')
  })

  test('截断了 → 给出范围与续读 offset', () => {
    const note = describeWindow({ offset: 0, next_offset: 4096, truncated: true, total_bytes: 10000 })
    assert.match(note, /truncated/)
    assert.match(note, /4096/)
    assert.match(note, /10000/)
    assert.match(note, /offset=4096/)
  })
})
