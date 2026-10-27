/**
 * `memory_get` 的截断逻辑（P1-4）。
 *
 * 这段逻辑原本写在工具的 `execute()` 闭包里，只能通过"起一个完整宿主"来测；
 * 而宿主夹具没有写入路径，于是它会**永远没有直接测试**。抽成纯函数后可以
 * 逐字节断言。
 *
 * ## 三条要点
 *
 * 1. 默认 4 KB、硬上限 64 KB
 * 2. 截断必须自报（`truncated` / `body_bytes` / `offset` / `next_offset`）
 * 3. 续读拼起来必须等于原文（这条同时证明不丢、不重）
 *
 * @module test/host/memory-get.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  MEMORY_GET_HARD_MAX_BYTES,
  MEMORY_GET_MAX_BYTES,
  memoryGetPayload,
  renderMemoryGet,
} from '../../src/host/memory-get.js'

/** 造一个假记录。 */
function hit(body, extra = {}) {
  return { kind: 'fact', body, status: 'active', ...extra }
}

describe('memoryGetPayload：默认上限', () => {
  test('短正文原样返回，且不带 next_offset', () => {
    const payload = memoryGetPayload(hit('构建一律使用 pnpm'))
    assert.equal(payload.found, true)
    assert.equal(payload.body, '构建一律使用 pnpm')
    assert.equal(payload.truncated, false)
    assert.equal(payload.next_offset, undefined)
    assert.equal(payload.kind, 'fact')
    assert.equal(payload.status, 'active')
  })

  test('超长正文按 4 KB 截断，并如实报告', () => {
    const body = '中'.repeat(3000) // 9000 字节
    const payload = memoryGetPayload(hit(body))
    assert.equal(payload.truncated, true)
    assert.equal(payload.body_bytes, 9000, 'body_bytes 必须是全文长度')
    assert.ok(Buffer.byteLength(payload.body, 'utf8') <= MEMORY_GET_MAX_BYTES)
    assert.equal(typeof payload.next_offset, 'number')
    assert.equal(payload.offset, 0)
  })

  test('默认上限就是 4096', () => {
    assert.equal(MEMORY_GET_MAX_BYTES, 4096)
  })

  test('硬上限是 65536（再大就不是"读一条记忆"）', () => {
    assert.equal(MEMORY_GET_HARD_MAX_BYTES, 65536)
    const body = '中'.repeat(100000) // 30 万字节
    const payload = memoryGetPayload(hit(body), { max_bytes: 10_000_000 })
    assert.ok(Buffer.byteLength(payload.body, 'utf8') <= MEMORY_GET_HARD_MAX_BYTES)
    assert.equal(payload.body_bytes, 300_000)
  })
})

describe('memoryGetPayload：续读', () => {
  test('逐窗口拼起来等于原文', () => {
    const body = '构建一律使用 pnpm 而不是 npm。' + '中'.repeat(500) + '😀😀 tail'
    let offset = 0
    let assembled = ''
    // 轮数上限按最坏情况算：总字节 / 每轮最小推进（1 字节）+ 余量。
    // 早先写死 200，而 1500 字节按 7 字节/轮需要 224 轮 —— 测试自己先耗尽了。
    const maxRounds = Buffer.byteLength(body, 'utf8') + 10
    for (let round = 0; round < maxRounds; round += 1) {
      const payload = memoryGetPayload(hit(body), { offset, max_bytes: 7 })
      assembled += payload.body
      if (payload.next_offset === undefined) break
      assert.ok(payload.next_offset > offset, 'next_offset 必须推进')
      offset = payload.next_offset
    }
    assert.equal(assembled, body)
  })

  test('offset 落在半个字符里会被对齐（不吐半个字）', () => {
    // "中" = 3 字节；offset=1 落在它中间。
    const payload = memoryGetPayload(hit('中文'), { offset: 1, max_bytes: 100 })
    assert.equal(payload.offset, 3, 'offset 必须被对齐到字符边界')
    assert.equal(payload.body, '文')
  })

  test('offset 超出长度 → 空正文，不抛错', () => {
    const payload = memoryGetPayload(hit('短'), { offset: 999 })
    assert.equal(payload.body, '')
    assert.equal(payload.truncated, false)
  })
})

describe('memoryGetPayload：找不到', () => {
  test('undefined / null 都返回 found: false', () => {
    assert.deepEqual(memoryGetPayload(undefined), { found: false })
    assert.deepEqual(memoryGetPayload(null), { found: false })
  })
})

describe('renderMemoryGet：只在真的截断时才提示续读', () => {
  test('没截断 → 不含 truncated 字样', () => {
    const text = renderMemoryGet(memoryGetPayload(hit('短记忆')))
    assert.ok(text.includes('[fact] 短记忆'))
    assert.ok(text.includes('status: active'))
    assert.ok(!text.includes('truncated'), '没截断却说"还有更多"是撒谎')
  })

  test('截断了 → 给出范围与续读 offset', () => {
    const text = renderMemoryGet(memoryGetPayload(hit('中'.repeat(3000))))
    assert.ok(text.includes('[truncated]'))
    assert.match(text, /continue with offset=\d+/)
  })

  test('找不到 → 明确说没有', () => {
    assert.equal(renderMemoryGet({ found: false }), 'No memory exists at that address.')
  })
})
