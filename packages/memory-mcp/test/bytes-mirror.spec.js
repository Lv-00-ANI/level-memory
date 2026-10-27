/**
 * MCP 侧字节窗口镜像必须与 core 一致。
 *
 * `src/server/bytes.js` 是 `memory-core/src/contract/bytes.js` 的镜像——
 * 因为 `memory-mcp` 对 core 的解析是**动态**的（要兼容"根本没有 core"的布局），
 * 而工具表必须在 core 尚未解析出来时就能被构造。
 *
 * 「同一语义两处实现」是本项目最常见的结构性缺陷。允许复制的前提是
 * **有一条测试把两份钉在一起**。这就是那条测试。
 *
 * @module test/bytes-mirror.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { byteLength, describeWindow, sliceUtf8, truncateUtf8 } from '../src/server/bytes.js'
import { resolveCoreModule } from '../src/core-module.js'

const resolved = await resolveCoreModule()

describe('server/bytes.js 镜像与 core 必须逐输入一致', () => {
  test('core 可解析（否则这组守卫是空转）', () => {
    assert.ok(!('error' in resolved), `core 解析失败：${'error' in resolved ? resolved.error : ''}`)
  })

  const TEXTS = [
    '',
    'a',
    'abc',
    '中文',
    '构建一律使用 pnpm 而不是 npm',
    '😀',
    '😀😀 混排 中文 ascii',
    '中'.repeat(100),
    '😀'.repeat(20),
  ]
  const LIMITS = [1, 2, 3, 4, 5, 7, 16, 4096]
  const OFFSETS = [0, 1, 2, 3, 7, 999]

  test('byteLength 一致', () => {
    const core = /** @type {any} */ (resolved.module)
    for (const text of TEXTS) assert.equal(byteLength(text), core.byteLength(text))
  })

  test('sliceUtf8 在全部组合上一致', () => {
    const core = /** @type {any} */ (resolved.module)
    for (const text of TEXTS) {
      for (const offset of OFFSETS) {
        for (const limit of LIMITS) {
          assert.deepEqual(
            sliceUtf8(text, offset, limit),
            core.sliceUtf8(text, offset, limit),
            `sliceUtf8("${text.slice(0, 16)}", ${offset}, ${limit})`,
          )
        }
      }
    }
  })

  test('truncateUtf8 一致', () => {
    const core = /** @type {any} */ (resolved.module)
    for (const text of TEXTS) {
      for (const limit of LIMITS) assert.equal(truncateUtf8(text, limit), core.truncateUtf8(text, limit))
    }
  })

  test('describeWindow 一致', () => {
    const core = /** @type {any} */ (resolved.module)
    const windows = [
      { offset: 0, next_offset: null, truncated: false, total_bytes: 10 },
      { offset: 0, next_offset: 4096, truncated: true, total_bytes: 10000 },
      { offset: 100, next_offset: 200, truncated: true, total_bytes: 900 },
    ]
    for (const window of windows) assert.equal(describeWindow(window), core.describeWindow(window))
  })
})
