/**
 * `memory_stats.writeGate.uncertainty` 必须可见（U-P2-05）。
 *
 * 闸门的四态计数回答"做了什么"，不确定度计数回答"有多确定"。
 * 后者以前完全不可见，于是"闸门在没依据的情况下放行"这件事既无法被发现，
 * 也无法被承认。
 *
 * 这条测试只钉住"字段在、形状对、会随判定增长"——判定本身的四档语义由
 * `memory-core/test/contract/gate-uncertainty.spec.js` 覆盖。
 *
 * @module test/host/write-uncertainty-stats.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'

/** @type {string} */
let dataDir
/** @type {MemoryFacade | null} */
let facade

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-wu-'))
  facade = null
})

afterEach(() => {
  facade?.stop()
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/** 取 `memory_stats.writeGate.uncertainty`。 */
function uncertaintyOf(instance) {
  return /** @type {any} */ (/** @type {any} */ (instance).describe().writeGate).uncertainty
}

describe('writeGate.uncertainty', () => {
  test('四个档位都在，初始为 0', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    const uncertainty = uncertaintyOf(instance)
    assert.deepEqual(Object.keys(uncertainty).sort(), ['certain', 'probable', 'unknown', 'unsure'])
    for (const value of Object.values(uncertainty)) assert.equal(value, 0)
  })

  test('记一次没有置信度的判定 → unknown 增加', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    // 直接走门面的记账入口，不经闸门（这条测的是读数，不是判定）。
    instance.recordWriteDecision({ decision: 'ACCEPT', reason: 'x', uncertainty: 'unknown' })
    assert.equal(uncertaintyOf(instance).unknown, 1)
    assert.equal(uncertaintyOf(instance).certain, 0)
  })

  test('四种档位各自独立累计', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    instance.recordWriteDecision({ decision: 'ACCEPT', uncertainty: 'certain' })
    instance.recordWriteDecision({ decision: 'ACCEPT', uncertainty: 'probable' })
    instance.recordWriteDecision({ decision: 'DEFER', uncertainty: 'unsure' })
    instance.recordWriteDecision({ decision: 'DROP', uncertainty: 'certain' })

    const uncertainty = uncertaintyOf(instance)
    assert.equal(uncertainty.certain, 2)
    assert.equal(uncertainty.probable, 1)
    assert.equal(uncertainty.unsure, 1)
    assert.equal(uncertainty.unknown, 0)
  })

  test('未知档位被忽略（不往计数表里加垃圾键）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    instance.recordWriteDecision({ decision: 'ACCEPT', uncertainty: 'bogus' })
    const uncertainty = uncertaintyOf(instance)
    assert.deepEqual(Object.keys(uncertainty).sort(), ['certain', 'probable', 'unknown', 'unsure'])
  })

  test('缺 uncertainty 字段时不崩（旧调用方兼容）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    assert.doesNotThrow(() => instance.recordWriteDecision({ decision: 'ACCEPT' }))
    assert.equal(uncertaintyOf(instance).unknown, 0)
  })
})
