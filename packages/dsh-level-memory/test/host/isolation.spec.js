/**
 * 会话隔离与实时提取的集成测试。
 *
 * ## 这两个特性必须一起测
 *
 * 隔离决定"记忆写到哪、从哪读"；实时提取决定"什么时候写"。它们都在
 * `session/event` 这条通道上，单独测任何一个都无法发现装配问题：
 *
 *   - 隔离正确但提取是轮末的 → 记忆会写在**下一轮**的作用域里（可能是错的会话）
 *   - 提取实时但隔离没透传 → 记忆写进 workspace，任何会话都能看到
 *
 * 所以这里用真门面 + 真数据库，按真实事件顺序驱动。
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import { expandScopes } from '../../src/contracts/index.js'

/** @type {MemoryFacade} */
let facade
/** @type {string} */
let dataDir

/** 一个立刻返回固定 JSON 的假模型流。 */
const fakeStream = (payload) => async function* () {
  yield { kind: 'text-delta', delta: payload }
  yield { kind: 'finish' }
}

/** 建一个已启动的门面。 */
async function makeFacade(options = {}) {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-iso-'))
  const instance = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
  instance.setHostCapabilities({
    llmStream: fakeStream(options.payload ?? '{"items":[]}'),
  })
  instance.start()
  instance.sessionKey = options.sessionKey ?? 'session-A'
  instance.workspaceKey = '/my/project'
  await new Promise((resolve) => setTimeout(resolve, 200))
  return instance
}

afterEach(() => {
  try {
    facade?.stop()
  } catch {
    // 停止失败不影响断言结论。
  }
  facade = undefined
  if (dataDir !== undefined) {
    try {
      rmSync(dataDir, { recursive: true, force: true })
    } catch {
      // Windows 上 sqlite 文件可能仍被短暂持有。
    }
  }
})

// ══════════════════════════════════════════════════════════════════
// 作用域展开（隔离的底层机制）
// ══════════════════════════════════════════════════════════════════

/**
 * 写入一条记忆，**绕过写入闸门**。
 *
 * 本文件验证的是存储语义（rev、去重、取代链、遗忘、统计），与"值不值得记"
 * 是两件事。闸门的行为在 test/core/write-gate.spec.js 单独覆盖。
 */
const putMemory = (entry) => facade.memory.store_memory({ ...entry, bypassGate: true })

describe('作用域展开：隔离开关真的生效', () => {
  const base = { scope: 'session', scopeKey: 's1', sessionKey: 's1', workspaceKey: '/w' }

  test('默认展开出 session + workspace + global', () => {
    const scopes = expandScopes(base)
    assert.equal(scopes.length, 3)
    assert.equal(scopes[0].scope, 'session')
    assert.equal(scopes[2].scope, 'global')
  })

  test('includeGlobal=false 时不含 global（否则"隔离"是空话）', () => {
    const scopes = expandScopes({ ...base, includeGlobal: false })
    assert.equal(scopes.some((entry) => entry.scope === 'global'), false)
  })

  test('includeWorkspace=false 时不含 workspace', () => {
    const scopes = expandScopes({ ...base, includeWorkspace: false, includeGlobal: false })
    assert.deepEqual(scopes, [{ scope: 'session', scopeKey: 's1' }])
  })
})

// ══════════════════════════════════════════════════════════════════
// 隔离的写入与读取
// ══════════════════════════════════════════════════════════════════

describe('会话隔离：写入与召回', () => {
  test('默认写入 session 作用域（不是 workspace）', async () => {
    facade = await makeFacade()
    const scope = facade.writeScope()
    assert.equal(scope.scope, 'session')
    assert.equal(scope.scopeKey, 'session-A')
  })

  test('默认召回只查本会话（不带 workspace / global）', async () => {
    facade = await makeFacade()
    const recall = facade.recallScope()
    assert.equal(recall.includeGlobal, false)
    assert.equal(recall.includeWorkspace, false)
    assert.equal(recall.sessionKey, 'session-A')
  })

  test('关掉隔离后写入落到 workspace', async () => {
    facade = await makeFacade()
    facade.config.current.memory.isolation = 'workspace'
    const scope = facade.writeScope()
    assert.equal(scope.scope, 'workspace')
    assert.equal(scope.scopeKey, '/my/project')
    const recall = facade.recallScope()
    assert.equal(recall.includeGlobal, true)
    assert.equal(recall.includeWorkspace, true)
  })

  test('两个会话之间的记忆互不可见', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    // 会话 A 写一条。
    putMemory({
      body: '会话 A 的私有记忆：构建用 pnpm',
      kind: 'fact',
      scope: 'session',
      scopeKey: 'session-A',
    })

    // 会话 A 能召回。
    const inA = await facade.memory.recall({ query: '构建', ...facade.recallScope(), k: 5 })
    assert.equal(inA.hits.length, 1, 'session A must see its own memory')

    // 切到会话 B。
    facade.sessionKey = 'session-B'
    const inB = await facade.memory.recall({ query: '构建', ...facade.recallScope(), k: 5 })
    assert.equal(inB.hits.length, 0, 'session B must not see session A memories')
  })

  test('关掉隔离后同一工作区的两个会话互相可见', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    facade.config.current.memory.isolation = 'workspace'
    putMemory({
      body: '工作区共享记忆：测试命令是 node --test',
      kind: 'fact',
      scope: 'workspace',
      scopeKey: '/my/project',
    })
    facade.sessionKey = 'session-B'
    const inB = await facade.memory.recall({ query: '测试命令', ...facade.recallScope(), k: 5 })
    assert.equal(inB.hits.length, 1, 'with isolation off a workspace memory must be visible to other sessions')
  })

  test('全局记忆在隔离开启时也读不到（这是隔离的定义）', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    putMemory({
      body: '全局记忆：用户偏好中文',
      kind: 'preference',
      scope: 'global',
      scopeKey: '',
    })
    const result = await facade.memory.recall({ query: '中文', ...facade.recallScope(), k: 5 })
    assert.equal(result.hits.length, 0, 'isolation must exclude global memories too, or it is not isolation')
  })
})

// ══════════════════════════════════════════════════════════════════
// 实时提取
// ══════════════════════════════════════════════════════════════════

describe('实时提取', () => {
  test('用户消息一进来就能抽，不等轮末', async () => {
    facade = await makeFacade({ payload: '{"items":[{"kind":"preference","body":"构建用 pnpm"}]}' })
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.turn = 1
    facade.transcript.addUser('以后都用 pnpm 构建')

    const result = await facade.extractNow()
    assert.equal(result.path, 'llm')
    assert.equal(result.stored, 1)
    assert.ok(facade.memory.stats().counts.active >= 1)
  })

  test('实时提取后轮末只看到新增内容（不重复调模型）', async () => {
    /** @type {number} */
    let calls = 0
    dataDir = mkdtempSync(join(tmpdir(), 'dsh-iso-'))
    facade = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
    facade.setHostCapabilities({
      llmStream: (() => {
        return async function* () {
          calls += 1
          yield { kind: 'text-delta', delta: '{"items":[]}' }
          yield { kind: 'finish' }
        }
      })(),
    })
    facade.start()
    facade.sessionKey = 's'
    await new Promise((resolve) => setTimeout(resolve, 200))
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.turn = 1

    facade.transcript.addUser('以后都用 pnpm')
    await facade.extractNow()
    const afterRealtime = calls

    // 轮末新增助手回答（**带信号**，否则闸门会正确地拦下）：应当再次抽取。
    facade.transcript.addAssistant('踩坑：install_bundle 遇到未审核构建脚本会 fail closed')
    await facade.extractFromTurn()
    assert.ok(calls > afterRealtime, 'the turn-end sweep must still process the new assistant text')

    // 再跑一次：没有新内容，不该再调模型。
    const beforeIdle = calls
    const idle = await facade.extractFromTurn()
    // 断言机器可读的 `code` 而不是人读的 `reason`：后者随时可能改措辞。
    assert.equal(idle.code, 'no-new-content')
    assert.equal(calls, beforeIdle, 'an idle sweep must not call the model again')
  })

  test('闸门拦下时不推进游标（留给轮末合并再判）', async () => {
    facade = await makeFacade()
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.turn = 1
    facade.transcript.addUser('今天天气不错')
    const first = await facade.extractNow()
    assert.equal(first.gated, true)
    // 游标未推进：内容仍待处理。
    assert.ok(facade.transcript.describe().unextracted > 0)

    facade.transcript.addAssistant('以后都用 pnpm 构建')
    const second = await facade.extractFromTurn()
    assert.equal(second.gated, undefined, 'the combined text should now carry a signal')
  })

  test('并发调用被串行化（后来的直接跳过）', async () => {
    facade = await makeFacade()
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.transcript.addUser('以后都用 pnpm')
    facade.extracting = true
    assert.equal(await facade.extractNow(), null)
    facade.extracting = false
  })
})

// ══════════════════════════════════════════════════════════════════
// 整理的作用域
// ══════════════════════════════════════════════════════════════════

describe('AI 整理：范围跟随隔离', () => {
  test('隔离开启时只整理本会话的记忆', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.config.current.memory.consolidateMinEntries = 2
    facade.config.current.memory.consolidateEveryTurns = 0

    // 会话 A 两条，会话 B 两条。
    for (const body of ['A 的构建用 pnpm', 'A 的测试用 node --test']) {
      putMemory({ body, kind: 'fact', scope: 'session', scopeKey: 'session-A' })
    }
    for (const body of ['B 的部署用 docker', 'B 的镜像用 alpine']) {
      putMemory({ body, kind: 'fact', scope: 'session', scopeKey: 'session-B' })
    }

    // 让模型返回一个「合并 A 的两条」的结果。若范围错了，它会看到 B 的地址。
    let seenAddrs = []
    facade.hostCapabilities.llmStream = async function* () {
      yield { kind: 'text-delta', delta: '{"merges":[]}' }
      yield { kind: 'finish' }
    }
    // 拦截 prompt 来检查候选范围。
    const original = facade.hostCapabilities.llmStream
    facade.hostCapabilities.llmStream = async function* (options) {
      const text = options.messages[0].content[0].text
      seenAddrs = [...text.matchAll(/addr: (mem:\/\/[^\s]+)/gu)].map((match) => match[1])
      yield* original(options)
    }

    facade.turn = 100
    const result = await facade.maybeConsolidate()
    assert.ok(result.consolidated || result.reason.length > 0)
    assert.ok(seenAddrs.length > 0, 'the consolidation prompt must contain candidate addresses')
    assert.ok(seenAddrs.length <= 2, `isolation must cap the candidate set at session A's two memories, saw ${seenAddrs.length}`)
    assert.equal(facade.consolidation.lastScope, 'session:session-A')
  })

  test('隔离关闭时整理范围是全库', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    facade.config.current.memory.isolation = 'workspace'
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.config.current.memory.consolidateMinEntries = 2
    facade.config.current.memory.consolidateEveryTurns = 0

    for (const body of ['共享记忆一', '共享记忆二', '共享记忆三']) {
      putMemory({ body, kind: 'fact', scope: 'workspace', scopeKey: '/my/project' })
    }
    facade.hostCapabilities.llmStream = async function* () {
      yield { kind: 'text-delta', delta: '{"merges":[]}' }
      yield { kind: 'finish' }
    }
    facade.turn = 100
    const result = await facade.maybeConsolidate()
    assert.ok(result.consolidated || String(result.reason).length > 0)
    assert.equal(facade.consolidation.lastScope, 'all-scopes')
  })

  test('真正合并后旧条目变成 superseded 且可追溯', async () => {
    facade = await makeFacade({ sessionKey: 's' })
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.config.current.memory.consolidateMinEntries = 2
    facade.config.current.memory.consolidateEveryTurns = 0

    const first = putMemory({ body: '构建用 pnpm', kind: 'fact', scope: 'session', scopeKey: 's' })
    const second = putMemory({ body: '这个项目构建用 pnpm', kind: 'fact', scope: 'session', scopeKey: 's' })

    facade.hostCapabilities.llmStream = async function* () {
      yield {
        kind: 'text-delta',
        delta: JSON.stringify({
          merges: [{ addrs: [first.addr, second.addr], kind: 'fact', body: '构建使用 pnpm' }],
        }),
      }
      yield { kind: 'finish' }
    }
    facade.turn = 100
    await facade.maybeConsolidate()

    const stats = facade.memory.stats()
    assert.equal(stats.counts.superseded, 2, 'both source memories must be superseded, not deleted')
    assert.ok(stats.counts.active >= 1, 'the canonical memory must exist')
    // 被合并的条目仍可精确读取（记忆长期保留）。
    const old = facade.memory.get(first.addr)
    assert.equal(old?.status, 'superseded')
    assert.ok(typeof old?.supersededBy === 'string' && old.supersededBy.length > 0, 'the supersede chain must be readable')
  })
})

// ══════════════════════════════════════════════════════════════════
// LLM 精排档位
// ══════════════════════════════════════════════════════════════════

describe('LLM 精排：第三档召回', () => {
  test('没有向量档时用会话模型精排，档位报 llm', async () => {
    facade = await makeFacade()
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.refreshReranker()
    assert.equal(facade.effectiveRecallTier(), 'llm')
  })

  test('关掉 llmRerank 后退回 fts', async () => {
    facade = await makeFacade()
    facade.rememberRoute({}, { provider: 'p', model: 'm' })
    facade.config.current.recall.llmRerank = false
    facade.refreshReranker()
    assert.equal(facade.effectiveRecallTier(), 'fts')
  })

  test('没有模型调用能力时报 fts（不假装有语义召回）', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'dsh-iso-'))
    facade = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
    facade.start()
    await new Promise((resolve) => setTimeout(resolve, 200))
    facade.refreshReranker()
    assert.equal(facade.effectiveRecallTier(), 'fts')
  })
})

// ══════════════════════════════════════════════════════════════════
// S0 / S1 的实际内容
// ══════════════════════════════════════════════════════════════════

describe('S0 / S1：真的会渲染出内容', () => {
  test('compaction 摘要灌入后 S0 有内容', async () => {
    facade = await makeFacade()
    assert.equal(facade.digestText, '', 'S0 starts empty and must not fake content')
    facade.ingestCompactionSummary({
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '<compacted-summary>完成了注入管线与文档</compacted-summary>' }],
    })
    assert.match(facade.digestText, /注入管线与文档/)
    assert.equal(facade.overflow.lastHostCompactionTurn, facade.turn)
  })

  test('S1 渲染出本轮请求与进行中的任务（需显式开启）', async () => {
    facade = await makeFacade()
    // 「本轮请求」默认**不**进 S1：快照是按 append 语义追加的，每轮变化会
    // 造成永久累积，而那句话在紧随其后的用户消息里已经有了。
    facade.config.current.injection.s1.includeCurrentRequest = true
    facade.stateHolder.currentRequest = '修一下构建'
    putMemory({ body: '正在迁移到 pnpm', kind: 'task_state', scope: 'session', scopeKey: 'session-A' })
    facade.refreshState()
    assert.match(facade.stateText, /本轮请求/)
    assert.match(facade.stateText, /迁移到 pnpm/)
  })

  test('S1 内容不变时不重复计为变化', async () => {
    facade = await makeFacade()
    facade.config.current.injection.s1.includeCurrentRequest = true
    facade.stateHolder.currentRequest = '同一个请求'
    assert.equal(facade.refreshState(), true)
    assert.equal(facade.refreshState(), false, 'identical content must not count as a change')
  })

  test('describe 暴露 S0 / S1 / 隔离 / 整理 / 溢出 / 不变式', async () => {
    facade = await makeFacade()
    const described = facade.describe()
    for (const key of ['digest', 'state', 'isolation', 'overflow', 'consolidation', 'backfill', 'invariants']) {
      assert.ok(key in described, `memory_stats must expose ${key}`)
    }
    assert.equal(described.isolation.mode, 'session')
  })
})

describe('S1：本轮请求的来源', () => {
  test('默认**不**把本轮请求放进 S1（避免每轮快照累积）', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'dsh-s1c-'))
    facade = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
    facade.start()
    facade.sessionKey = 's'
    await new Promise((resolve) => setTimeout(resolve, 200))

    facade.transcript.addUser('修一下构建脚本')
    facade.refreshState()
    assert.equal(
      facade.stateText.includes('修一下构建脚本'),
      false,
      'the current request must not be duplicated into S1: the runtime-context snapshot is appended, so any per-turn change accumulates forever',
    )
  })

  test('开启 includeCurrentRequest 后用 transcript 的最近用户消息', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'dsh-s1-'))
    facade = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
    facade.start()
    facade.sessionKey = 's'
    await new Promise((resolve) => setTimeout(resolve, 200))

    facade.config.current.injection.s1.includeCurrentRequest = true
    facade.transcript.addUser('修一下构建脚本')
    facade.refreshState()
    assert.match(facade.stateText, /修一下构建脚本/)
  })

  test('显式设置的值优先于 transcript', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'dsh-s1b-'))
    facade = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
    facade.start()
    facade.sessionKey = 's'
    await new Promise((resolve) => setTimeout(resolve, 200))
    facade.config.current.injection.s1.includeCurrentRequest = true
    facade.transcript.addUser('transcript 里的内容')
    facade.stateHolder.currentRequest = '显式设置的内容'
    facade.refreshState()
    assert.match(facade.stateText, /显式设置的内容/)
    assert.equal(facade.stateText.includes('transcript 里的内容'), false)
  })
})
