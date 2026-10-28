/**
 * facet 语法校验：入口严格，落盘宽容（U-ERR-01 的真正落点）。
 *
 * ## 为什么需要这条
 *
 * `normalizeFacets` 只做 trim / 去重 / 排序，**从不校验语法**。于是
 * `facets: ['build']`（缺冒号）会被原样接收：分类器把 facet 当不透明字符串，
 * 所以不报错；但它永远匹配不上按 namespace 的查询 ——
 * **那条 facet 是死的，而模型以为它分类成功了。**
 *
 * 这是本项目最不喜欢的形态：没有报错、没有降级、只是不生效。
 *
 * ## 两处判据不同，但共用同一份判断
 *
 * | 位置 | 行为 | 理由 |
 * |---|---|---|
 * | `write()` | **丢弃**坏 facet，计数，记忆照常写入 | 不能因为一个拼错的 facet 丢掉整条记忆 |
 * | `validateFacets(..., { strict: true })` | **抛 `INVALID_ATOM`** | 入口要立刻告诉模型哪几个写错了 |
 *
 * 两者都走 `partitionFacets` → `parseAtom`，所以不会分叉。
 *
 * @module test/contract/facet-validation.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ERR, MemoryError } from '../../src/contract/errors.js'
import { partitionFacets } from '../../src/classify/atoms.js'
import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-facetval-'))
  service = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
})

afterEach(() => {
  try {
    service.close?.()
  } catch {
    // ignore
  }
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

describe('partitionFacets', () => {
  test('合法与不合法分开', () => {
    const { valid, invalid } = partitionFacets(['domain:build', 'build', 'tool:pnpm', 'a:b:c'])
    assert.deepEqual(valid, ['domain:build', 'tool:pnpm'])
    assert.deepEqual(
      invalid.map((entry) => entry.atom),
      ['build', 'a:b:c'],
    )
  })

  test('每一条不合法都带原因（不能只说"它不合法"）', () => {
    const { invalid } = partitionFacets(['build'])
    assert.equal(invalid.length, 1)
    assert.match(invalid[0].reason, /use namespace:value/)
  })

  test('全部合法时不产生 invalid', () => {
    assert.deepEqual(partitionFacets(['domain:build']).invalid, [])
  })

  test('空数组与 undefined 都不炸', () => {
    assert.deepEqual(partitionFacets([]), { valid: [], invalid: [] })
    assert.deepEqual(partitionFacets(undefined), { valid: [], invalid: [] })
  })

  test('归一化会被应用（大写与空白折叠）', () => {
    assert.deepEqual(partitionFacets(['Domain:Build']).valid, ['domain:build'])
  })
})

describe('validateFacets：非严格', () => {
  test('返回 { valid, invalid }，不抛错', () => {
    const result = service.validateFacets(['domain:build', 'nope'])
    assert.deepEqual(result.valid, ['domain:build'])
    assert.equal(result.invalid.length, 1)
  })
})

describe('validateFacets：严格（入口用）', () => {
  test('有不合法项 → 抛 INVALID_ATOM', () => {
    assert.throws(
      () => service.validateFacets(['domain:build', 'nope'], { strict: true }),
      (error) => {
        assert.ok(error instanceof MemoryError)
        assert.equal(/** @type {any} */ (error).code, ERR.INVALID_ATOM)
        assert.deepEqual(/** @type {any} */ (error).details.atoms, ['nope'])
        return true
      },
    )
  })

  test('全部合法 → 正常返回（strict 不改变成功路径）', () => {
    const result = service.validateFacets(['domain:build'], { strict: true })
    assert.deepEqual(result.valid, ['domain:build'])
  })

  test('错误信息列出**每一条**坏原子（模型需要知道改哪个）', () => {
    try {
      service.validateFacets(['a', 'b', 'domain:ok'], { strict: true })
      assert.fail('应当抛错')
    } catch (error) {
      const message = /** @type {any} */ (error).message
      assert.match(message, /"a"/)
      assert.match(message, /"b"/)
    }
  })
})

describe('write()：坏 facet 被丢弃而不是让整条记忆丢失', () => {
  test('记忆照常写入，坏 facet 不进库', () => {
    const result = service.write({
      body: '构建一律使用 pnpm',
      kind: 'fact',
      facets: ['domain:build', 'build', 'tool:pnpm'],
      scope: 'global',
      bypassGate: true,
    })
    assert.equal(typeof result.memory_id, 'string', 'the memory must still be written')

    const record = service.get(result.memory_id)
    assert.deepEqual(record?.facets, ['domain:build', 'tool:pnpm'], 'only valid atoms survive')
  })

  test('丢弃是可观测的（stats().invalidFacets）', () => {
    service.write({
      body: '带坏 facet 的记忆',
      kind: 'fact',
      facets: ['build'],
      scope: 'global',
      bypassGate: true,
    })
    const stats = /** @type {any} */ (service.stats())
    assert.equal(stats.invalidFacets.dropped, 1)
    assert.equal(stats.invalidFacets.recent[0].atom, 'build')
  })

  test('丢弃也进 degradations（两条通道，各自面向不同读者）', () => {
    service.write({
      body: '又一条带坏 facet 的',
      kind: 'fact',
      facets: ['nope'],
      scope: 'global',
      bypassGate: true,
    })
    const stats = /** @type {any} */ (service.stats())
    assert.ok(
      stats.degradations.some((entry) => String(entry).includes('facet-dropped')),
      `degradations should mention facet-dropped: ${JSON.stringify(stats.degradations)}`,
    )
  })

  test('全部 facet 都不合法 → 记忆仍写入，且成为"要素"', () => {
    const result = service.write({
      body: '全是坏 facet 的记忆内容',
      kind: 'fact',
      facets: ['x', 'y'],
      scope: 'global',
      bypassGate: true,
    })
    const record = service.get(result.memory_id)
    assert.equal(typeof record?.memory_id, 'string')
    assert.deepEqual(record?.facets, [])
  })

  test('合法 facet 不受影响（不误伤）', () => {
    const result = service.write({
      body: '正常的分类记忆',
      kind: 'fact',
      facets: ['domain:build', 'tool:pnpm'],
      scope: 'global',
      bypassGate: true,
    })
    assert.deepEqual(service.get(result.memory_id)?.facets, ['domain:build', 'tool:pnpm'])
    assert.equal(/** @type {any} */ (service.stats()).invalidFacets.dropped, 0)
  })
})
