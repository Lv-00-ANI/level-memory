/**
 * 预算的三值状态（U-P2-03）。
 *
 * ## 问题：`remaining === 0` 有两个意思
 *
 * `remaining` 的实现是 `Math.max(0, total - tokens)`，把负数夹成 0。于是
 * 「刚好用满」与「超了被截断」看起来一样，而它们在排障时含义相反：
 * 前者是"配得刚好"，后者是"配错了"。
 *
 * ## 三值，加上"不知道"
 *
 * | 值 | 条件 |
 * |---|---|---|
 * | `under` | 还有余量 |
 * | `exact` | 刚好用满 |
 * | `over` | 超了（`remainingExact < 0`） |
 * | `unknown` | token 数是 NaN / undefined —— **算不出来** |
 *
 * ## 关于 `over` 与 `unknown` 的可达性（必须说清）
 *
 * `appendTail` 会拒绝非正整数 token 数，而槽在追加时**不做淘汰**
 * （淘汰在 `markConsumed` 与批断路径上）。所以这两个状态在正常追加序列里
 * 不会出现：
 *
 * - `over` 的真实入口是**热改配置把上限调小**（`maxTokensTotal` 从 2048
 *   降到 100 时，已有的 137 立刻越界）。下面有用例。
 * - `unknown` 目前只在**防御路径**上可达（token 数被外部塞成 NaN）。
 *   那条用例刻意绕开 `appendTail` 的校验，是为了证明状态机自己也不会把
 *   "算不出来"说成"装得下"—— 校验器与状态机是两道独立的防线。
 *
 * @module test/core/budget-state.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { InjectionSlot } from '../../src/core/slot.js'

/**
 * 造一个槽。
 *
 * `maxTokensPerInjection` 设成很大：这组用例要构造"累计超总预算"的情形，
 * 而单条上限会先把大条目拒掉（那是另一条规则，不该在这里干扰）。
 *
 * @param {number} [maxTokensTotal]
 */
function makeSlot(maxTokensTotal = 100) {
  return new InjectionSlot({
    maxTokensPerInjection: 1000,
    maxTokensTotal,
    maxInjectionsPerTurn: 5,
    slotBreakTokens: 100,
    minValueThreshold: 0.45,
  })
}

/**
 * 往槽里塞一条。
 *
 * @param {InjectionSlot} slot
 * @param {number} tokens
 * @param {string} [id]
 */
function put(slot, tokens, id = `item-${tokens}`) {
  const result = slot.appendTail({
    id,
    memory_id: `mem_${id}`,
    version: 1,
    kind: 'fact',
    body: 'x',
    tokens,
    value: 0.9,
    sourcePriority: 'a',
  })
  assert.equal(/** @type {any} */ (result).ok, true, `appendTail rejected ${id}: ${JSON.stringify(result)}`)
}

describe('remaining vs remainingExact', () => {
  test('空槽：两者相等，状态 under', () => {
    const slot = makeSlot(100)
    assert.equal(slot.remaining, 100)
    assert.equal(slot.remainingExact, 100)
    assert.equal(slot.budgetState, 'under')
  })

  test('有余量：两者相等，状态 under', () => {
    const slot = makeSlot(100)
    put(slot, 30)
    assert.equal(slot.remaining, 70)
    assert.equal(slot.remainingExact, 70)
    assert.equal(slot.budgetState, 'under')
  })

  test('**刚好用满**：两者都是 0，状态 exact', () => {
    const slot = makeSlot(100)
    put(slot, 60, 'a')
    put(slot, 40, 'b')
    assert.equal(slot.tokens, 100)
    assert.equal(slot.remaining, 0)
    assert.equal(slot.remainingExact, 0)
    assert.equal(slot.budgetState, 'exact')
  })

  test('**超了**（热改配置把上限调小）：remaining 夹成 0，remainingExact 是负数', () => {
    // 真实场景：用户把上限从 1000 改成 100，而槽里已经有 137 token 的条目。
    // 配置热重载是 1 秒生效的，这条路径真会发生。
    const slot = makeSlot(1000)
    put(slot, 60, 'a')
    put(slot, 77, 'b') // 累计 137
    assert.equal(slot.budgetState, 'under')

    slot.budget.maxTokensTotal = 100

    assert.equal(slot.tokens, 137)
    assert.equal(slot.remaining, 0, 'clamped to zero — this is the ambiguity')
    assert.equal(slot.remainingExact, -37, 'the exact value carries the real information')
    assert.equal(slot.budgetState, 'over')
  })

  test('exact 与 over 不会混淆（这是这条修复的全部意义）', () => {
    const exactSlot = makeSlot(100)
    put(exactSlot, 100, 'a')

    const overSlot = makeSlot(100)
    put(overSlot, 137, 'big')

    assert.equal(exactSlot.remaining, overSlot.remaining, 'both clamp to 0')
    assert.notEqual(exactSlot.budgetState, overSlot.budgetState, 'but their states must differ')
    assert.notEqual(exactSlot.remainingExact, overSlot.remainingExact)
  })
})

describe('unknown：不允许把"算不出来"说成"装得下"', () => {
  /**
   * 绕开 `appendTail` 的 token 校验，直接放进一个非法 token 数。
   *
   * 这是**防御路径测试**：校验器与状态机是两道独立的防线。如果哪天有个新
   * 路径不经过 `appendTail` 就往 `items` 里塞数据，状态机不能因此报出
   * "预算正常"。
   *
   * @param {InjectionSlot} slot
   * @param {unknown} tokens
   */
  function injectIllegal(slot, tokens) {
    /** @type {any} */ (slot.items).push({
      id: 'illegal',
      memory_id: 'mem_illegal',
      version: 1,
      kind: 'fact',
      body: 'x',
      tokens,
      value: 0.9,
      sourcePriority: 'a',
      flag: 0,
    })
  }

  test('token 数是 NaN → unknown', () => {
    const slot = makeSlot(100)
    injectIllegal(slot, Number.NaN)
    assert.equal(slot.budgetState, 'unknown')
  })

  test('token 数是 Infinity → unknown', () => {
    const slot = makeSlot(100)
    injectIllegal(slot, Number.POSITIVE_INFINITY)
    assert.equal(slot.budgetState, 'unknown')
  })

  test('token 数缺失（undefined）→ unknown', () => {
    const slot = makeSlot(100)
    injectIllegal(slot, undefined)
    assert.equal(slot.budgetState, 'unknown')
  })

  test('unknown 优先于 over（有一条算不出来就整体算不出来）', () => {
    const slot = makeSlot(10)
    put(slot, 100, 'big')
    injectIllegal(slot, Number.NaN)
    assert.equal(slot.budgetState, 'unknown', 'one unknown token count poisons the whole answer')
  })

  test('校验器真的会挡住 NaN（所以正常路径到不了 unknown）', () => {
    const slot = makeSlot(100)
    const result = slot.appendTail(
      /** @type {any} */ ({
        id: 'nan',
        memory_id: 'mem_nan',
        version: 1,
        kind: 'fact',
        body: 'x',
        tokens: Number.NaN,
        value: 0.9,
        sourcePriority: 'a',
      }),
    )
    assert.equal(/** @type {any} */ (result).ok, false, 'appendTail must reject a non-integer token count')
    assert.equal(slot.budgetState, 'under')
  })
})

describe('状态是派生值，跟着 items 变', () => {
  test('追加让状态从 under 走到 exact 再走到 over', () => {
    const slot = makeSlot(100)
    assert.equal(slot.budgetState, 'under')
    put(slot, 50, 'a')
    assert.equal(slot.budgetState, 'under')
    put(slot, 50, 'b')
    assert.equal(slot.budgetState, 'exact')
    put(slot, 1, 'c')
    assert.equal(slot.budgetState, 'over')
  })
})
