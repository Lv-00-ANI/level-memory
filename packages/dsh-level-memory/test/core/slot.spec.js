/**
 * 注入槽的测试 —— 钉住不变式 I5。
 *
 * 这组测试的核心不是「槽能存东西」，而是**槽不可能违反 I5**：
 * 中部删除必须被拒绝或被转成打标记，且渲染必须是 items 的纯函数。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { InjectionSlot, SlotItemFlag, InjectionDecision } from '../../src/core/slot.js'

/** 构造一个测试用槽。 */
function makeSlot(overrides = {}) {
  return new InjectionSlot({
    maxTokensPerInjection: 100,
    maxTokensTotal: 300,
    maxInjectionsPerTurn: 3,
    slotBreakTokens: 50,
    minValueThreshold: 0.45,
    ...overrides,
  })
}

/** 构造一个测试用条目。 */
function makeItem(id, tokens = 10, overrides = {}) {
  return { id, body: `body of ${id}`, kind: 'fact', tokens, value: 0.8, addedTurn: 1, flag: SlotItemFlag.NORMAL, ...overrides }
}

describe('InjectionSlot 的追加', () => {
  test('尾部追加成功，顺序保持', () => {
    const slot = makeSlot()
    assert.deepEqual(slot.appendTail(makeItem('a')), { ok: true })
    assert.deepEqual(slot.appendTail(makeItem('b')), { ok: true })
    assert.deepEqual(slot.items.map((item) => item.id), ['a', 'b'])
  })

  test('重复 id 被拒绝', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a'))
    const result = slot.appendTail(makeItem('a'))
    assert.equal(result.ok, false)
    assert.equal(result.decision, InjectionDecision.REJECT_DUPLICATE)
  })

  test('超过单条上限被拒绝，不静默截断', () => {
    const slot = makeSlot()
    const result = slot.appendTail(makeItem('big', 200))
    assert.equal(result.ok, false)
    assert.equal(result.decision, InjectionDecision.REJECT_BUDGET)
  })

  test('非法 token 计数被拒绝', () => {
    const slot = makeSlot()
    assert.equal(slot.appendTail(makeItem('x', 0)).ok, false)
    assert.equal(slot.appendTail(makeItem('y', -5)).ok, false)
    assert.equal(slot.appendTail(makeItem('z', 1.5)).ok, false)
  })
})

describe('InjectionSlot 的尾部淘汰（I5）', () => {
  test('在尾部删除：真的删除', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a'))
    slot.appendTail(makeItem('b'))
    assert.deepEqual(slot.markConsumed('b', 2, 'test'), { removed: true })
    assert.deepEqual(slot.items.map((item) => item.id), ['a'])
  })

  test('在非尾部：只打标记，字节保留原位（这是 I5 的核心）', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a'))
    slot.appendTail(makeItem('b'))
    slot.appendTail(makeItem('c'))
    const result = slot.markConsumed('a', 2, 'superseded by newer info')
    assert.deepEqual(result, { removed: false }, 'non-tail items must NOT be removed')
    assert.deepEqual(slot.items.map((item) => item.id), ['a', 'b', 'c'], 'order must be preserved')
    assert.equal(slot.items[0].flag, SlotItemFlag.CONSUMED)
    assert.equal(slot.items[0].reason, 'superseded by newer info')
    assert.equal(slot.items[0].consumedAtTurn, 2)
  })

  test('标记不存在的 id 是无操作', () => {
    const slot = makeSlot()
    assert.deepEqual(slot.markConsumed('nope', 1, 'x'), { removed: false })
  })

  test('evictTail 只从尾部删，且删除后不超预算', () => {
    const slot = makeSlot({ maxTokensTotal: 30 })
    slot.appendTail(makeItem('a', 10))
    slot.appendTail(makeItem('b', 10))
    slot.appendTail(makeItem('c', 10))
    const { evicted, ok } = slot.evictTail(10)
    assert.equal(ok, true)
    assert.deepEqual(evicted.map((item) => item.id), ['c'])
    assert.deepEqual(slot.items.map((item) => item.id), ['a', 'b'])
  })

  test('evictTail 删空仍不够时返回 ok:false 而不是无限循环', () => {
    const slot = makeSlot({ maxTokensTotal: 20 })
    slot.appendTail(makeItem('a', 10))
    const { evicted, ok } = slot.evictTail(50)
    assert.equal(ok, false)
    assert.deepEqual(evicted.map((item) => item.id), ['a'])
    assert.equal(slot.isEmpty, true)
  })
})

describe('I5 一致性校验', () => {
  test('纯追加：一致', () => {
    const previous = [makeItem('a'), makeItem('b')]
    const current = [makeItem('a'), makeItem('b'), makeItem('c')]
    assert.deepEqual(InjectionSlot.isConsistent(previous, current), { ok: true })
  })

  test('尾部淘汰：一致（current 是 previous 的前缀）', () => {
    const previous = [makeItem('a'), makeItem('b'), makeItem('c')]
    const current = [makeItem('a'), makeItem('b')]
    assert.deepEqual(InjectionSlot.isConsistent(previous, current), { ok: true })
  })

  test('中部删除：不一致，且报告分歧位置', () => {
    const previous = [makeItem('a'), makeItem('b'), makeItem('c')]
    const current = [makeItem('a'), makeItem('c')]
    const result = InjectionSlot.isConsistent(previous, current)
    assert.equal(result.ok, false)
    assert.equal(result.index, 1)
    assert.match(result.detail, /index 1/)
  })

  test('重排：不一致', () => {
    const previous = [makeItem('a'), makeItem('b')]
    const current = [makeItem('b'), makeItem('a')]
    assert.equal(InjectionSlot.isConsistent(previous, current).ok, false)
  })
})

describe('渲染的纯函数性', () => {
  test('同 items 恒得同字节', () => {
    const items = [makeItem('a'), makeItem('b')]
    assert.equal(InjectionSlot.render(items), InjectionSlot.render(items))
  })

  test('空槽渲染为空字符串（不是空标签）', () => {
    assert.equal(InjectionSlot.render([]), '')
  })

  test('渲染里不出现相对时间或轮次', () => {
    const rendered = InjectionSlot.render([makeItem('a', 10, { addedTurn: 42 })])
    assert.equal(rendered.includes('42'), false, 'rendering must not include turn numbers (they would drift every turn)')
    assert.equal(rendered.includes('minutes ago'), false)
  })

  test('consumed 条目渲染成占位符，不渲染原正文', () => {
    const items = [makeItem('a', 10, { flag: SlotItemFlag.CONSUMED, body: 'SECRET OLD CONTENT' })]
    const rendered = InjectionSlot.render(items)
    assert.equal(rendered.includes('SECRET OLD CONTENT'), false)
    assert.match(rendered, /\[expired\]/)
  })

  test('槽的 render() 与静态 render(items) 一致', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a'))
    assert.equal(slot.render(), InjectionSlot.render(slot.items))
  })
})

describe('槽批断', () => {
  test('槽内已标记的失效 token 达阈值时触发', () => {
    // a 在非尾部被标记，仍占据字节；累计 consumed 应计入批断判定。
    const slot = makeSlot({ slotBreakTokens: 20 })
    slot.appendTail(makeItem('a', 10))
    slot.appendTail(makeItem('b', 10))
    slot.appendTail(makeItem('c', 10))
    slot.markConsumed('a', 2, 'x')
    slot.markConsumed('b', 3, 'y')
    assert.equal(slot.consumedTokens, 20)
    assert.equal(slot.shouldBreak(), true)
  })

  test('尾部删除也计入失效累计（这是防「每轮尾部删一条」退化路径的关键）', () => {
    const slot = makeSlot({ slotBreakTokens: 20 })
    slot.appendTail(makeItem('a', 10))
    slot.appendTail(makeItem('b', 10))
    // 标记尾部项：被直接删除，不在 items 里，因此 consumedTokens 仍为 0。
    slot.markConsumed('b', 1, 'x')
    assert.equal(slot.items.length, 1)
    assert.equal(slot.consumedTokens, 0)
    assert.equal(slot.churnedTokens, 10)
    // 再加一条并删掉，累计达到阈值。
    slot.appendTail(makeItem('c', 10))
    slot.markConsumed('c', 2, 'y')
    assert.equal(slot.churnedTokens, 20)
    assert.equal(slot.shouldBreak(), true, 'churn accounting must trigger a slot break even when nothing stays marked')
  })

  test('批断后 churn 归零', () => {
    const slot = makeSlot({ slotBreakTokens: 10 })
    slot.appendTail(makeItem('a', 10))
    slot.appendTail(makeItem('b', 10))
    slot.markConsumed('b', 1, 'x')
    assert.equal(slot.shouldBreak(), true)
    slot.breakSlot(2)
    assert.equal(slot.churnedTokens, 0)
    assert.equal(slot.shouldBreak(), false)
  })

  test('远低于阈值时不触发', () => {
    const slot = makeSlot({ slotBreakTokens: 100 })
    slot.appendTail(makeItem('a', 10))
    slot.appendTail(makeItem('b', 10))
    slot.markConsumed('a', 2, 'x')
    assert.equal(slot.shouldBreak(), false)
  })

  test('空槽不触发', () => {
    assert.equal(makeSlot().shouldBreak(), false)
  })

  test('批断冻结历史、清空当前、代次递增', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a'))
    slot.appendTail(makeItem('b'))
    const frozen = slot.breakSlot(5)
    assert.ok(frozen !== null)
    assert.equal(frozen.gen, 1)
    assert.deepEqual(frozen.items.map((item) => item.id), ['a', 'b'])
    assert.equal(frozen.breakTurn, 5)
    assert.equal(slot.gen, 2)
    assert.equal(slot.isEmpty, true)
    assert.equal(slot.frozen.length, 1)
  })

  test('空槽批断返回 null，不产生无意义的历史段', () => {
    assert.equal(makeSlot().breakSlot(1), null)
  })

  test('冻结的历史不被后续操作影响', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a'))
    const frozen = slot.breakSlot(1)
    slot.appendTail(makeItem('b'))
    assert.deepEqual(frozen.items.map((item) => item.id), ['a'])
  })
})

describe('预算计算', () => {
  test('tokens 与 remaining 正确', () => {
    const slot = makeSlot({ maxTokensTotal: 100 })
    slot.appendTail(makeItem('a', 30))
    assert.equal(slot.tokens, 30)
    assert.equal(slot.remaining, 70)
  })

  test('consumedTokens 只计已标记的', () => {
    const slot = makeSlot()
    slot.appendTail(makeItem('a', 10))
    slot.appendTail(makeItem('b', 20))
    slot.markConsumed('a', 1, 'x')
    assert.equal(slot.consumedTokens, 10)
  })
})
