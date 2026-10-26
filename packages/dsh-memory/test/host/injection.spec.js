/**
 * 注入管线与会话文本的测试。
 *
 * ## 这组测试要证明什么
 *
 * 在此之前 `resolveBudget()` 与 `appendTail()` 都写好了、都测过，但**从未
 * 被调用**——装完插件槽永远是空的。函数全绿、系统是死的。
 *
 * 所以这里的重点不是"函数对不对"（那些已有测试），而是：
 *
 *   1. **管线真的把记忆从库里搬到了槽里**
 *   2. **槽的 I5 不变式在真实调用序列下仍成立**（只追加、只尾部淘汰）
 *   3. **每条决策都留了审计**（I8）
 *   4. **闸门与规则抽取对同一输入给出一致判断**（这是真实 bug 的回归）
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { SqliteStore } from '../../src/backend/sqlite.js'
import { MemoryService } from '../../src/backend/service.js'
import { InjectionSlot } from '../../src/core/slot.js'
import { runInjection, rankRelevance, toCandidate, KIND_CRITICALITY } from '../../src/host/injection.js'
import { TurnTranscript, visibleText, toolOutcome } from '../../src/host/transcript.js'
import { RouteTracker } from '../../src/host/route.js'
import { gate, ruleExtract, sentences, toStoreEntries } from '../../src/features/llm-extraction/rules.js'

/** @type {SqliteStore} */
let store
/** @type {MemoryService} */
let memory

beforeEach(() => {
  store = new SqliteStore({ path: ':memory:' }).open()
  memory = new MemoryService({ store })
})

afterEach(() => {
  store.close()
})

/** 造一个默认槽。 */
function makeSlot(overrides = {}) {
  return new InjectionSlot({
    maxTokensPerInjection: 512,
    maxTokensTotal: 2048,
    maxInjectionsPerTurn: 3,
    slotBreakTokens: 2048,
    minValueThreshold: 0.45,
    ...overrides,
  })
}

describe('注入管线：真的把记忆搬进槽', () => {
  test('空库时不产生候选', async () => {
    const slot = makeSlot()
    const result = await runInjection({
      memory,
      slot,
      budget: { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.45 },
      query: { query: '缓存', scope: 'workspace', scopeKey: '/w', k: 8, timeoutMs: 3000 },
      turn: 1,
      snapshotId: 't1',
    })
    assert.equal(result.recalled, 0)
    assert.equal(result.accepted, 0)
    assert.equal(slot.items.length, 0)
  })

  test('库里有记忆时真的写进槽（这是补上的最大缺口）', async () => {
    memory.store_memory({
      body: '缓存前缀的稳定性决定命中率',
      kind: 'fact',
      scope: 'workspace',
      scopeKey: '/w',
      source: { kind: 'extractor', turn: 0 },
    })
    const slot = makeSlot()
    const result = await runInjection({
      memory,
      slot,
      budget: { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.2 },
      query: { query: '缓存', scope: 'workspace', scopeKey: '/w', k: 8, timeoutMs: 3000 },
      turn: 1,
      snapshotId: 't1',
    })
    assert.equal(result.recalled, 1)
    assert.equal(result.accepted, 1)
    assert.equal(slot.items.length, 1, 'the pipeline must actually append the recall result to the slot')
    assert.match(slot.render(), /缓存前缀的稳定性/)
  })

  test('已渲染内容包含在槽的渲染结果里', async () => {
    memory.store_memory({ body: '用 pnpm 构建', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const slot = makeSlot()
    await runInjection({
      memory,
      slot,
      budget: { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.1 },
      query: { query: 'pnpm', scope: 'workspace', scopeKey: '/w', k: 5, timeoutMs: 3000 },
      turn: 1,
      snapshotId: 't1',
    })
    const rendered = slot.render()
    assert.match(rendered, /\[fact\]/)
    assert.match(rendered, /pnpm/)
  })

  test('已在槽里的条目不重复注入', async () => {
    memory.store_memory({ body: '重复注入检查', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const slot = makeSlot()
    const query = { query: '重复注入', scope: 'workspace', scopeKey: '/w', k: 5, timeoutMs: 3000 }
    const budget = { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.1 }
    await runInjection({ memory, slot, budget, query, turn: 1, snapshotId: 't1' })
    const first = slot.items.length
    await runInjection({ memory, slot, budget, query, turn: 2, snapshotId: 't2' })
    assert.equal(slot.items.length, first, 'the same memory must not be appended twice')
  })

  test('I5 在多次注入后仍成立（只追加）', async () => {
    for (const body of ['关于缓存的第一条', '关于缓存的第二条', '关于缓存的第三条']) {
      memory.store_memory({ body, kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    }
    const slot = makeSlot({ maxTokensTotal: 4096 })
    const budget = { maxTokensPerInjection: 512, maxTokensTotal: 4096, maxInjectionsPerTurn: 3, minValueThreshold: 0.1 }
    const query = { query: '缓存', scope: 'workspace', scopeKey: '/w', k: 5, timeoutMs: 3000 }

    /** @type {string[]} */
    const snapshots = []
    for (let turn = 1; turn <= 3; turn += 1) {
      await runInjection({ memory, slot, budget, query: { ...query, query: `缓存${turn}` }, turn, snapshotId: `t${turn}` })
      snapshots.push(slot.items.map((item) => item.id).join(','))
    }
    // 后一轮的 id 序列必须以前一轮为前缀（只追加，不重排）。
    for (let index = 1; index < snapshots.length; index += 1) {
      const previous = snapshots[index - 1].length === 0 ? [] : snapshots[index - 1].split(',')
      const current = snapshots[index].length === 0 ? [] : snapshots[index].split(',')
      for (const [position, id] of previous.entries()) {
        assert.equal(current[position], id, 'slot order must be append-only (I5)')
      }
    }
  })

  test('价值门槛真的拦住低价值候选', async () => {
    memory.store_memory({ body: '一条普通的事', kind: 'task_state', scope: 'workspace', scopeKey: '/w' })
    const slot = makeSlot()
    // 门槛设为 0.99：任何候选都不可能通过。
    const result = await runInjection({
      memory,
      slot,
      budget: { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.99 },
      query: { query: '普通', scope: 'workspace', scopeKey: '/w', k: 5, timeoutMs: 3000 },
      turn: 1,
      snapshotId: 't1',
    })
    assert.equal(result.accepted, 0)
    assert.equal(slot.items.length, 0)
    assert.ok(result.decisions.some((decision) => decision.decision === 'REJECT_LOW_VALUE'))
  })

  test('每条决策都有审计记录（I8）', async () => {
    memory.store_memory({ body: '审计覆盖检查', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    /** @type {{ kind: string, detail: any }[]} */
    const audits = []
    const slot = makeSlot()
    await runInjection({
      memory,
      slot,
      budget: { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.1 },
      query: { query: '审计', scope: 'workspace', scopeKey: '/w', k: 5, timeoutMs: 3000 },
      turn: 1,
      snapshotId: 't1',
      audit: (kind, detail) => audits.push({ kind, detail }),
    })
    assert.ok(audits.some((entry) => entry.kind === 'injection'), 'every decision must be audited')
    const accepted = audits.find((entry) => entry.kind === 'injection' && entry.detail.decision === 'ACCEPT')
    assert.ok(accepted !== undefined)
    // 记账纪律：两个口径都必须在场，且不互相冒充。
    assert.equal(typeof accepted.detail.recomputeMarginal, 'number')
    assert.equal(typeof accepted.detail.recomputeRequest, 'number')
    assert.equal(accepted.detail.snapshotId, 't1')
  })

  test('召回超时被硬截止，不抛错', async () => {
    const slot = makeSlot()
    const slowMemory = {
      recall: () => new Promise(() => {}), // 永不 settle
    }
    const result = await runInjection({
      memory: /** @type {any} */ (slowMemory),
      slot,
      budget: { maxTokensPerInjection: 512, maxTokensTotal: 2048, maxInjectionsPerTurn: 3, minValueThreshold: 0.1 },
      query: { query: 'x', scope: 'workspace', scopeKey: '/w', k: 5, timeoutMs: 30 },
      turn: 1,
      snapshotId: 't1',
    })
    assert.equal(result.skipped, 'recall-timeout')
    assert.equal(slot.items.length, 0)
  })
})

describe('注入管线：候选打分', () => {
  test('排名越靠前相关度越高', () => {
    assert.equal(rankRelevance(0), 1)
    assert.ok(rankRelevance(1) < rankRelevance(0))
    assert.ok(rankRelevance(5) < rankRelevance(1))
    assert.equal(rankRelevance(-1), 0)
  })

  test('偏好比事实的约束强度更高', () => {
    assert.ok(KIND_CRITICALITY.preference > KIND_CRITICALITY.fact)
    assert.ok(KIND_CRITICALITY.decision > KIND_CRITICALITY.fact)
  })

  test('用户显式写入的来源优先级最高', () => {
    const userCandidate = toCandidate({
      hit: { addr: 'a', kind: 'fact', body: 'x'.repeat(10), source: { kind: 'user', turn: 1 } },
      rank: 0,
      currentTurn: 2,
    })
    const extractorCandidate = toCandidate({
      hit: { addr: 'b', kind: 'fact', body: 'x'.repeat(10), source: { kind: 'extractor', turn: 1 } },
      rank: 0,
      currentTurn: 2,
    })
    assert.equal(userCandidate.sourcePriority, 0)
    assert.equal(extractorCandidate.sourcePriority, 1)
  })

  test('年龄来自 source.turn，越旧价值越低', () => {
    const fresh = toCandidate({ hit: { addr: 'a', kind: 'fact', body: 'x'.repeat(20), source: { turn: 10 } }, rank: 0, currentTurn: 10 })
    const stale = toCandidate({ hit: { addr: 'b', kind: 'fact', body: 'x'.repeat(20), source: { turn: 0 } }, rank: 0, currentTurn: 10 })
    assert.ok(fresh.value > stale.value)
  })
})

describe('会话文本累积', () => {
  test('采集用户、助手、工具三类内容', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('这个项目用 pnpm')
    transcript.addAssistant('好的，我记下了')
    transcript.addTool('shell', 'npm ERR! code ENOENT', true)
    assert.equal(transcript.entries.length, 3)
    const rendered = transcript.render()
    assert.match(rendered, /\[user\]/)
    // 代理发言的标签是 [agent]：它同时可能是子代理或别的代理，用中性的
    // "agent" 比 "assistant" 更准确。
    assert.match(rendered, /\[agent\]/)
    assert.match(rendered, /\[tool\]/)
    assert.match(rendered, /\[error\] shell/)
  })

  test('reset 清空条目但保留最近用户文本', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('记住这个')
    transcript.reset()
    assert.equal(transcript.entries.length, 0)
    // 保留的理由：pre-step 与 session/event 的到达顺序不保证，
    // 清空会让注入拿不到查询文本。
    assert.equal(transcript.latestUserText, '记住这个')
  })

  test('超上限时丢弃新内容而不是裁旧内容', () => {
    const transcript = new TurnTranscript()
    let accepted = 0
    for (let index = 0; index < 100; index += 1) {
      if (transcript.addUser(`第 ${index} 条：${'很长的内容'.repeat(50)}`)) accepted += 1
    }
    assert.ok(accepted > 0)
    assert.ok(transcript.dropped > 0, 'overflow must be counted, not silently swallowed')
    // 最早接受的那条必须还在（丢弃的是后来的）。
    assert.match(transcript.entries[0].text, /第 0 条/)
  })

  test('空内容不被接受', () => {
    const transcript = new TurnTranscript()
    assert.equal(transcript.addUser('   '), false)
    assert.equal(transcript.addAssistant(''), false)
    assert.equal(transcript.isEmpty, true)
  })

  test('工具输出被截断', () => {
    const transcript = new TurnTranscript()
    transcript.addTool('read', 'x'.repeat(5000))
    assert.ok(transcript.entries[0].text.length < 1000, 'long tool output must be clipped before it reaches the model')
  })

  test('visibleText 只取 text 块，跳过 tool-call 与 thinking', () => {
    const text = visibleText({
      content: [
        { type: 'thinking', text: '内心独白' },
        { type: 'text', text: '这是可见回答' },
        { type: 'tool-call', toolName: 'x' },
      ],
    })
    assert.equal(text, '这是可见回答')
  })

  test('toolOutcome 提取工具名与错误标记', () => {
    const outcome = toolOutcome({ toolName: 'shell', isError: true, content: [{ type: 'text', text: 'boom' }] })
    assert.equal(outcome.toolName, 'shell')
    assert.equal(outcome.isError, true)
    assert.equal(outcome.output, 'boom')
  })

  test('describe 报告用量', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('abc')
    const described = transcript.describe()
    assert.equal(described.entries, 1)
    assert.equal(described.used.user, 3)
  })
})

describe('路由追踪', () => {
  test('记录并取回 agent 的路由', () => {
    const tracker = new RouteTracker()
    const agent = {}
    tracker.remember(agent, { provider: 'p1', model: 'm1' })
    assert.equal(tracker.get(agent).provider, 'p1')
    assert.equal(tracker.get(agent).model, 'm1')
  })

  test('未知 agent 退回最近一次路由', () => {
    const tracker = new RouteTracker()
    tracker.remember({}, { provider: 'p1', model: 'm1' })
    assert.equal(tracker.get({}).provider, 'p1')
  })

  test('无记录时返回 null', () => {
    assert.equal(new RouteTracker().get(), null)
  })

  test('缺 provider 或 model 时不记录（不猜）', () => {
    const tracker = new RouteTracker()
    assert.equal(tracker.remember({}, { model: 'm' }), null)
    assert.equal(tracker.remember({}, { provider: 'p' }), null)
    assert.equal(tracker.get(), null)
  })
})

describe('抽取闸门与规则（一致性回归）', () => {
  /** 覆盖常见说法，中英都有。 */
  const SHOULD_EXTRACT = [
    '以后都用 pnpm 构建',
    '记住：这个项目用 pnpm',
    '不要用 npm 装依赖',
    '以后都用中文回答',
    '改用 electron-store 而不是 electron-config',
    '这个项目用的是 pnpm',
    '踩坑：install_bundle 遇到未审核构建脚本会 fail closed',
    '接下来要实现注入管线',
    'Always use LF line endings',
    '正在修复那个 bug',
  ]

  const SHOULD_SKIP = ['今天天气不错', '好的', '继续', '嗯', '第二个文件呢', '']

  test('有信号的文本被抽到', () => {
    for (const text of SHOULD_EXTRACT) {
      const verdict = gate(text)
      assert.equal(verdict.extract, true, `expected a signal in ${JSON.stringify(text)}`)
      assert.ok(verdict.kinds.length > 0)
    }
  })

  test('无信号的文本被跳过', () => {
    for (const text of SHOULD_SKIP) {
      assert.equal(gate(text).extract, false, `expected no signal in ${JSON.stringify(text)}`)
    }
  })

  test('闸门与规则抽取对同一输入给出一致判断（真实 bug 回归）', () => {
    // 第一版闸门有 12 字符门槛，导致"说跳过但规则能抽出条目"——
    // 两个函数对同一输入给出相反判断，比漏抽更严重。
    for (const text of [...SHOULD_EXTRACT, ...SHOULD_SKIP]) {
      const verdict = gate(text)
      const extracted = ruleExtract({ text, turn: 1 })
      assert.equal(
        verdict.extract,
        extracted.items.length > 0,
        `gate and rules disagree on ${JSON.stringify(text)}: gate=${verdict.extract}, rules=${extracted.items.length}`,
      )
    }
  })

  test('短句也能抽出（中文信息密度高）', () => {
    // "以后都用中文回答" 只有 8 个字符，但它是一条完整的偏好。
    const result = ruleExtract({ text: '以后都用中文回答', turn: 1 })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].kind, 'preference')
  })

  test('抽取结果按类型分类正确', () => {
    const cases = [
      ['以后都用 pnpm', 'preference'],
      ['决定改用 electron-store', 'decision'],
      ['踩坑：报错了', 'pitfall'],
      ['这个项目用的是 pnpm', 'fact'],
      ['接下来要重构', 'task_state'],
    ]
    for (const [text, kind] of cases) {
      const result = ruleExtract({ text, turn: 1 })
      assert.equal(result.items[0]?.kind, kind, `expected ${kind} for ${JSON.stringify(text)}`)
    }
  })

  test('渲染器前缀被剥掉（那是产物不是内容）', () => {
    const result = ruleExtract({ text: '[user] 以后都用 pnpm', turn: 1 })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].body.includes('[user]'), false)
  })

  test('同一条重复出现只抽一次', () => {
    const result = ruleExtract({ text: '以后都用 pnpm。\n\n以后都用 pnpm。', turn: 1 })
    assert.equal(result.items.length, 1)
  })

  test('超长句子被截断', () => {
    const result = ruleExtract({ text: `以后都用 ${'x'.repeat(1000)}`, turn: 1 })
    assert.ok(result.items[0].body.length <= 301)
  })

  test('条数有上限', () => {
    const text = new Array(20).fill('以后都用 pnpm').join('。')
    const result = ruleExtract({ text, turn: 1, maxItems: 3 })
    assert.ok(result.items.length <= 3)
  })

  test('sentences 按句末标点切分', () => {
    assert.deepEqual(sentences('第一句内容在这里。第二句内容也在。'), ['第一句内容在这里。', '第二句内容也在。'])
  })

  test('toStoreEntries 给每条补上可追溯的出处', () => {
    const entries = toStoreEntries([{ kind: 'fact', body: 'x' }], { turn: 5, extractor: 'rule' })
    assert.equal(entries[0].turn, 5)
    assert.equal(entries[0].source.extractor, 'rule')
    assert.equal(entries[0].source.turn, 5)
  })
})
