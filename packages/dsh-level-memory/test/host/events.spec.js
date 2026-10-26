/**
 * 宿主事件适配的回归测试 —— 钉住两个来自真实运行发现的缺陷。
 *
 * 这两条都不是靠读代码发现的，是靠**把插件真的装进 DSH 跑起来**才发现
 * 的。它们的形态值得单独记下来：
 *
 *   1. `inputTokens` 与 `cacheReadTokens` 是并列的两部分，不是总量与部分。
 *      按"总量"理解会算出 `cached > prompt` 这种物理上不可能的情形。
 *   2. 配置文件的编码/换行必须能被解析器正确还原。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryFacade } from '../../src/host/facade.js'
import { handleSessionEvent } from '../../src/index.js'

/**
 * 构造一个假的 `assistant/message` 事件。
 * @param {{ input?: number, cached?: number, cacheWrite?: number }} usage
 */
function assistantEvent(usage) {
  return {
    type: 'assistant/message',
    data: {
      usage: {
        inputTokens: usage.input ?? 0,
        outputTokens: 100,
        ...(usage.cached === undefined ? {} : { cacheReadTokens: usage.cached }),
        ...(usage.cacheWrite === undefined ? {} : { cacheWriteTokens: usage.cacheWrite }),
      },
    },
  }
}

/** 建一个已启动的门面。 */
function makeFacade(dataDir) {
  const facade = new MemoryFacade({ dataDir })
  facade.start()
  return facade
}

describe('usage 口径（实测缺陷回归）', () => {
  test('promptTokens 是 inputTokens 与 cacheReadTokens 之和，不是 inputTokens 本身', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
    const facade = makeFacade(dataDir)
    try {
      // 这是审计日志里出现过的真实组合：input 远小于 cached。
      handleSessionEvent(facade, {}, assistantEvent({ input: 253, cached: 460800 }), () => {})

      const snapshot = facade.observer.snapshot()
      // 观测器不应该因为这条样本进入 ANOMALY（那说明口径算错了）。
      assert.notEqual(
        snapshot.state,
        'ANOMALY',
        'cached must never exceed the prompt total; a larger cached reading means the two fields were added together',
      )
      assert.equal(snapshot.samples.length, 1)
    } finally {
      facade.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('零命中样本被正常记录，不产生 ANOMALY', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
    const facade = makeFacade(dataDir)
    try {
      handleSessionEvent(facade, {}, assistantEvent({ input: 415826, cached: 0 }), () => {})
      const snapshot = facade.observer.snapshot()
      assert.notEqual(snapshot.state, 'ANOMALY')
    } finally {
      facade.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('缓存写入量计入 prompt 总量（Anthropic 形态）', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
    const facade = makeFacade(dataDir)
    try {
      handleSessionEvent(facade, {}, assistantEvent({ input: 1000, cached: 0, cacheWrite: 500 }), () => {})
      const snapshot = facade.observer.snapshot()
      // 1500 总输入，0 命中 → 合法的零命中样本。
      assert.notEqual(snapshot.state, 'ANOMALY')
    } finally {
      facade.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('没有任何 usage 的事件被安全忽略', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
    const facade = makeFacade(dataDir)
    try {
      assert.doesNotThrow(() => handleSessionEvent(facade, {}, { type: 'assistant/message', data: {} }, () => {}))
      assert.doesNotThrow(() => handleSessionEvent(facade, {}, { type: 'step/start' }, () => {}))
      assert.doesNotThrow(() => handleSessionEvent(facade, {}, null, () => {}))
    } finally {
      facade.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('turn/start 递增轮次', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
    const facade = makeFacade(dataDir)
    try {
      assert.equal(facade.turn, 0)
      handleSessionEvent(facade, {}, { type: 'turn/start' }, () => {})
      assert.equal(facade.turn, 1)
      handleSessionEvent(facade, {}, { type: 'turn/start' }, () => {})
      assert.equal(facade.turn, 2)
    } finally {
      facade.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('配置模板可被自身解析（实测缺陷回归）', () => {
  test('首次启动写出的模板能被解析器读回且无 issue', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-cfg-'))
    const facade = makeFacade(dataDir)
    try {
      const described = facade.config.describe()
      assert.deepEqual(described.issues, [], 'the template the plugin writes must be parseable by its own parser')
    } finally {
      facade.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
