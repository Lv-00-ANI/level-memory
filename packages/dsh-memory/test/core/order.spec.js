/**
 * 确定性排序的测试 —— 钉住 §4.6 的「确定性契约」。
 *
 * 这组测试的重点不是「排序对不对」，而是**同一输入在任意打乱顺序下都得到
 * 同一输出**。后者才是契约，前者只是常规正确性。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  compareCodePoints,
  compareNumbers,
  compareStringArrays,
  lexicographic,
  stableSort,
  byStringField,
  byNumberField,
  byNumberFieldDesc,
  sumInOrder,
  clamp01,
} from '../../src/core/order.js'

describe('compareCodePoints', () => {
  test('基本顺序', () => {
    assert.equal(compareCodePoints('a', 'b') < 0, true)
    assert.equal(compareCodePoints('b', 'a') > 0, true)
    assert.equal(compareCodePoints('a', 'a'), 0)
  })

  test('前缀短者在前', () => {
    assert.equal(compareCodePoints('ab', 'abc') < 0, true)
  })

  test('BMP 之外的字符按码点序，而非 UTF-16 码元序', () => {
    // U+1F600 (😀) 码点 128512；U+FFFD 码点 65533。
    // 码元序会认为 😀 (D83D...) < U+FFFD；码点序则是 U+FFFD < 😀。
    const emoji = '\u{1F600}'
    const replacement = '\uFFFD'
    assert.equal(compareCodePoints(replacement, emoji) < 0, true, 'U+FFFD must sort before U+1F600 by code point')
  })

  test('中文按码点序稳定', () => {
    const sorted = ['一', '二', '三'].sort(compareCodePoints)
    assert.deepEqual(sorted, ['一', '三', '二'])
  })
})

describe('compareNumbers', () => {
  test('NaN 排在最后', () => {
    assert.equal(compareNumbers(1, NaN) < 0, true)
    assert.equal(compareNumbers(NaN, 1) > 0, true)
    assert.equal(compareNumbers(NaN, NaN), 0)
  })

  test('常规数值', () => {
    assert.equal(compareNumbers(1, 2) < 0, true)
    assert.equal(compareNumbers(2, 1) > 0, true)
    assert.equal(compareNumbers(1, 1), 0)
  })
})

describe('stableSort 的确定性', () => {
  const items = [
    { id: 'c', score: 2 },
    { id: 'a', score: 1 },
    { id: 'b', score: 2 },
    { id: 'd', score: 1 },
  ]
  const comparator = lexicographic([byNumberFieldDesc((item) => item.score), byStringField((item) => item.id)])

  test('相同输入得到相同输出', () => {
    const first = stableSort(items, comparator).map((item) => item.id)
    const second = stableSort(items, comparator).map((item) => item.id)
    assert.deepEqual(first, second)
  })

  test('打乱输入顺序后仍得到同一输出（全序的比较器）', () => {
    const expected = ['b', 'c', 'a', 'd']
    const permutations = [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [1, 3, 0, 2],
      [2, 0, 3, 1],
      [0, 3, 1, 2],
    ]
    for (const permutation of permutations) {
      const shuffled = permutation.map((index) => items[index])
      assert.deepEqual(stableSort(shuffled, comparator).map((item) => item.id), expected)
    }
  })

  test('不修改输入数组', () => {
    const original = items.map((item) => item.id)
    stableSort(items, comparator)
    assert.deepEqual(items.map((item) => item.id), original)
  })

  test('非全序比较器下退化为「保持输入顺序」而不是崩溃', () => {
    // 所有元素比较相等：稳定排序应保持输入顺序。
    const flat = [{ id: 'x' }, { id: 'y' }, { id: 'z' }]
    assert.deepEqual(stableSort(flat, () => 0).map((item) => item.id), ['x', 'y', 'z'])
  })
})

describe('byNumberFieldDesc', () => {
  test('缺失值排在最后，而不是被降序顶到最前', () => {
    const items = [{ v: 1 }, { v: undefined }, { v: 3 }]
    const sorted = stableSort(items, byNumberFieldDesc((item) => item.v))
    assert.deepEqual(sorted.map((item) => item.v), [3, 1, undefined])
  })
})

describe('byStringField', () => {
  test('缺失值排在最后', () => {
    const items = [{ n: 'b' }, { n: undefined }, { n: 'a' }]
    assert.deepEqual(stableSort(items, byStringField((item) => item.n)).map((item) => item.n), ['a', 'b', undefined])
  })
})

describe('sumInOrder', () => {
  test('同一多重集在不同输入顺序下求和结果一致', () => {
    const values = [
      { id: 'a', v: 0.1 },
      { id: 'b', v: 0.2 },
      { id: 'c', v: 0.3 },
      { id: 'd', v: 1e-16 },
    ]
    const comparator = byStringField((item) => item.id)
    const forward = sumInOrder(values, (item) => item.v, comparator)
    const backward = sumInOrder([...values].reverse(), (item) => item.v, comparator)
    assert.equal(forward, backward)
  })

  test('跳过非有限值而不产生 NaN', () => {
    const values = [{ v: 1 }, { v: NaN }, { v: 2 }, { v: Infinity }]
    assert.equal(sumInOrder(values, (item) => item.v), 3)
  })

  test('空集返回 0', () => {
    assert.equal(sumInOrder([], () => 1), 0)
  })
})

describe('clamp01', () => {
  test('钳到 [0,1]', () => {
    assert.equal(clamp01(-1), 0)
    assert.equal(clamp01(0.5), 0.5)
    assert.equal(clamp01(2), 1)
  })

  test('NaN 与 Infinity 都被消掉', () => {
    assert.equal(clamp01(NaN), 0)
    assert.equal(clamp01(Infinity), 1)
    assert.equal(clamp01(-Infinity), 0)
  })
})

describe('compareStringArrays', () => {
  test('逐元素比较，短者在前', () => {
    assert.equal(compareStringArrays(['a'], ['a', 'b']) < 0, true)
    assert.equal(compareStringArrays(['a', 'c'], ['a', 'b']) > 0, true)
    assert.equal(compareStringArrays(['a', 'b'], ['a', 'b']), 0)
  })
})
