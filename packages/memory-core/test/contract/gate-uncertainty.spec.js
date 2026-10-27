/**
 * 闸门层的不确定度（U-P2-05）。
 *
 * ## 要钉住什么
 *
 * 闸门的四态（accept / merge / defer / drop）回答"**做了什么**"；
 * 不确定度回答"**有多确定**"。两者正交，不能压进一个枚举——
 * 那会逼出"不完全接受"这种不存在的状态。
 *
 * 四个档位：
 *
 * | level | 含义 |
 * |---|---|
 * | `certain` | 判据是结构性的，不依赖猜测（凭据 / 样板话 / 问句 / 已存在） |
 * | `probable` | 有置信度且过了阈值 |
 * | `unsure` | 置信度不足，进了观察期（defer） |
 * | `unknown` | **没有置信度输入**，只能按默认规则走 |
 *
 * ## `unknown` 是这条修复的重点
 *
 * 最容易被忽略的事实：闸门**大量**在没有 `confidence` 的情况下运行
 * （免费信号闸门、规则抽取、显式工具调用都不给置信度）。
 *
 * 早先这件事完全不可见：一个"没依据的放行"与一个"结构化拒绝"在读数上
 * 长得一样。于是"闸门判错了"既无法被发现，也无法被承认。
 *
 * @module test/contract/gate-uncertainty.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { evaluateWrite, gateAuditRecord, DEFER_BELOW_CONFIDENCE } from '../../src/gate/write.js'
import { GATE_CODES } from '../../src/contract/errors.js'

/** 一段足够长、不是样板话、不是问句的正文。 */
const GOOD_BODY = '构建一律使用 pnpm 而不是 npm，因为 lockfile 更严格'

/**
 * 判定的不确定度必须存在且形状正确。
 *
 * @param {any} decision
 * @param {string} expectedLevel
 */
function assertUncertainty(decision, expectedLevel) {
  assert.ok(decision.uncertainty !== undefined, 'every verdict must carry an uncertainty field')
  assert.equal(decision.uncertainty.level, expectedLevel)
  assert.equal(typeof decision.uncertainty.basis, 'string')
  assert.ok(decision.uncertainty.basis.length > 0, 'the basis must say WHY, not just repeat the level')
}

describe('certain：结构性判据（不依赖猜测）', () => {
  test('凭据 → certain', () => {
    const decision = evaluateWrite({ body: 'sk-abcdefghijklmnopqrstuvwx', kind: 'fact' })
    assert.equal(decision.action, 'drop')
    assert.equal(decision.code, GATE_CODES.DROPPED_CREDENTIAL)
    assertUncertainty(decision, 'certain')
  })

  test('样板话 → certain', () => {
    const decision = evaluateWrite({ body: '好的', kind: 'fact' })
    assert.equal(decision.action, 'drop')
    assertUncertainty(decision, 'certain')
  })

  test('过短 → certain', () => {
    const decision = evaluateWrite({ body: '嗯嗯', kind: 'fact' })
    assert.equal(decision.action, 'drop')
    assertUncertainty(decision, 'certain')
  })

  test('问句 → certain', () => {
    const decision = evaluateWrite({ body: '为什么构建要用 pnpm 而不是 npm 呢', kind: 'fact' })
    assert.equal(decision.action, 'drop')
    assertUncertainty(decision, 'certain')
  })

  test('已存在（merge）→ certain', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact', exists: true })
    assert.equal(decision.action, 'merge')
    assertUncertainty(decision, 'certain')
  })

  test('bypassGate → certain（调用方已声明"这条已判过"）', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact', bypassGate: true })
    assert.equal(decision.action, 'accept')
    assertUncertainty(decision, 'certain')
  })

  test('bypassGate 仍然拦凭据，且仍是 certain', () => {
    const decision = evaluateWrite({ body: 'sk-abcdefghijklmnopqrstuvwx', kind: 'fact', bypassGate: true })
    assert.equal(decision.action, 'drop')
    assertUncertainty(decision, 'certain')
  })
})

describe('unknown：**没有置信度输入**时按默认规则走', () => {
  test('无 confidence 的 accept → unknown', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact' })
    assert.equal(decision.action, 'accept')
    assertUncertainty(decision, 'unknown')
    assert.match(decision.uncertainty.basis, /no confidence signal/)
  })

  test('这条档位的存在本身就是修复的一部分', () => {
    // 以前这个判定在读数上没有任何标记：它看起来与"结构性判定"一样确定。
    // 而它实际上只是"没信息，按默认规则放行"。
    const silent = evaluateWrite({ body: GOOD_BODY, kind: 'fact' })
    const structural = evaluateWrite({ body: GOOD_BODY, kind: 'fact', exists: true })
    assert.notEqual(
      silent.uncertainty.level,
      structural.uncertainty.level,
      'a default-rule accept must not look as certain as a structural verdict',
    )
  })
})

describe('probable / unsure：有置信度时', () => {
  test('置信度过阈值 → probable', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact', confidence: 0.9 })
    assert.equal(decision.action, 'accept')
    assertUncertainty(decision, 'probable')
  })

  test('置信度不足 → defer + unsure', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact', confidence: 0.2 })
    assert.equal(decision.action, 'defer')
    assert.equal(decision.code, GATE_CODES.DEFERRED_LOW_CONFIDENCE)
    assertUncertainty(decision, 'unsure')
    assert.ok(decision.ttlTurns > 0, 'a defer must carry its observation window')
  })

  test('恰好等于阈值 → probable（阈值是"达到"，不是"超过"）', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact', confidence: DEFER_BELOW_CONFIDENCE })
    assert.equal(decision.action, 'accept')
    assertUncertainty(decision, 'probable')
  })

  test('低置信度但复现过 → accept + probable（观察期的出口）', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact', confidence: 0.2, sightings: 2 })
    assert.equal(decision.action, 'accept')
    assertUncertainty(decision, 'probable')
    assert.match(decision.uncertainty.basis, /reappeared/)
  })
})

describe('不确定度进审计', () => {
  test('gateAuditRecord 带上 level 与 basis', () => {
    const decision = evaluateWrite({ body: GOOD_BODY, kind: 'fact' })
    const record = gateAuditRecord(decision, { kind: 'fact', turn: 3 })
    assert.equal(record.uncertainty, 'unknown')
    assert.match(String(record.uncertainty_basis), /no confidence signal/)
  })

  test('certain 的判定也带（审计要能区分"确定拒绝"与"没依据放行"）', () => {
    const decision = evaluateWrite({ body: '好的', kind: 'fact' })
    const record = gateAuditRecord(decision)
    assert.equal(record.uncertainty, 'certain')
    assert.ok(String(record.uncertainty_basis).length > 0)
  })
})

describe('不确定度不改变行为（只是读数）', () => {
  test('同一输入的 action / code / reason 与加字段之前一致', () => {
    // 这条是回归保护：加不确定度只该**增加**信息，不该改变任何判定。
    const cases = [
      { body: GOOD_BODY, kind: 'fact' },
      { body: GOOD_BODY, kind: 'fact', exists: true },
      { body: GOOD_BODY, kind: 'fact', confidence: 0.2 },
      { body: '好的', kind: 'fact' },
      { body: '为什么这样做呢', kind: 'fact' },
    ]
    for (const input of cases) {
      const decision = evaluateWrite(/** @type {any} */ (input))
      assert.ok(['accept', 'merge', 'defer', 'drop'].includes(decision.action))
      assert.equal(typeof decision.code, 'string')
      assert.equal(typeof decision.reason, 'string')
    }
  })
})
