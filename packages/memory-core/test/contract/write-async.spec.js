/**
 * writeAsync 测试 —— 验证"先修正、后闸门"的顺序确实成立。
 *
 * 这个顺序是本设计最容易出错的地方：
 * - 反了（先闸门后修正）：粗但有效的内容会被判定为"模式匹配到了"而入库，
 *   没享受到修正的去噪；
 * - 或者更糟：修正让模型有机会绕过闸门。
 *
 * @module test/contract/write-async.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mc-async-'))
  service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
  service.open()
})

afterEach(() => {
  service.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

/** 造一个模型返回。 */
function modelReturning(payload) {
  return async () => JSON.stringify(payload)
}

describe('writeAsync：没有模型时与 write 等价', () => {
  test('行为一致（不传 complete）', async () => {
    const result = await service.writeAsync(
      { body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', scope_key: 's1' },
      { turn: 1 },
    )
    assert.equal(result.decision.action, 'accept')
    assert.equal(result.revised, false)
    assert.ok(result.memory_id !== undefined)
  })
})

describe('writeAsync：修正在闸门之前', () => {
  test('模型精炼正文后，落盘的是精炼版', async () => {
    const result = await service.writeAsync(
      {
        body: '呃，我想说的是，我们的构建其实就是用 pnpm 的，就不要用 npm 了吧，嗯，就这样。',
        kind: 'preference',
        scope_key: 's1',
      },
      {
        turn: 1,
        complete: modelReturning({
          body: '构建一律使用 pnpm，不要用 npm。',
          length: 'short',
          structure: 'unformatted',
          facets: ['domain:build', 'tool:pnpm'],
        }),
      },
    )
    assert.equal(result.revised, true)
    const stored = service.get(/** @type {string} */ (result.memory_id))
    assert.equal(stored?.body, '构建一律使用 pnpm，不要用 npm。')
    assert.deepEqual(stored?.facets, ['domain:build', 'tool:pnpm'])
  })

  test('模型给出的档位被采纳', async () => {
    const longBody = '这是一份配置说明。'.repeat(30)
    const result = await service.writeAsync(
      { body: longBody, kind: 'fact', scope_key: 's1' },
      {
        turn: 1,
        complete: modelReturning({
          body: longBody,
          // 模型判定为 short（虽然内容长，但也许信息密度低）
          length: 'short',
          structure: 'unformatted',
          facets: [],
        }),
      },
    )
    const row = service.index.get(/** @type {string} */ (result.memory_id))
    assert.equal(row?.length_tier, 'short', 'the model tier must win over the deterministic guess')
  })

  test('**闸门仍是最终裁决**：模型修正后该丢的仍然丢', async () => {
    const result = await service.writeAsync(
      { body: '好的', kind: 'fact', scope_key: 's1' },
      {
        turn: 1,
        // 模型"修正"成一句正常的话——但闸门看的是修正后的内容，
        // 这里如果模型把"好的"改成有内容的话，那就该入；改成还是样板话，就该丢。
        complete: modelReturning({
          body: '好的',
          length: 'short',
          structure: 'unformatted',
          facets: [],
        }),
      },
    )
    assert.equal(result.decision.action, 'drop', 'a boilerplate stays a boilerplate after revision')
    assert.equal(result.memory_id, undefined)
  })

  test('模型把样板话修正成有内容的话 → 这时该入', async () => {
    const result = await service.writeAsync(
      { body: '好的好的好的', kind: 'fact', scope_key: 's1' },
      {
        turn: 1,
        complete: modelReturning({
          body: '构建一律使用 pnpm 而不是 npm',
          length: 'short',
          structure: 'unformatted',
          facets: ['domain:build'],
        }),
      },
    )
    // "好的好的好的" 本身是样板话会被丢；修正成有内容的话之后应当通过——
    // 这正是"先修正后闸门"的价值：粗但有用的表达不会被模式匹配误杀。
    assert.equal(result.decision.action, 'accept')
  })
})

describe('writeAsync：修正失败不影响写入', () => {
  test('模型报错 → 用原文写入，并记降级', async () => {
    const result = await service.writeAsync(
      { body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', scope_key: 's1' },
      {
        turn: 1,
        complete: async () => {
          throw new Error('model down')
        },
      },
    )
    assert.equal(result.decision.action, 'accept')
    assert.equal(result.revised, false)
    assert.match(String(result.reviseDegraded), /revise-failed/)
    const stats = service.stats()
    assert.ok(
      /** @type {any} */ (stats).degradations.some((entry) => String(entry).includes('write-revise')),
      'the revision failure must be recorded, not silent',
    )
  })

  test('模型输出不合法 → 用原文写入', async () => {
    const result = await service.writeAsync(
      { body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', scope_key: 's1' },
      { turn: 1, complete: async () => '我觉得还行' },
    )
    assert.equal(result.decision.action, 'accept')
    assert.equal(result.revised, false)
  })
})

describe('writeAsync：形态档随记录落盘并可恢复', () => {
  test('形态档写进 markdown frontmatter', async () => {
    const result = await service.writeAsync(
      { body: '- 用 pnpm\n- 不要用 npm', kind: 'preference', scope_key: 's1' },
      { turn: 1 },
    )
    const loaded = service.store.read(/** @type {string} */ (result.memory_id))
    assert.equal(loaded?.frontmatter.length_tier, 'short')
    assert.equal(loaded?.frontmatter.structure_tier, 'formatted')
    assert.ok(Number(loaded?.frontmatter.body_tokens) > 0)
  })

  test('索引重建后形态档仍在', async () => {
    await service.writeAsync({ body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', scope_key: 's1' }, { turn: 1 })
    service.index.clear()
    service.rebuild()
    const rows = service.store.scan().records
    assert.equal(rows.length, 1)
    const row = service.index.get(String(rows[0].memory_id))
    assert.ok(row !== undefined)
    assert.equal(typeof row.length_tier, 'string')
    assert.equal(typeof row.structure_tier, 'string')
  })
})
