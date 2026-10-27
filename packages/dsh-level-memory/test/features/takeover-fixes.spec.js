/**
 * rTakeover 的两个缺陷修复（P1-5）。
 *
 * ## 缺陷一：批从 system head 起算
 *
 * 宿主对 surface 头部有硬保护：任何覆盖 system message 的重写都会被
 * `assertSystemHeadRewrite` 拒绝。早先 `splitByToolRoundTrip` 从
 * `startIndex = 0` 起算，于是当 surface 短于 `MAX_SCAN_NODES` 时首个 span
 * 的 `startSeq` 就是 head —— **一启用该 feature 就必然失败**。
 *
 * 该 feature 默认关闭，所以这个缺陷一直潜伏着。这正是"潜伏缺陷"的定义：
 * 不是不坏，是还没被打开过。
 *
 * ## 缺陷二：同轮无哨兵
 *
 * 同一 turn 内一次重排失败后，调用方可能在同一个 step 里再问一次。
 * 此时 surface 没变、预算没变、结论必然相同 —— 重试只会再写一串 detail，
 * 把真正的原因埋掉，并让 `unprofitableStreak` 虚增（那会让断路器提前打开）。
 *
 * @module test/features/takeover-fixes.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import * as rTakeover from '../../src/features/r-takeover/index.js'

/** 造一个最小可用的 feature context。 */
function makeContext(overrides = {}) {
  const calls = { compactRegion: [] }
  const ctx = {
    compactRegion: async (startSeq, endSeq) => {
      calls.compactRegion.push({ startSeq, endSeq })
    },
    surfaceNodes: () => [],
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    ...overrides,
  }
  return { ctx, calls }
}

/** 一个带 system head 的 surface。 */
function surfaceWithHead(tail = []) {
  return () => [
    { seq: 0, type: 'system/message' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'assistant/message', toolCalls: 0 },
    ...tail,
  ]
}

beforeEach(async () => {
  await rTakeover.deactivate()
})

afterEach(async () => {
  await rTakeover.deactivate()
})

// ══════════════════════════════════════════════════════════════════
// 缺陷一：批不能从 system head 起算
// ══════════════════════════════════════════════════════════════════

describe('U-FIX-01：批绝不能从 system head 起算', () => {
  test('开头的 system message 不进任何批', () => {
    const spans = rTakeover.splitByToolRoundTrip([
      { seq: 0, type: 'system/message' },
      { seq: 1, type: 'user/message' },
      { seq: 2, type: 'assistant/message', toolCalls: 0 },
    ])
    assert.ok(
      spans.every((span) => span.startSeq !== 0),
      'no batch may start at the system head',
    )
    assert.equal(spans[0].startSeq, 1, 'the first batch should start right after the head')
  })

  test('多个开头的 system message 全部跳过', () => {
    const spans = rTakeover.splitByToolRoundTrip([
      { seq: 0, type: 'system/message' },
      { seq: 1, type: 'system/message' },
      { seq: 2, type: 'user/message' },
      { seq: 3, type: 'assistant/message', toolCalls: 0 },
    ])
    assert.equal(spans[0].startSeq, 2)
  })

  test('只有 system message 时不产生批', () => {
    assert.deepEqual(rTakeover.splitByToolRoundTrip([{ seq: 0, type: 'system/message' }]), [])
  })

  test('中途的 system message 仍是合法边界（宿主只保护头部那一条）', () => {
    const spans = rTakeover.splitByToolRoundTrip([
      { seq: 1, type: 'user/message' },
      { seq: 2, type: 'assistant/message', toolCalls: 0 },
      { seq: 3, type: 'system/message' },
      { seq: 4, type: 'assistant/message', toolCalls: 0 },
    ])
    assert.ok(
      spans.some((span) => span.startSeq === 3),
      'a mid-surface system message is a legitimate batch start',
    )
  })

  test('没有 system head 时行为不变（不误伤无头 surface）', () => {
    const spans = rTakeover.splitByToolRoundTrip([
      { seq: 5, type: 'user/message' },
      { seq: 6, type: 'assistant/message', toolCalls: 0 },
    ])
    assert.equal(spans.length, 1)
    assert.equal(spans[0].startSeq, 5)
  })

  test('正常输入不触发"算错了"断言（断言不是死代码、也不误报）', () => {
    assert.doesNotThrow(() =>
      rTakeover.splitByToolRoundTrip([
        { seq: 0, type: 'system/message' },
        { seq: 1, type: 'user/message' },
        { seq: 2, type: 'assistant/message', toolCalls: 0 },
      ]),
    )
  })
})

// ══════════════════════════════════════════════════════════════════
// 缺陷二：同轮哨兵
// ══════════════════════════════════════════════════════════════════

describe('U-FIX-02：同一 turn 只尝试一次', () => {
  test('第二次调用被哨兵拦下，且理由不是重复第一次的判断', async () => {
    const { ctx } = makeContext({ surfaceNodes: surfaceWithHead() })
    await rTakeover.activate(ctx, { enabled: true })

    const first = await rTakeover.tryRebalance({
      ctx,
      mutationHappening: false,
      windowBudget: 100,
      tokenPerNode: 200,
      turn: 7,
    })
    const second = await rTakeover.tryRebalance({
      ctx,
      mutationHappening: false,
      windowBudget: 100,
      tokenPerNode: 200,
      turn: 7,
    })

    assert.equal(second.proceeded, false)
    assert.match(second.reason, /already attempted a rebalance this turn/)
    assert.notEqual(second.reason, first.reason, '第二次应当走哨兵分支')
  })

  test('换一个 turn 就允许再试', async () => {
    const { ctx } = makeContext({ surfaceNodes: surfaceWithHead() })
    await rTakeover.activate(ctx, { enabled: true })

    await rTakeover.tryRebalance({ ctx, mutationHappening: false, windowBudget: 100, tokenPerNode: 200, turn: 7 })
    const next = await rTakeover.tryRebalance({
      ctx,
      mutationHappening: false,
      windowBudget: 100,
      tokenPerNode: 200,
      turn: 8,
    })
    assert.ok(!/already attempted a rebalance this turn/.test(next.reason), '新一轮不该被拦')
  })

  test('不给 turn 时不启用哨兵（测试与手工调用可反复试）', async () => {
    const { ctx } = makeContext({ surfaceNodes: surfaceWithHead() })
    await rTakeover.activate(ctx, { enabled: true })

    const a = await rTakeover.tryRebalance({ ctx, mutationHappening: false, windowBudget: 100, tokenPerNode: 200 })
    const b = await rTakeover.tryRebalance({ ctx, mutationHappening: false, windowBudget: 100, tokenPerNode: 200 })
    assert.ok(!/already attempted a rebalance this turn/.test(b.reason))
    assert.equal(a.proceeded, b.proceeded)
  })

  test('deactivate 会重置哨兵（重新激活后同一 turn 可再试）', async () => {
    const { ctx } = makeContext({ surfaceNodes: surfaceWithHead() })
    await rTakeover.activate(ctx, { enabled: true })
    await rTakeover.tryRebalance({ ctx, mutationHappening: false, windowBudget: 100, tokenPerNode: 200, turn: 7 })

    await rTakeover.deactivate()
    await rTakeover.activate(ctx, { enabled: true })

    const after = await rTakeover.tryRebalance({
      ctx,
      mutationHappening: false,
      windowBudget: 100,
      tokenPerNode: 200,
      turn: 7,
    })
    assert.ok(!/already attempted a rebalance this turn/.test(after.reason))
  })

  test('哨兵在"激活检查"之后（未激活时仍报未激活，不报已尝试）', async () => {
    const { ctx } = makeContext({ surfaceNodes: surfaceWithHead() })
    const result = await rTakeover.tryRebalance({ ctx, mutationHappening: false, windowBudget: 100, tokenPerNode: 200, turn: 7 })
    assert.equal(result.proceeded, false)
    assert.match(result.reason, /not active/)
  })
})
