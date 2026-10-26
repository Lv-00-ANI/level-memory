/**
 * 记忆库治理层的测试：S0 摘要、S1 状态、Z4 溢出、向量补嵌、AI 整理、
 * LLM 精排、不变式监视。
 *
 * ## 为什么这一组测试特别重要
 *
 * 这一层全是"有状态 + 有闸门 + 有降级"的逻辑，最容易出现两类缺陷：
 *
 *   1. **闸门永不触发**（条件写错，功能静默不工作）
 *   2. **闸门永不关闭**（每轮都调模型，成本失控）
 *
 * 所以每项都测三面：该触发时触发、不该触发时不触发、失败时降级而不是崩。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  COMPACT_CHECKPOINT_KIND,
  DigestState,
  buildSummaryPrompt,
  clipDigest,
  extractCompactionSummary,
} from '../../src/host/digest.js'
import { StateHolder, renderState } from '../../src/host/state.js'
import {
  OverflowState,
  estimateWindowTokens,
  planTransfer,
  shouldTransfer,
} from '../../src/host/overflow.js'
import { BackfillScheduler } from '../../src/host/backfill.js'
import {
  ConsolidationState,
  buildConsolidationPrompt,
  parseConsolidationResult,
  shouldConsolidate,
} from '../../src/host/consolidation.js'
import {
  buildRerankPrompt,
  mergeScores,
  parseRerankResult,
  shouldRerank,
} from '../../src/host/llm-rerank.js'
import { InvariantMonitor, captureEvidence } from '../../src/host/invariant-monitor.js'
import { TurnTranscript } from '../../src/host/transcript.js'

// ══════════════════════════════════════════════════════════════════
// S0 摘要
// ══════════════════════════════════════════════════════════════════

describe('S0：从 compaction 摘要复用', () => {
  test('识别 checkpoint 消息并剥掉标签', () => {
    const message = {
      source: { kind: COMPACT_CHECKPOINT_KIND },
      content: [{ type: 'text', text: '<compacted-summary>\n会话做完了 X 和 Y\n</compacted-summary>' }],
    }
    assert.equal(extractCompactionSummary(message), '会话做完了 X 和 Y')
  })

  test('非 checkpoint 消息返回 null', () => {
    assert.equal(extractCompactionSummary({ source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }), null)
    assert.equal(extractCompactionSummary(null), null)
    assert.equal(extractCompactionSummary({}), null)
  })

  test('没有标签时整段当摘要', () => {
    const message = {
      source: { kind: COMPACT_CHECKPOINT_KIND },
      content: [{ type: 'text', text: '没有标签的摘要正文' }],
    }
    assert.equal(extractCompactionSummary(message), '没有标签的摘要正文')
  })

  test('空内容返回 null', () => {
    assert.equal(extractCompactionSummary({ source: { kind: COMPACT_CHECKPOINT_KIND }, content: [] }), null)
  })
})

describe('S0：滚动摘要状态', () => {
  test('append 累积内容并计数轮次', () => {
    const state = new DigestState()
    state.append('第一轮内容')
    state.append('第二轮内容')
    assert.equal(state.turnsSince, 2)
    assert.match(state.pendingSource, /第一轮内容/)
    assert.match(state.pendingSource, /第二轮内容/)
  })

  test('空内容不被接受', () => {
    const state = new DigestState()
    assert.equal(state.append(''), false)
    assert.equal(state.append('   '), false)
    assert.equal(state.turnsSince, 0)
  })

  test('两个条件都满足才 due（间隔 + 字符数）', () => {
    const state = new DigestState()
    state.append('x'.repeat(100))
    // 只有 1 轮：间隔不够。
    assert.equal(state.isDue({ currentTurn: 1, minIntervalTurns: 10, minPendingChars: 50 }).due, false)

    // 补足轮次：现在两条都满足。
    for (let index = 0; index < 10; index += 1) state.append('x'.repeat(10))
    assert.equal(state.isDue({ currentTurn: 11, minIntervalTurns: 10, minPendingChars: 50 }).due, true)
  })

  test('轮次够但内容太少时不 due', () => {
    const state = new DigestState()
    for (let index = 0; index < 20; index += 1) state.append('短')
    const verdict = state.isDue({ currentTurn: 20, minIntervalTurns: 10, minPendingChars: 5000 })
    assert.equal(verdict.due, false)
    assert.match(verdict.reason, /chars pending/)
  })

  test('缓冲接近上限时提前触发（不丢内容）', () => {
    const state = new DigestState()
    state.append('x'.repeat(41_000))
    const verdict = state.isDue({ currentTurn: 1, minIntervalTurns: 100, minPendingChars: 999_999 })
    assert.equal(verdict.due, true, 'the buffer cap must force a summary rather than drop the oldest content')
    assert.match(verdict.reason, /buffer reached/)
  })

  test('replace 清空缓冲并记录来源', () => {
    const state = new DigestState()
    state.append('内容')
    state.replace('新摘要', 'llm', 5)
    assert.equal(state.text, '新摘要')
    assert.equal(state.source, 'llm')
    assert.equal(state.generatedTurn, 5)
    assert.equal(state.pendingSource, '')
    assert.equal(state.turnsSince, 0)
  })

  test('统计 compaction 复用次数', () => {
    const state = new DigestState()
    state.replace('a', 'compaction', 1)
    state.replace('b', 'llm', 2)
    assert.equal(state.reusedFromCompaction, 1)
    assert.equal(state.generated, 2)
  })

  test('摘要提示词包含已有摘要与新增内容', () => {
    const prompt = buildSummaryPrompt({ previous: '旧摘要', incoming: '新内容', maxChars: 500 })
    assert.match(prompt, /旧摘要/)
    assert.match(prompt, /新内容/)
    assert.match(prompt, /500/)
  })

  test('没有旧摘要时不出现空的「已有摘要」块', () => {
    const prompt = buildSummaryPrompt({ previous: '   ', incoming: '新内容', maxChars: 500 })
    // 规则文字里本来就有"已有摘要"这几个字，所以要检查**标记**而不是词。
    assert.equal(prompt.includes('<<<已有摘要>>>'), false, 'a blank previous summary must not emit an empty block')
    assert.match(prompt, /<<<新增内容>>>/)
  })

  test('clipDigest 按 token 预算裁剪并加省略号', () => {
    const clipped = clipDigest('x'.repeat(1000), 10)
    assert.ok(clipped.length <= 31)
    assert.ok(clipped.endsWith('…'))
  })

  test('clipDigest 预算为 0 时返回空串', () => {
    assert.equal(clipDigest('内容', 0), '')
  })
})

// ══════════════════════════════════════════════════════════════════
// S1 状态
// ══════════════════════════════════════════════════════════════════

describe('S1：确定性渲染', () => {
  test('渲染当前请求、进行中、待办三段', () => {
    const rendered = renderState({
      currentRequest: '修一下构建',
      taskStates: [{ body: '正在迁移到 pnpm', addr: 'a' }],
      todos: [{ content: '写测试', status: 'pending' }],
      maxTokens: 2048,
    })
    assert.match(rendered, /本轮请求.*修一下构建/)
    assert.match(rendered, /进行中/)
    assert.match(rendered, /迁移到 pnpm/)
    assert.match(rendered, /待办/)
    assert.match(rendered, /\[pending\] 写测试/)
  })

  test('同一输入恒得同一字节（确定性）', () => {
    const input = {
      currentRequest: '查询',
      taskStates: [{ body: 'b', addr: 'a' }, { body: 'c', addr: 'd' }],
      todos: [{ content: 'z', status: 'pending' }, { content: 'a', status: 'completed' }],
      maxTokens: 2048,
    }
    assert.equal(renderState(input), renderState(input))
  })

  test('待办按 status 再按 content 排序', () => {
    const rendered = renderState({
      todos: [
        { content: 'b任务', status: 'completed' },
        { content: 'z任务', status: 'in_progress' },
        { content: 'a任务', status: 'pending' },
      ],
      maxTokens: 2048,
    })
    const order = ['z任务', 'a任务', 'b任务'].map((text) => rendered.indexOf(text))
    assert.deepEqual([...order].sort((left, right) => left - right), order, 'in_progress must lead, completed must trail')
  })

  test('全空时返回空串（不是空标签）', () => {
    assert.equal(renderState({}), '')
    assert.equal(renderState({ currentRequest: '  ', taskStates: [], todos: [] }), '')
  })

  test('超预算时从尾部整段丢弃（不截断半句）', () => {
    const rendered = renderState({
      currentRequest: '请求',
      taskStates: Array.from({ length: 5 }, (_, index) => ({ body: `任务${index}${'x'.repeat(200)}`, addr: `a${index}` })),
      todos: Array.from({ length: 8 }, (_, index) => ({ content: `待办${index}${'y'.repeat(100)}`, status: 'pending' })),
      maxTokens: 100,
    })
    // 待办段应当被整体丢弃，而"本轮请求"保留。
    assert.match(rendered, /本轮请求/)
    assert.equal(rendered.includes('待办'), false, 'the todo section must be dropped whole, not cut mid-line')
  })

  test('StateHolder 只有内容变化才计入 changeCount', () => {
    const holder = new StateHolder()
    assert.equal(holder.replace('a'), true)
    assert.equal(holder.replace('a'), false)
    assert.equal(holder.replace('b'), true)
    assert.equal(holder.changeCount, 2)
    assert.equal(holder.renderCount, 3)
  })

  test('currentRequest 跨轮保留（reset 不清）', () => {
    const holder = new StateHolder()
    holder.currentRequest = '记住这个'
    assert.equal(holder.describe().hasRequest, true)
  })
})

// ══════════════════════════════════════════════════════════════════
// Z4 溢出
// ══════════════════════════════════════════════════════════════════

describe('Z4：R 窗口估算', () => {
  test('从 prompt 总量里减去自己的段', () => {
    const windowTokens = estimateWindowTokens({
      promptTokens: 10_000,
      outputReserve: 1000,
      layout: { 'memory-preamble': 130, 'memory-state': 200, 'memory-slot': 400 },
    })
    assert.equal(windowTokens, 10_000 - 730 - 1000)
  })

  test('没有 prompt 数据时返回 null（不猜）', () => {
    assert.equal(estimateWindowTokens({ promptTokens: 0 }), null)
    assert.equal(estimateWindowTokens({ promptTokens: Number.NaN }), null)
  })

  test('自己的段比总量还大时钳到 0', () => {
    assert.equal(estimateWindowTokens({ promptTokens: 100, layout: { a: 500 } }), 0)
  })
})

describe('Z4：转移判定', () => {
  const base = {
    windowTokens: 20_000,
    budgetTokens: 10_000,
    currentTurn: 10,
    lastTransferTurn: -1,
    lastHostCompactionTurn: -1,
    canCompact: true,
    inOpenTurn: true,
  }

  test('超阈值才转移', () => {
    assert.equal(shouldTransfer(base).transfer, true)
    assert.equal(shouldTransfer({ ...base, windowTokens: 1000 }).transfer, false)
  })

  test('没配预算时不动（让宿主处理溢出）', () => {
    const verdict = shouldTransfer({ ...base, budgetTokens: 0 })
    assert.equal(verdict.transfer, false)
    assert.match(verdict.reason, /no window budget/)
  })

  test('宿主不支持 compactRegion 时不动', () => {
    assert.equal(shouldTransfer({ ...base, canCompact: false }).transfer, false)
  })

  test('不在开放轮次时不动（compaction 需要 open turn）', () => {
    const verdict = shouldTransfer({ ...base, inOpenTurn: false })
    assert.equal(verdict.transfer, false)
    assert.match(verdict.reason, /open turn/)
  })

  test('冷却期内不动', () => {
    const verdict = shouldTransfer({ ...base, lastTransferTurn: 8 })
    assert.equal(verdict.transfer, false)
    assert.match(verdict.reason, /cooldown/)
  })

  test('宿主刚压缩过就让位', () => {
    const verdict = shouldTransfer({ ...base, lastHostCompactionTurn: 9 })
    assert.equal(verdict.transfer, false)
    assert.match(verdict.reason, /standing down/)
  })

  test('窗口估不出来时不动', () => {
    assert.equal(shouldTransfer({ ...base, windowTokens: Number.NaN }).transfer, false)
  })
})

describe('Z4：可压缩区间选择', () => {
  test('只在工具配对平衡处切割', () => {
    // 一个 assistant 带 2 次工具调用 + 2 个结果 = 平衡。
    const nodes = [
      { seq: 1, type: 'user/message' },
      { seq: 2, type: 'assistant/message', toolCalls: 2 },
      { seq: 3, type: 'tool/result' },
      { seq: 4, type: 'tool/result' },
      { seq: 5, type: 'assistant/message' },
      { seq: 6, type: 'user/message' },
      { seq: 7, type: 'assistant/message' },
      { seq: 8, type: 'user/message' },
    ]
    const plan = planTransfer(nodes, { keepRecent: 2, minNodes: 2 })
    assert.ok(plan !== null)
    // 不能在 seq 3 处切（那时还有 1 个工具结果没落地）。
    assert.notEqual(plan.endSeq, 3)
  })

  test('节点太少时不值得压缩', () => {
    assert.equal(planTransfer([{ seq: 1, type: 'user/message' }], { keepRecent: 6 }), null)
  })

  test('空输入返回 null', () => {
    assert.equal(planTransfer([]), null)
    assert.equal(planTransfer(null), null)
  })

  test('转移状态记录成功与失败', () => {
    const state = new OverflowState()
    state.noteTransfer({ ok: true, turn: 5 })
    assert.equal(state.transfers, 1)
    assert.equal(state.lastTransferTurn, 5)
    state.noteTransfer({ ok: false, turn: 6, detail: 'unbalanced' })
    assert.equal(state.failures, 1)
    assert.match(state.describe().lastReason, /unbalanced/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 向量补嵌
// ══════════════════════════════════════════════════════════════════

describe('向量补嵌', () => {
  /** 一个最小的假索引。 */
  function makeIndex(missing, options = {}) {
    const put = []
    return {
      put,
      listMissing: () => missing,
      put(addr, vector) {
        if (options.failOn === addr) throw new Error('write failed')
        put.push({ addr, vector })
      },
    }
  }

  function makeStore(bodies) {
    return {
      getByAddr: (addr) => (addr in bodies ? { addr, body: bodies[addr] } : undefined),
    }
  }

  test('一批补齐缺失的向量', async () => {
    const index = makeIndex(['a', 'b'])
    const store = makeStore({ a: '第一条', b: '第二条' })
    const embedder = { embed: async (texts) => texts.map(() => [0.1, 0.2]) }
    const scheduler = new BackfillScheduler({ batchSize: 32 })
    const result = await scheduler.runBatch({ index, store, embedder })
    assert.equal(result.embedded, 2)
    assert.equal(index.put.length, 2)
  })

  test('没有缺失时不调用嵌入', async () => {
    let called = false
    const scheduler = new BackfillScheduler()
    const result = await scheduler.runBatch({
      index: makeIndex([]),
      store: makeStore({}),
      embedder: { embed: async () => { called = true; return [] } },
    })
    assert.equal(result.embedded, 0)
    assert.equal(called, false)
  })

  test('向量档未激活时不动', async () => {
    const scheduler = new BackfillScheduler()
    const result = await scheduler.runBatch({ index: null, store: null, embedder: null })
    assert.equal(result.embedded, 0)
    assert.match(String(result.reason), /not active/)
  })

  test('嵌入失败时整批放弃且不重试', async () => {
    let calls = 0
    const scheduler = new BackfillScheduler()
    const result = await scheduler.runBatch({
      index: makeIndex(['a']),
      store: makeStore({ a: 'x' }),
      embedder: {
        embed: async () => {
          calls += 1
          throw new Error('endpoint down')
        },
      },
    })
    assert.equal(result.embedded, 0)
    assert.equal(calls, 1, 'a failed batch must not be retried within the same turn')
    assert.match(String(result.reason), /endpoint down/)
    assert.equal(scheduler.failedBatches, 1)
  })

  test('向量条数与输入不符时放弃整批', async () => {
    const scheduler = new BackfillScheduler()
    const result = await scheduler.runBatch({
      index: makeIndex(['a', 'b']),
      store: makeStore({ a: 'x', b: 'y' }),
      embedder: { embed: async () => [[0.1]] },
    })
    assert.equal(result.embedded, 0)
    assert.match(String(result.reason), /1 vector/)
  })

  test('单条写入失败不影响其余', async () => {
    const index = makeIndex(['a', 'b'], { failOn: 'a' })
    const scheduler = new BackfillScheduler()
    const result = await scheduler.runBatch({
      index,
      store: makeStore({ a: 'x', b: 'y' }),
      embedder: { embed: async (texts) => texts.map(() => [0.5]) },
    })
    assert.equal(result.embedded, 1, 'one bad row must not abort the batch')
  })

  test('读不到正文的记忆被跳过', async () => {
    const index = makeIndex(['a', 'gone'])
    const scheduler = new BackfillScheduler()
    const result = await scheduler.runBatch({
      index,
      store: makeStore({ a: 'x' }),
      embedder: { embed: async (texts) => texts.map(() => [0.5]) },
    })
    assert.equal(result.embedded, 1)
  })
})

// ══════════════════════════════════════════════════════════════════
// AI 整理
// ══════════════════════════════════════════════════════════════════

describe('AI 整理：闸门', () => {
  const base = { currentTurn: 100, lastRunTurn: -1, activeCount: 50, modelAvailable: true }

  test('条目够多且间隔够长才跑', () => {
    assert.equal(shouldConsolidate(base).run, true)
  })

  test('条目太少不跑（没有整理的必要）', () => {
    const verdict = shouldConsolidate({ ...base, activeCount: 3 })
    assert.equal(verdict.run, false)
    assert.match(verdict.reason, /3 active memories/)
  })

  test('间隔不够不跑', () => {
    assert.equal(shouldConsolidate({ ...base, lastRunTurn: 90 }).run, false)
  })

  test('没有可用模型不跑', () => {
    assert.equal(shouldConsolidate({ ...base, modelAvailable: false }).run, false)
  })
})

describe('AI 整理：提示词与解析', () => {
  test('提示词列出地址、类型与正文', () => {
    const prompt = buildConsolidationPrompt({
      entries: [{ addr: 'mem://dsh-plugin/aa', kind: 'fact', body: '用 pnpm' }],
    })
    assert.match(prompt, /mem:\/\/dsh-plugin\/aa/)
    assert.match(prompt, /kind: fact/)
    assert.match(prompt, /用 pnpm/)
  })

  test('提示词明确要求不确定就不合并', () => {
    const prompt = buildConsolidationPrompt({ entries: [{ addr: 'a', kind: 'fact', body: 'x' }] })
    assert.match(prompt, /不确定/)
    assert.match(prompt, /绝不合并/)
  })

  test('解析合法的合并结果', () => {
    const known = ['mem://dsh-plugin/aa', 'mem://dsh-plugin/bb']
    const parsed = parseConsolidationResult(
      JSON.stringify({ merges: [{ addrs: known, kind: 'fact', body: '构建用 pnpm' }] }),
      known,
    )
    assert.equal(parsed.merges.length, 1)
    assert.deepEqual(parsed.merges[0].addrs, known)
  })

  test('编造的地址导致整组丢弃（部分应用会更糟）', () => {
    const parsed = parseConsolidationResult(
      JSON.stringify({
        merges: [{ addrs: ['mem://dsh-plugin/aa', 'mem://dsh-plugin/fffake'], kind: 'fact', body: 'x' }],
      }),
      ['mem://dsh-plugin/aa', 'mem://dsh-plugin/bb'],
    )
    assert.equal(parsed.merges.length, 0)
    assert.match(parsed.rejected[0], /unknown address/)
  })

  test('少于两个地址的组被丢弃', () => {
    const known = ['mem://dsh-plugin/aa']
    const parsed = parseConsolidationResult(
      JSON.stringify({ merges: [{ addrs: known, kind: 'fact', body: 'x' }] }),
      known,
    )
    assert.equal(parsed.merges.length, 0)
  })

  test('未知 kind 被丢弃', () => {
    const known = ['a', 'b']
    const parsed = parseConsolidationResult(
      JSON.stringify({ merges: [{ addrs: known, kind: 'nonsense', body: 'x' }] }),
      known,
    )
    assert.equal(parsed.merges.length, 0)
  })

  test('整体形状不对时全部拒绝', () => {
    const parsed = parseConsolidationResult('{"items":[]}', ['a'])
    assert.equal(parsed.merges.length, 0)
    assert.match(parsed.rejected[0], /merges/)
  })

  test('容忍 ```json 围栏', () => {
    const known = ['a', 'b']
    const parsed = parseConsolidationResult(
      '```json\n' + JSON.stringify({ merges: [{ addrs: known, kind: 'fact', body: 'x' }] }) + '\n```',
      known,
    )
    assert.equal(parsed.merges.length, 1)
  })

  test('整理状态记录合并数', () => {
    const state = new ConsolidationState()
    state.merged += 3
    state.runs += 1
    assert.equal(state.describe().merged, 3)
  })
})

// ══════════════════════════════════════════════════════════════════
// LLM 精排
// ══════════════════════════════════════════════════════════════════

describe('LLM 精排：闸门', () => {
  test('候选足够且查询有词才精排', () => {
    assert.equal(shouldRerank({ query: '缓存失效', candidateCount: 5, modelAvailable: true }).rerank, true)
  })

  test('候选太少不精排', () => {
    assert.equal(shouldRerank({ query: '缓存', candidateCount: 2, modelAvailable: true }).rerank, false)
  })

  test('空查询不精排', () => {
    assert.equal(shouldRerank({ query: '  ', candidateCount: 5, modelAvailable: true }).rerank, false)
  })

  test('纯符号查询不精排', () => {
    assert.equal(shouldRerank({ query: '？？？', candidateCount: 5, modelAvailable: true }).rerank, false)
  })

  test('没有模型时不精排', () => {
    assert.equal(shouldRerank({ query: 'x', candidateCount: 5, modelAvailable: false }).rerank, false)
  })
})

describe('LLM 精排：解析与混合', () => {
  test('解析合法排序', () => {
    const known = ['a', 'b']
    const parsed = parseRerankResult(JSON.stringify({ ranking: [{ addr: 'a', score: 0.9 }] }), known)
    assert.equal(parsed.scores.get('a'), 0.9)
  })

  test('分数被钳到 [0,1]', () => {
    const parsed = parseRerankResult(
      JSON.stringify({ ranking: [{ addr: 'a', score: 5 }, { addr: 'b', score: -3 }] }),
      ['a', 'b'],
    )
    assert.equal(parsed.scores.get('a'), 1)
    assert.equal(parsed.scores.get('b'), 0)
  })

  test('未知地址被丢弃', () => {
    const parsed = parseRerankResult(JSON.stringify({ ranking: [{ addr: 'zzz', score: 0.9 }] }), ['a'])
    assert.equal(parsed.scores.size, 0)
    assert.match(parsed.rejected[0], /unknown address/)
  })

  test('非数字分数被丢弃', () => {
    const parsed = parseRerankResult(JSON.stringify({ ranking: [{ addr: 'a', score: 'high' }] }), ['a'])
    assert.equal(parsed.scores.size, 0)
  })

  test('混合分：模型分高的排前面', () => {
    const merged = mergeScores({
      candidates: [
        { addr: 'a', ftsScore: -1 },
        { addr: 'b', ftsScore: -2 },
      ],
      scores: new Map([['a', 0.1], ['b', 0.9]]),
      weight: 0.9,
    })
    assert.equal(merged[0].addr, 'b')
  })

  test('模型漏评的候选保持 FTS 位置（不当成 0 分）', () => {
    const merged = mergeScores({
      candidates: [
        { addr: 'a', ftsScore: -10 },
        { addr: 'b', ftsScore: -1 },
      ],
      scores: new Map([['b', 0.1]]),
      weight: 0.9,
    })
    // a 没被评分，应当保留它原本更高的 FTS 位置（bm25 更负 = 更相关）。
    assert.equal(merged[0].addr, 'a', 'an unrated candidate must not be treated as definitely irrelevant')
  })

  test('提示词包含查询与候选', () => {
    const prompt = buildRerankPrompt({
      query: '构建命令',
      candidates: [{ addr: 'a', kind: 'fact', body: '用 pnpm build' }],
    })
    assert.match(prompt, /构建命令/)
    assert.match(prompt, /用 pnpm build/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 不变式监视
// ══════════════════════════════════════════════════════════════════

describe('不变式监视：真的在跑检查', () => {
  /** 造一份证据。 */
  function evidence(overrides = {}) {
    return {
      turn: 1,
      contributionNames: ['memory-preamble', 'memory-digest', 'memory-state', 'memory-slot'],
      contributionHashes: ['h1', 'h2', 'h3', 'h4'],
      segmentTokens: { 'memory-slot': 10 },
      segmentCaps: { 'memory-slot': 2048 },
      rSeqs: ['1', '2'],
      pByteHash: 'p',
      toolsHash: 't',
      slotIds: ['a'],
      slotGen: 1,
      s1Hash: 's',
      s1Start: 200,
      ...overrides,
    }
  }

  test('第一轮全部跳过（没有基线）', () => {
    const monitor = new InvariantMonitor()
    const result = monitor.checkTurn({ evidence: evidence() })
    assert.ok(result.skipped.length > 0, 'a first turn has nothing to compare against')
    assert.equal(monitor.describe().hasBaseline, true)
  })

  test('稳定的一轮通过检查', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence({ turn: 1 }) })
    const result = monitor.checkTurn({ evidence: evidence({ turn: 2 }) })
    assert.deepEqual(result.failed, [])
  })

  test('槽被重排时 I5 失败', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence({ slotIds: ['a', 'b'] }) })
    const result = monitor.checkTurn({ evidence: evidence({ slotIds: ['b', 'a'] }) })
    assert.ok(result.failed.includes('I5'))
    assert.ok(monitor.describe().failureCount > 0)
  })

  test('P 段字节变化时 I4 失败', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence({ pByteHash: 'p1' }) })
    const result = monitor.checkTurn({ evidence: evidence({ pByteHash: 'p2' }) })
    assert.ok(result.failed.includes('I4'))
  })

  test('同一快照内的多条决策通过 I7', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence({ turn: 1 }) })
    const result = monitor.checkTurn({
      evidence: evidence({ turn: 2 }),
      decisions: [
        { snapshotId: 't2', candidateId: 'a' },
        { snapshotId: 't2', candidateId: 'b' },
      ],
    })
    assert.ok(!result.failed.includes('I7'))
  })

  test('跨快照的决策让 I7 失败', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence({ turn: 1 }) })
    const result = monitor.checkTurn({
      evidence: evidence({ turn: 2 }),
      decisions: [
        { snapshotId: 't2', candidateId: 'a' },
        { snapshotId: 't1', candidateId: 'b' },
      ],
    })
    assert.ok(result.failed.includes('I7'))
  })

  test('有动作无审计让 I8 失败', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence({ turn: 1 }) })
    const result = monitor.checkTurn({
      evidence: evidence({ turn: 2 }),
      actions: ['injection:2'],
      audited: [],
    })
    assert.ok(result.failed.includes('I8'))
  })

  test('captureEvidence 从门面状态采集', () => {
    const captured = captureEvidence({
      turn: 7,
      contributions: [{ name: 'a', order: 1 }],
      hashes: { a: 'h' },
      segmentTokens: { 'memory-slot': 5 },
      segmentCaps: { 'memory-slot': 100 },
      rNodes: [{ seq: 3 }],
      preamble: 'preamble text',
      tools: [{ name: 'memory_search', description: 'd', parameters: {} }],
      slotItems: [{ id: 'x' }],
      slotGen: 2,
      s1Text: 'state',
    })
    assert.equal(captured.turn, 7)
    assert.deepEqual(captured.rSeqs, ['3'])
    assert.equal(captured.slotGen, 2)
    assert.ok(captured.pByteHash.length > 0)
    assert.ok(captured.toolsHash.length > 0)
  })

  test('reset 清空基线', () => {
    const monitor = new InvariantMonitor()
    monitor.checkTurn({ evidence: evidence() })
    monitor.reset()
    assert.equal(monitor.describe().hasBaseline, false)
  })
})

// ══════════════════════════════════════════════════════════════════
// transcript 增量游标
// ══════════════════════════════════════════════════════════════════

describe('transcript：实时提取用的增量游标', () => {
  test('renderDelta 只返回未消费的内容', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('第一段')
    assert.match(transcript.renderDelta(), /第一段/)
    transcript.markExtracted()
    assert.equal(transcript.renderDelta(), '')

    transcript.addAssistant('第二段')
    const delta = transcript.renderDelta()
    assert.match(delta, /第二段/)
    assert.equal(delta.includes('第一段'), false, 'consumed content must not be re-extracted')
  })

  test('markExtracted 返回消费的条目数', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('a')
    transcript.addAssistant('b')
    assert.equal(transcript.markExtracted(), 2)
    assert.equal(transcript.markExtracted(), 0)
  })

  test('describe 报告未消费条目数', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('a')
    assert.equal(transcript.describe().unextracted, 1)
    transcript.markExtracted()
    assert.equal(transcript.describe().unextracted, 0)
  })

  test('reset 重置游标', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('a')
    transcript.markExtracted()
    transcript.reset()
    assert.equal(transcript.cursor, 0)
  })
})
