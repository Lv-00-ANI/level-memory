/**
 * 7 个零引用错误码的最终处置（U-ERR-01/02/03/04/05/08）。
 *
 * ## 这条测试要钉住什么
 *
 * 补丁发现 `errors.js` 有 8 个码从未被抛。处置不能一律"删掉"或一律"抛出去"，
 * 得逐个看语义。这里钉住**每个处置的理由都真的成立**：
 *
 * | 码 | 处置 | 判据 |
 * |---|---|---|
 * | `INVALID_ATOM` | 抛 | `parseAtom` 抛带码的 `MemoryError`，不是 `TypeError` |
 * | `CONCEPT_NOT_FOUND` | 抛 | `getConcept` 抛错，且"概念不存在"与"分类器不可用"可区分 |
 * | `SESSION_UNRESOLVED` | 删 | 没有会话时**刻意**退到 global，不该抛 |
 * | `CAPACITY_EXCEEDED` | 删 | 本项目没有容量上限这回事 |
 * | `NO_SUPPORT` | 删 | "无支持"是合法结果，不是错误 |
 * | `LOG_UNAVAILABLE` | 删 | 事件层不可用走降级（I6），不抛 |
 *
 * 删除类的那四条，测的是"它们真的不在表里了" —— 否则半年后有人会
 * 照着旧文档去找它们。
 *
 * @module test/contract/error-code-disposition.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ERR, MemoryError } from '../../src/contract/errors.js'
import { parseAtom } from '../../src/classify/atoms.js'
import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-errdisp-'))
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

// ══════════════════════════════════════════════════════════════════
// 抛出去的那两个
// ══════════════════════════════════════════════════════════════════

describe('U-ERR-01：parseAtom 抛带码的 MemoryError', () => {
  test('缺冒号 → INVALID_ATOM', () => {
    assert.throws(
      () => parseAtom('build'),
      (error) => {
        assert.ok(error instanceof MemoryError, `expected MemoryError, got ${error?.constructor?.name}`)
        assert.equal(/** @type {any} */ (error).code, ERR.INVALID_ATOM)
        assert.equal(/** @type {any} */ (error).details.atom, 'build')
        return true
      },
    )
  })

  test('非法命名空间 → INVALID_ATOM', () => {
    assert.throws(() => parseAtom('1domain:build'), (error) => /** @type {any} */ (error).code === ERR.INVALID_ATOM)
  })

  test('非法值 → INVALID_ATOM', () => {
    assert.throws(() => parseAtom('domain:a:b'), (error) => /** @type {any} */ (error).code === ERR.INVALID_ATOM)
  })

  test('超长 → INVALID_ATOM', () => {
    assert.throws(
      () => parseAtom(`domain:${'x'.repeat(200)}`),
      (error) => /** @type {any} */ (error).code === ERR.INVALID_ATOM,
    )
  })

  test('合法原子不抛，行为不变', () => {
    const parsed = parseAtom('domain:build')
    assert.equal(parsed.atom, 'domain:build')
    assert.equal(parsed.namespace, 'domain')
    assert.equal(parsed.value, 'build')
  })

  test('**不再抛 TypeError**（这是这条处置的实质）', () => {
    // 用 `code` 分支的调用方不必再匹配文案 —— 文案改一次就断的那种。
    try {
      parseAtom('build')
      assert.fail('应当抛错')
    } catch (error) {
      assert.equal(error instanceof TypeError && !(error instanceof MemoryError), false)
      assert.equal(typeof (/** @type {any} */ (error).code), 'string')
    }
  })
})

describe('U-ERR-02：getConcept 抛 CONCEPT_NOT_FOUND', () => {
  /**
   * 写一条带 facets 的记忆，让分类器能建起来。
   *
   * @param {string[]} facets
   * @param {string} [body]
   */
  function observe(facets, body = '构建一律使用 pnpm') {
    service.write({ body, kind: 'fact', facets, scope: 'global', bypassGate: true })
  }

  test('**原子列表**形态也能查：返回规范化后的哈希 id 与完整形状', () => {
    observe(['domain:build', 'tool:pnpm'])
    const concept = service.getConcept('domain:build,tool:pnpm')
    // 概念有两个名字：原子列表（人话）与哈希 id（系统）。
    // 返回的是**规范化后的哈希**，因为那才是唯一标识。
    assert.match(concept.id, /^c_[0-9a-f]{16}$/)
    assert.equal(typeof concept.intent, 'number')
    assert.ok(Array.isArray(concept.parents))
    assert.ok(Array.isArray(concept.children))
    assert.ok(Array.isArray(concept.memories))
    assert.ok(concept.memories.length > 0, 'the concept should have at least one member memory')
  })

  test('**哈希 id** 形态也能查（两种形态指向同一个概念）', () => {
    observe(['domain:build', 'tool:pnpm'])
    const byAtoms = service.getConcept('domain:build,tool:pnpm')
    const byHash = service.getConcept(byAtoms.id)
    assert.deepEqual(byHash, byAtoms, 'both spellings must resolve to the same concept')
  })

  test('原子顺序不影响解析（内涵是集合，不是序列）', () => {
    observe(['domain:build', 'tool:pnpm'])
    const a = service.getConcept('domain:build,tool:pnpm')
    const b = service.getConcept('tool:pnpm,domain:build')
    assert.equal(a.id, b.id)
  })

  test('不存在的概念 → CONCEPT_NOT_FOUND，且 reason 是 unknown-concept', () => {
    observe(['domain:build'])
    assert.throws(
      () => service.getConcept('domain:does-not-exist'),
      (error) => {
        assert.ok(error instanceof MemoryError)
        assert.equal(/** @type {any} */ (error).code, ERR.CONCEPT_NOT_FOUND)
        assert.equal(/** @type {any} */ (error).details.reason, 'unknown-concept')
        // `concept_id` 是算出来的哈希，`requested` 保留调用方的原话 ——
        // 排障时两个都要看：前者用于对库里比对，后者用于确认自己传了什么。
        assert.match(String(/** @type {any} */ (error).details.concept_id), /^c_[0-9a-f]{16}$/)
        assert.equal(/** @type {any} */ (error).details.requested, 'domain:does-not-exist')
        return true
      },
    )
  })

  test('原子写法非法 → 也是 CONCEPT_NOT_FOUND，但 reason 是 invalid-atom', () => {
    // 调用方问的是概念，所以不该看到 `INVALID_ATOM`（那是"你的原子写错了"）。
    // 两种 reason 分开，排障时才知道该改概念名还是改原子。
    observe(['domain:build'])
    assert.throws(
      () => service.getConcept('not-an-atom'),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, ERR.CONCEPT_NOT_FOUND)
        assert.equal(/** @type {any} */ (error).details.reason, 'invalid-atom')
        return true
      },
    )
  })

  test('空概念 id → CONCEPT_NOT_FOUND（输入错误也是"点名了一个概念"）', () => {
    assert.throws(
      () => service.getConcept('   '),
      (error) => /** @type {any} */ (error).code === ERR.CONCEPT_NOT_FOUND,
    )
  })

  test('**"概念不存在"与"记忆不存在"是两个码**', () => {
    observe(['domain:build'])
    let conceptCode
    try {
      service.getConcept('domain:nope')
    } catch (error) {
      conceptCode = /** @type {any} */ (error).code
    }
    assert.equal(conceptCode, ERR.CONCEPT_NOT_FOUND)
    assert.notEqual(conceptCode, ERR.NOT_FOUND, 'confusing the two would hide which argument the model got wrong')
    // `get` 查不到仍然是 undefined（id 是系统生成的，不是点名）。
    assert.equal(service.get('mem_does_not_exist'), undefined)
  })
})

// ══════════════════════════════════════════════════════════════════
// 删掉的那四个
// ══════════════════════════════════════════════════════════════════

describe('删掉的四个码必须真的不存在了', () => {
  const DELETED = ['SESSION_UNRESOLVED', 'CAPACITY_EXCEEDED', 'NO_SUPPORT', 'LOG_UNAVAILABLE']

  for (const key of DELETED) {
    test(`${key} 不在 ERR 表里`, () => {
      assert.equal(key in ERR, false, `${key} should have been deleted, not merely reserved`)
    })
  }

  test('留下的码都还在用或另有明确用途', () => {
    // 反向自检：删过头会让这里红。
    for (const key of ['INVALID_REQUEST', 'INVALID_ENUM', 'INVALID_ATOM', 'NOT_FOUND', 'CONCEPT_NOT_FOUND', 'VERSION_CONFLICT']) {
      assert.equal(key in ERR, true, `${key} must survive`)
    }
  })

  test('SESSION_UNRESOLVED 删得对：没有会话时不是错误', () => {
    // 行为证据：发起一个不带 session 的写入，应当成功落到 global，
    // 而不是抛"会话无法解析"。
    const result = service.write({
      body: '没有会话也该能写全局记忆',
      kind: 'fact',
      scope: 'global',
      bypassGate: true,
    })
    assert.equal(typeof result.memory_id, 'string')
    assert.equal(service.get(result.memory_id)?.status, 'active')
  })
})
