/**
 * Feature 隔离测试 —— 用可执行的方式证明「关掉任一项，其余全绿」。
 *
 * ## 为什么这条性质需要专门测
 *
 * 「六项增强独立拆分」是本项目对用户的核心承诺：用户可以只开其中一项，而
 * 不被其他项的状态牵连。这件事很容易在实现里悄悄破坏——比如某一项在
 * `activate()` 里顺手改了一个共享状态，于是关掉它之后别的项行为变了。
 *
 * 测法：对每一项做「只开这一项」与「关闭全部」两种配置，断言其余项的状态
 * 完全相同。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { FEATURE_NAMES } from '../src/contracts/index.js'
import { FeatureRegistry } from '../src/features/index.js'

/** 构造一个 feature 上下文（不依赖宿主）。 */
function makeContext() {
  return {
    log: () => {},
    nowTurns: () => 0,
    env: (name) => (name === 'TEST_EMBED_KEY' ? 'test-key' : undefined),
    dataDir: '.',
    audit: async () => {},
  }
}

/** 每一项的"最小可开启配置"。 */
const MINIMAL_ENABLED = {
  rTakeover: { enabled: true },
  pPin: { enabled: true },
  embeddingApi: { enabled: true, baseURL: 'https://example.invalid/v1', apiKeyEnv: 'TEST_EMBED_KEY', model: 'm' },
  embeddingLocal: { enabled: true },
  llmExtraction: { enabled: true },
  decay: { enabled: true, rules: [{ kind: 'task_state', halfLifeTurns: 20 }] },
}

describe('feature 隔离', () => {
  test('全部关闭时每一项都是 disabled', async () => {
    const registry = new FeatureRegistry(makeContext())
    const states = await registry.activateAll({})
    for (const name of FEATURE_NAMES) {
      assert.equal(states[name].state, 'disabled', `${name} must be disabled when its config is absent`)
    }
  })

  test('只开一项时，其余项仍然是 disabled（互不牵连）', async () => {
    for (const target of FEATURE_NAMES) {
      const registry = new FeatureRegistry(makeContext())
      const states = await registry.activateAll({ [target]: MINIMAL_ENABLED[target] })
      for (const name of FEATURE_NAMES) {
        if (name === target) {
          assert.notEqual(states[name].state, 'disabled', `${name} was enabled but reported disabled`)
          continue
        }
        assert.equal(
          states[name].state,
          'disabled',
          `enabling ${target} must not change the state of ${name} (got ${states[name].state})`,
        )
      }
      await registry.deactivateAll()
    }
  })

  test('全部开启时每一项都有明确状态（三态之一，不撒谎）', async () => {
    const registry = new FeatureRegistry(makeContext())
    const states = await registry.activateAll(MINIMAL_ENABLED)
    const valid = new Set(['disabled', 'ok', 'degraded', 'unavailable'])
    for (const name of FEATURE_NAMES) {
      assert.ok(valid.has(states[name].state), `${name} reported an unknown state: ${states[name].state}`)
    }
    await registry.deactivateAll()
  })

  test('degraded 与 unavailable 必须带 reason', async () => {
    const registry = new FeatureRegistry(makeContext())
    const states = await registry.activateAll({
      ...MINIMAL_ENABLED,
      decay: { enabled: true, rules: [] },
    })
    for (const name of FEATURE_NAMES) {
      const state = states[name]
      if (state.state === 'degraded' || state.state === 'unavailable') {
        assert.ok(
          typeof state.reason === 'string' && state.reason.length > 0,
          `${name} reported ${state.state} without a reason`,
        )
      }
    }
    await registry.deactivateAll()
  })

  test('一个 feature 抛错不影响其他 feature 激活', async () => {
    const registry = new FeatureRegistry(makeContext())
    // 注入一个会抛错的模块配置：embeddingApi 的 apiKeyEnv 指向不存在的变量，
    // 它自己会返回 unavailable；其余项必须照常。
    const states = await registry.activateAll({
      embeddingApi: { enabled: true, baseURL: '', apiKeyEnv: '' },
      pPin: { enabled: true },
      decay: { enabled: true, rules: [{ kind: 'fact' }] },
    })
    assert.equal(states.embeddingApi.state, 'unavailable')
    assert.notEqual(states.pPin.state, 'disabled', 'pPin must still activate')
    await registry.deactivateAll()
  })

  test('deactivateAll 后全部回到 disabled', async () => {
    const registry = new FeatureRegistry(makeContext())
    await registry.activateAll(MINIMAL_ENABLED)
    await registry.deactivateAll()
    const snapshot = registry.snapshot()
    for (const name of FEATURE_NAMES) {
      assert.equal(snapshot[name].state, 'disabled')
    }
  })

  test('报告顺序固定（按 FEATURE_NAMES，不受 Map 插入顺序影响）', async () => {
    const registry = new FeatureRegistry(makeContext())
    const states = await registry.activateAll({})
    assert.deepEqual(Object.keys(states), [...FEATURE_NAMES])
    await registry.deactivateAll()
  })
})
