/**
 * 字节窗口的镜像必须与 core 一致。
 *
 * 本插件的 `src/core/bytes.js` 是 `memory-core` 同名模块的**镜像**——
 * 因为 core 对本插件是**可选**的（只有 `backend/bridge.js` 用动态 import
 * 去接），而 `memory_get` 的 `execute()` 是同步的，没法 await 动态 import。
 *
 * 「同一语义两处实现」是这个项目里出现最多的结构性缺陷。允许复制的前提是
 * **有一条测试把两份钉在一起**。这就是那条测试。
 *
 * 比对方式是逐一输入比对**输出**，而不是比对源码文本：
 * 源码可以为了注释不同而不同，但行为必须一致。
 *
 * @module test/core/bytes-mirror.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { byteLength, describeWindow, sliceUtf8, truncateUtf8 } from '../../src/core/bytes.js'
import { resolveCoreModule } from '../../src/backend/bridge.js'

/** core 模块（可能解析不出来——那本身就是一条信息）。 */
const resolved = await resolveCoreModule()

describe('bytes.js 镜像与 core 必须逐输入一致', () => {
  test('core 可解析（否则这组守卫是空转）', () => {
    assert.ok(
      !('error' in resolved),
      `core 解析失败，无法做一致性校验：${'error' in resolved ? resolved.error : ''}`,
    )
  })

  /** 覆盖 ASCII / 中文 / emoji / 混合 / 边界。 */
  const TEXTS = [
    '',
    'a',
    'abc',
    'abcdefghij',
    '中文',
    '构建一律使用 pnpm 而不是 npm',
    '😀',
    '😀😀 混排 中文 ascii',
    'a'.repeat(100),
    '中'.repeat(100),
    '😀'.repeat(20),
  ]

  /** 覆盖极小、不对齐、极大。 */
  const LIMITS = [1, 2, 3, 4, 5, 7, 16, 4096]
  /** 覆盖起点。 */
  const OFFSETS = [0, 1, 2, 3, 7, 999]

  test('byteLength 一致', () => {
    const core = /** @type {any} */ (resolved.module)
    for (const text of TEXTS) {
      assert.equal(byteLength(text), core.byteLength(text), `byteLength("${text.slice(0, 20)}")`)
    }
  })

  test('sliceUtf8 在全部 (text, offset, limit) 组合上一致', () => {
    const core = /** @type {any} */ (resolved.module)
    for (const text of TEXTS) {
      for (const offset of OFFSETS) {
        for (const limit of LIMITS) {
          const local = sliceUtf8(text, offset, limit)
          const expected = core.sliceUtf8(text, offset, limit)
          assert.deepEqual(
            local,
            expected,
            `sliceUtf8("${text.slice(0, 20)}", ${offset}, ${limit}) 不一致`,
          )
        }
      }
    }
  })

  test('truncateUtf8 一致', () => {
    const core = /** @type {any} */ (resolved.module)
    for (const text of TEXTS) {
      for (const limit of LIMITS) {
        assert.equal(truncateUtf8(text, limit), core.truncateUtf8(text, limit), `truncateUtf8(${limit})`)
      }
    }
  })

  test('describeWindow 一致', () => {
    const core = /** @type {any} */ (resolved.module)
    const windows = [
      { offset: 0, next_offset: null, truncated: false, total_bytes: 10 },
      { offset: 0, next_offset: 4096, truncated: true, total_bytes: 10000 },
      { offset: 4096, next_offset: null, truncated: false, total_bytes: 4096 },
      { offset: 100, next_offset: 200, truncated: true, total_bytes: 900 },
    ]
    for (const window of windows) {
      assert.equal(describeWindow(window), core.describeWindow(window), JSON.stringify(window))
    }
  })
})
