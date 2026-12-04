/**
 * 前端接线的判据（规范 §4.3 / §5.1 / §9.2）。
 *
 * 这里验证的是"接缝"：
 * - 宿主能力缺席时**报 unavailable**，不拿假对象；
 * - 生命周期闸门按 `turn/end` 转空闲、按事件复位；
 * - 默认配置**是开的**（关掉要显式写 false）。
 *
 * @module test/host/frontend-wiring.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import { DEFAULT_CONFIG } from '../../src/host/config.js'

/** 造一个门面（不 start，只测适配器与闸门）。 */
function makeFacade() {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-fe-'))
  return { facade: new MemoryFacade({ dataDir }), dataDir }
}

describe('模型服务适配器', () => {
  test('没有 llmStream 能力时返回 undefined（不造假对象）', () => {
    const { facade, dataDir } = makeFacade()
    try {
      assert.equal(facade.serviceLlm, undefined)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('注入 llmStream 后适配成 { stream }，且不透传额外字段', () => {
    const { facade, dataDir } = makeFacade()
    try {
      const calls = []
      facade.setHostCapabilities({
        llmStream: (request) => {
          calls.push(request)
          return (async function* () { yield { type: 'finish' } })()
        },
      })
      const llm = facade.serviceLlm
      assert.equal(typeof llm?.stream, 'function')
      void llm.stream({ messages: [] })
      assert.deepEqual(calls[0], { messages: [] })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('没有 webSearch 能力时 skillSearch 为 undefined', () => {
    const { facade, dataDir } = makeFacade()
    try {
      assert.equal(facade.skillSearch, undefined)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('有 webSearch 时包成 (query) => results 的形状', async () => {
    const { facade, dataDir } = makeFacade()
    try {
      facade.setHostCapabilities({ webSearch: async (query) => [{ url: 'https://github.com/a.md', name: query }] })
      const results = await facade.skillSearch('pnpm')
      assert.equal(results.length, 1)
      assert.equal(results[0].name, 'pnpm')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('生命周期闸门', () => {
  test('turn/end 转空闲后只允许收尾类任务', () => {
    const { facade, dataDir } = makeFacade()
    try {
      const gate = facade.lifecycleGate
      gate.note({ type: 'turn/end' })
      assert.equal(gate.canStart({ kind: 'extract' }), false, 'idle window must not allow extraction')
      assert.equal(gate.canStart({ kind: 'finish' }), true, 'finish must be allowed in the window')
      assert.equal(gate.canStart({ kind: 'review' }), true)
      assert.equal(gate.canStart({ kind: 'summary' }), true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('任意事件把状态复位为活跃，全部服务恢复可用', () => {
    const { facade, dataDir } = makeFacade()
    try {
      const gate = facade.lifecycleGate
      gate.note({ type: 'turn/end' })
      gate.note({ type: 'user/message' })
      assert.equal(gate.canStart({ kind: 'extract' }), true)
      assert.equal(gate.describe().active, true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('到期时刻被持久化（重启后仍能判定）', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-fe2-'))
    try {
      const first = new MemoryFacade({ dataDir })
      first.lifecycleGate.note({ type: 'turn/end' })
      const deadline = first.lifecycleGate.describe().deadline
      assert.equal(typeof deadline, 'string')

      // 同一 dataDir 新建门面：应读回同一个到期时刻
      const second = new MemoryFacade({ dataDir })
      assert.equal(second.lifecycleGate.describe().deadline, deadline)
      assert.equal(second.lifecycleGate.describe().active, false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('默认配置是开的', () => {
  test('services / skills / subagents 三块默认启用', () => {
    assert.equal(DEFAULT_CONFIG.services.enabled, true)
    assert.equal(DEFAULT_CONFIG.services.concurrency, 2)
    assert.equal(DEFAULT_CONFIG.skills.enabled, true)
    assert.equal(DEFAULT_CONFIG.skills.allowFetch, true)
    assert.equal(DEFAULT_CONFIG.subagents.inject, true)
    assert.equal(DEFAULT_CONFIG.subagents.read, true)
  })

  test('子代理写操作默认进观察期，且不给 global 作用域', () => {
    assert.equal(DEFAULT_CONFIG.subagents.write, 'defer')
    assert.deepEqual([...DEFAULT_CONFIG.subagents.scopes], ['session', 'workspace'])
    assert.equal(DEFAULT_CONFIG.subagents.scopes.includes('global'), false)
  })
})