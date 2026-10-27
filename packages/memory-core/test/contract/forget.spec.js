/**
 * 墓碑化（B7 语义）：检索不到，但不可恢复性要诚实。
 *
 * ## 这个文件抓的是什么
 *
 * 早先 MCP 的 `memory_forget` 只做 `index.remove()`：索引行没了，而 markdown
 * 的 frontmatter 仍写着 `status: active`。
 *
 * 后果很具体：**任何"从 markdown 重建索引"的动作都会把它复活**。
 * 而"存储真相是 markdown"正是本项目的设计前提，所以重建不是假想路径 ——
 * 用户升级版本、修索引、跑迁移，都可能触发。
 *
 * 所以这里最重要的那条测试是「新开一个 service 实例，忘掉的记忆仍然不在」。
 * 它同时覆盖两条：
 *
 * - 状态真的写进了 markdown（否则新实例读到的还是 active）
 * - 索引重建路径不会把它捞回来
 *
 * ## B7 的另一半也要钉住
 *
 * "忘掉"**不是**物理删除：正文文件保留，`get()` 按 id 仍读得出。
 * 这不是 bug，是刻意的（见 PHILOSOPHY「明确不做的事」）。
 *
 * @module test/contract/forget.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-forget-'))
  service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
})

afterEach(() => {
  try {
    service.close?.()
  } catch {
    // 有些实现没有 close。
  }
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 写一条记忆并返回 id。
 *
 * @param {string} body
 * @returns {string}
 */
function write(body) {
  const result = service.write({ body, kind: 'fact', scope: 'global', bypassGate: true })
  return result.memory_id
}

/**
 * 召回一条记忆，看它在不在。
 *
 * @param {string} query
 * @param {string} memoryId
 * @returns {boolean}
 */
function recallable(query, memoryId) {
  const result = service.recall({ query, scopes: [{ scope: 'global', scope_key: '' }], k: 20 })
  return result.candidates.some((candidate) => candidate.memory_id === memoryId)
}

describe('forget：状态必须落进 markdown', () => {
  test('frontmatter 变成 tombstoned 且版本 +1', () => {
    const id = write('这条将被忘掉')
    const before = service.get(id)
    assert.equal(before?.status, 'active')

    const result = service.forget(id, { reason: '测试用' })
    assert.equal(result.forgotten, true)
    assert.equal(result.version, Number(before?.version) + 1)

    const after = service.get(id)
    assert.equal(after?.status, 'tombstoned', 'the status must be persisted in the markdown frontmatter')
    assert.equal(after?.version, result.version)
  })

  test('markdown 里确实写着 tombstoned（不只是内存里的）', () => {
    const id = write('写进文件的那条')
    service.forget(id, { reason: '因为' })

    // 找到该 id 的最新文件并看原文。
    const latest = join(home, 'memories', `mem_${id.replace(/^mem_/, '')}.md`)
    // 路径可能是分片的；退一步：扫一遍找包含该 id 的文件。
    const found = existsSync(latest)
      ? latest
      : findByContent(home, id)
    assert.ok(found !== undefined, `no markdown file mentions ${id}`)
    const text = readFileSync(/** @type {string} */ (found), 'utf8')
    assert.match(text, /status:\s*tombstoned/)
    assert.match(text, /forgotten_reason:\s*因为/)
  })

  test('B7 语义：正文仍然读得出（不物理删除）', () => {
    const id = write('正文要留下的内容')
    service.forget(id, { reason: '忘了但别删' })
    const after = service.get(id)
    assert.ok(after !== undefined, 'the markdown file must survive forgetting')
    assert.equal(after?.body, '正文要留下的内容')
  })

  test('忘掉之后不可召回', () => {
    const id = write('会被忘掉的检索目标')
    assert.equal(recallable('检索目标', id), true, '前置条件：忘之前能召回')
    service.forget(id, { reason: '测试' })
    assert.equal(recallable('检索目标', id), false, 'a forgotten memory must leave recall')
  })

  test('重复 forgot 是幂等的（不无限推版本）', () => {
    const id = write('幂等测试')
    const first = service.forget(id, { reason: '第一次' })
    const second = service.forget(id, { reason: '第二次' })
    assert.equal(second.forgotten, true)
    assert.equal(second.version, first.version, 'a second forget must not bump the version again')
    assert.match(String(second.reason), /already tombstoned/)
  })

  test('不存在的 id 返回 forgotten: false，不抛错', () => {
    const result = service.forget('mem_does_not_exist', { reason: 'x' })
    assert.equal(result.forgotten, false)
    assert.match(String(result.reason), /no such memory/)
  })
})

describe('**重建索引不能复活**（这是这条修复的全部意义）', () => {
  test('新开一个 service 实例，忘掉的记忆仍然不在', () => {
    const id = write('不该复活的记忆')

    // 先确认它能被召回，再忘掉。
    assert.equal(recallable('不该复活', id), true)
    service.forget(id, { reason: '永久忘掉' })

    // 关键：**换一个实例**。新实例会从 markdown 重建索引 ——
    // 如果状态没写进 frontmatter，这里就会把它捞回来。
    const reopened = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    try {
      const result = reopened.recall({
        query: '不该复活',
        scopes: [{ scope: 'global', scope_key: '' }],
        k: 20,
      })
      const resurrected = result.candidates.some((candidate) => candidate.memory_id === id)
      assert.equal(
        resurrected,
        false,
        'a tombstoned memory must not come back when the index is rebuilt from markdown',
      )

      // 但它仍然读得出来（B7）。
      assert.equal(reopened.get(id)?.status, 'tombstoned')
    } finally {
      try {
        reopened.close?.()
      } catch {
        // ignore
      }
    }
  })
})

/**
 * 在 home 目录里找第一个提到某 id 的文件。
 *
 * @param {string} dir
 * @param {string} needle
 * @returns {string | undefined}
 */
function findByContent(dir, needle) {
  /** @type {string[]} */
  const stack = [dir]
  while (stack.length > 0) {
    const current = /** @type {string} */ (stack.pop())
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!full.endsWith('.md')) continue
      try {
        if (readFileSync(full, 'utf8').includes(needle)) return full
      } catch {
        // ignore
      }
    }
  }
  return undefined
}
