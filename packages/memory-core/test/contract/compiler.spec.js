/**
 * 注入编译器测试 —— 钉住段稳定性与降级矩阵。
 *
 * 重点两类：
 * 1. **缓存友好**：同样的输入必须产出同样的段哈希（否则每轮都在打碎缓存）；
 * 2. **降级矩阵**：DSH 上没有原地替换通道（设计 §9），请求替换必须降级成追加，
 *    且降级必须留痕（I6）。
 *
 * @module test/contract/compiler.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_PREAMBLE,
  SEGMENT_ORDER,
  compileInjectionPlan,
  diffPlans,
  estimateTokens,
  fillSegment,
  fuseRanks,
  hashSegment,
  planDegradation,
  renderCandidateLine,
  sortForInjection,
} from '../../src/inject/compiler.js'

/** 完整能力的通道位（假想的"什么都能做"的前端）。 */
const FULL_CAPACITY = Object.freeze({
  tools: true,
  instructions: true,
  systemPromptSegment: true,
  runtimeContext: true,
  hookContext: true,
  usage: true,
  historyRewrite: true,
  replaceInPlace: true,
})

/** DSH 原生插件的真实能力位：能写段、能写上下文，但**不能原地替换**。 */
const DSH_CAPACITY = Object.freeze({
  tools: true,
  instructions: true,
  systemPromptSegment: true,
  runtimeContext: true,
  hookContext: false,
  usage: true,
  historyRewrite: false,
  replaceInPlace: false,
})

/** 造一条候选。 */
function candidate(overrides = {}) {
  return {
    memory_id: 'mem_01',
    transient: false,
    candidate: {
      version: 1,
      kind: 'fact',
      body: '构建用 pnpm',
      score: 0.5,
      pin: false,
      ...overrides,
    },
  }
}

// ══════════════════════════════════════════════════════════════════
// token 估算
// ══════════════════════════════════════════════════════════════════

describe('estimateTokens：宁可高估，不许低估', () => {
  test('空文本是 0', () => {
    assert.equal(estimateTokens(''), 0)
  })

  test('中文按 1 字 1 token', () => {
    assert.equal(estimateTokens('构建用'), 3)
  })

  test('ASCII 按 4 字符 1 token（向上取整）', () => {
    assert.equal(estimateTokens('abcd'), 1)
    assert.equal(estimateTokens('abcde'), 2)
  })

  test('中文混英文分别计', () => {
    // 3 个汉字 + 4 个 ASCII = 3 + 1 = 4
    assert.equal(estimateTokens('构建用abcd'), 4)
  })

  test('非字符串返回 0（不抛错，预算是软约束）', () => {
    assert.equal(estimateTokens(/** @type {any} */ (undefined)), 0)
  })
})

// ══════════════════════════════════════════════════════════════════
// 段哈希：缓存友好的判据
// ══════════════════════════════════════════════════════════════════

describe('hashSegment：内容不变则哈希不变', () => {
  test('相同内容相同哈希', () => {
    assert.equal(hashSegment('abc'), hashSegment('abc'))
  })

  test('一个字符不同即不同', () => {
    assert.notEqual(hashSegment('abc'), hashSegment('abd'))
  })

  test('空白差异也算不同 —— 缓存按字节比', () => {
    assert.notEqual(hashSegment('abc'), hashSegment('abc '))
  })

  test('哈希是固定长度（可安全进审计）', () => {
    assert.equal(hashSegment('any length text at all').length, 16)
  })
})

// ══════════════════════════════════════════════════════════════════
// 渲染与排序
// ══════════════════════════════════════════════════════════════════

describe('renderCandidateLine：格式固定，模型能认出这不是用户的话', () => {
  test('带 [mem] 前缀与 kind', () => {
    assert.equal(renderCandidateLine({ kind: 'fact', body: '构建用 pnpm' }), '[mem] fact · 构建用 pnpm')
  })

  test('折叠正文里的换行与多余空白（一行一条，不破坏段落结构）', () => {
    assert.equal(renderCandidateLine({ kind: 'decision', body: '第一行\n\n  第二行  ' }), '[mem] decision · 第一行 第二行')
  })
})

describe('sortForInjection：必须是全序（I5）', () => {
  test('pin 优先于分数', () => {
    const items = [candidate({ score: 0.9 }), { ...candidate({ score: 0.1, pin: true }), memory_id: 'mem_02' }]
    assert.equal(sortForInjection(items)[0].memory_id, 'mem_02')
  })

  test('同分时用 memory_id 破平，结果与输入顺序无关', () => {
    const a = { ...candidate({ score: 0.5 }), memory_id: 'mem_B' }
    const b = { ...candidate({ score: 0.5 }), memory_id: 'mem_A' }
    assert.deepEqual(
      sortForInjection([a, b]).map((x) => x.memory_id),
      sortForInjection([b, a]).map((x) => x.memory_id),
    )
  })

  test('Infinity 分数不会让排序崩坏（用 > / < 比较而非相减）', () => {
    const items = [
      { ...candidate({ score: Number.POSITIVE_INFINITY }), memory_id: 'mem_A' },
      { ...candidate({ score: 1 }), memory_id: 'mem_B' },
    ]
    assert.deepEqual(
      sortForInjection(items).map((x) => x.memory_id),
      ['mem_A', 'mem_B'],
    )
  })
})

// ══════════════════════════════════════════════════════════════════
// 降级矩阵（设计 §9）
// ══════════════════════════════════════════════════════════════════

describe('planDegradation：DSH 上没有原地替换通道', () => {
  test('能替换的前端不降级', () => {
    for (const op of ['S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE']) {
      assert.equal(planDegradation(op, FULL_CAPACITY), undefined, `${op} should be possible with replaceInPlace`)
    }
  })

  test('DSH（replaceInPlace=false）请求替换 ⇒ 降级为追加，且理由说清是结构性的', () => {
    for (const op of ['S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE']) {
      const degradation = planDegradation(op, DSH_CAPACITY)
      assert.ok(degradation !== undefined, `${op} must degrade on DSH`)
      assert.equal(degradation.applied, 'TAIL_APPEND')
      assert.equal(degradation.missingChannel, 'replaceInPlace')
      assert.match(degradation.reason, /no in-place replacement channel/)
    }
  })

  test('TAIL_APPEND 在 DSH 上可行（有 runtimeContext）', () => {
    assert.equal(planDegradation('TAIL_APPEND', DSH_CAPACITY), undefined)
  })

  test('APPEND_SYSTEM 在 DSH 上可行（有 systemPromptSegment）', () => {
    assert.equal(planDegradation('APPEND_SYSTEM', DSH_CAPACITY), undefined)
  })

  test('RETROACTIVE_INSERT 在 DSH 上降级（不能改写历史）', () => {
    const degradation = planDegradation('RETROACTIVE_INSERT', DSH_CAPACITY)
    assert.equal(degradation?.missingChannel, 'historyRewrite')
  })

  test('没有任何上下文通道时 TAIL_APPEND 退到系统提示', () => {
    const noContext = { ...FULL_CAPACITY, runtimeContext: false, hookContext: false }
    const degradation = planDegradation('TAIL_APPEND', noContext)
    assert.equal(degradation?.applied, 'APPEND_SYSTEM')
  })

  test('未知算子报错而不是猜', () => {
    assert.throws(() => planDegradation('MAGIC_REPLACE', FULL_CAPACITY), /unknown injection operator/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 填段与预算
// ══════════════════════════════════════════════════════════════════

describe('fillSegment：按预算贪心填，超了就丢', () => {
  test('预算充足时全部放入', () => {
    const result = fillSegment({
      id: 'S1',
      owner: 'memory',
      stability: 'turn',
      items: [candidate({ body: 'a' }), { ...candidate({ body: 'b' }), memory_id: 'mem_02' }],
      budget: 100,
    })
    assert.equal(result.segment.items.length, 2)
    assert.equal(result.dropped, 0)
  })

  test('预算不足时丢弃溢出的项，已放入的不受影响', () => {
    const result = fillSegment({
      id: 'S1',
      owner: 'memory',
      stability: 'turn',
      items: [
        candidate({ body: '第一条比较长的记忆内容' }),
        { ...candidate({ body: '第二条也比较长的记忆内容' }), memory_id: 'mem_02' },
        { ...candidate({ body: '第三条也比较长的记忆内容' }), memory_id: 'mem_03' },
      ],
      budget: 20,
    })
    assert.ok(result.segment.items.length < 3)
    assert.ok(result.dropped > 0)
    assert.ok(result.segment.tokens <= 20, 'the segment must never exceed its budget')
  })

  test('段的 items 引用与内容同步（I7 的前提）', () => {
    const result = fillSegment({
      id: 'S0',
      owner: 'memory',
      stability: 'session',
      items: [candidate()],
      budget: 100,
    })
    assert.deepEqual(result.segment.items, [{ memory_id: 'mem_01', version: 1 }])
    assert.ok(result.segment.content.includes('构建用 pnpm'))
  })

  test('空集合产生空段（不是错误）', () => {
    const result = fillSegment({ id: 'S1', owner: 'memory', stability: 'turn', items: [], budget: 100 })
    assert.equal(result.segment.content, '')
    assert.deepEqual(result.segment.items, [])
    assert.equal(result.segment.tokens, 0)
  })
})

// ══════════════════════════════════════════════════════════════════
// 完整编译
// ══════════════════════════════════════════════════════════════════

describe('compileInjectionPlan：段顺序与稳定性', () => {
  test('段顺序恒为 P / S0 / S1 / SLOT', () => {
    const plan = compileInjectionPlan({
      candidates: [candidate()],
      budget: 500,
      capacity: DSH_CAPACITY,
    })
    assert.deepEqual(
      plan.segments.map((s) => s.id),
      [...SEGMENT_ORDER],
    )
  })

  test('P 段是常量，两次编译哈希相同（I4）', () => {
    const a = compileInjectionPlan({ candidates: [], budget: 500, capacity: DSH_CAPACITY })
    const b = compileInjectionPlan({ candidates: [candidate()], budget: 500, capacity: DSH_CAPACITY })
    const pa = a.segments.find((s) => s.id === 'P')
    const pb = b.segments.find((s) => s.id === 'P')
    assert.equal(pa?.hash, pb?.hash)
    assert.equal(pa?.content, DEFAULT_PREAMBLE)
  })

  test('同样的候选 ⇒ 同样的计划（可复跑）', () => {
    const input = { candidates: [candidate()], budget: 500, capacity: DSH_CAPACITY }
    const a = compileInjectionPlan(input)
    const b = compileInjectionPlan(input)
    assert.equal(a.text, b.text)
    assert.deepEqual(
      a.segments.map((s) => s.hash),
      b.segments.map((s) => s.hash),
    )
  })

  test('候选顺序不影响结果（内部先排序）', () => {
    const first = candidate({ score: 0.9 })
    const second = { ...candidate({ score: 0.1 }), memory_id: 'mem_02' }
    const a = compileInjectionPlan({ candidates: [first, second], budget: 500, capacity: DSH_CAPACITY })
    const b = compileInjectionPlan({ candidates: [second, first], budget: 500, capacity: DSH_CAPACITY })
    assert.equal(a.text, b.text)
  })

  test('pin 的候选进 S0，其余进 S1', () => {
    const plan = compileInjectionPlan({
      candidates: [candidate({ pin: true }), { ...candidate({ score: 0.2 }), memory_id: 'mem_02' }],
      budget: 500,
      capacity: DSH_CAPACITY,
    })
    const s0 = plan.segments.find((s) => s.id === 'S0')
    const s1 = plan.segments.find((s) => s.id === 'S1')
    assert.equal(s0?.items.length, 1)
    assert.equal(s1?.items.length, 1)
  })

  test('transient 候选进 SLOT', () => {
    const plan = compileInjectionPlan({
      candidates: [{ ...candidate(), transient: true }],
      budget: 500,
      capacity: DSH_CAPACITY,
    })
    assert.equal(plan.segments.find((s) => s.id === 'SLOT')?.items.length, 1)
  })

  test('计划总量不超预算', () => {
    const many = Array.from({ length: 50 }, (_, index) => ({
      ...candidate({ body: `第 ${index} 条比较长的记忆内容，用来撑爆预算` }),
      memory_id: `mem_${String(index).padStart(3, '0')}`,
    }))
    const plan = compileInjectionPlan({ candidates: many, budget: 200, capacity: DSH_CAPACITY })
    assert.ok(plan.tokens <= 200, `plan used ${plan.tokens} tokens, budget 200`)
  })

  test('空候选也产出合法的计划（P 段仍在）', () => {
    const plan = compileInjectionPlan({ candidates: [], budget: 500, capacity: DSH_CAPACITY })
    assert.equal(plan.text, DEFAULT_PREAMBLE)
    assert.ok(plan.tokens > 0)
    // 降级是**能力事实**，与有没有候选项无关：DSH 没有原地替换通道，
    // 所以即使这一轮没有任何记忆要注入，这条降级仍然要记（I6）。
    assert.ok(plan.degraded.every((d) => typeof d.reason === 'string' && d.reason.length > 0))
    assert.ok(plan.degraded.some((d) => d.missingChannel === 'replaceInPlace'))
  })

  test('完全能力的通道不产生任何降级', () => {
    const plan = compileInjectionPlan({ candidates: [candidate()], budget: 500, capacity: FULL_CAPACITY })
    assert.deepEqual(plan.degraded, [])
  })

  test('能力位缺 systemPromptSegment 时产生降级记录（I6 不留静默）', () => {
    const plan = compileInjectionPlan({
      candidates: [],
      budget: 500,
      capacity: { ...DSH_CAPACITY, systemPromptSegment: false },
    })
    assert.ok(plan.degraded.some((d) => d.missingChannel === 'systemPromptSegment'))
  })

  test('injection_id 可注入（审计需要确定性）', () => {
    const plan = compileInjectionPlan({
      candidates: [],
      budget: 500,
      capacity: DSH_CAPACITY,
      injectionId: 'inj_test_1',
    })
    assert.equal(plan.injection_id, 'inj_test_1')
  })
})

// ══════════════════════════════════════════════════════════════════
// diffPlans：没变就不提交
// ══════════════════════════════════════════════════════════════════

describe('diffPlans：哈希没变的段不该被重新提交', () => {
  const base = compileInjectionPlan({ candidates: [candidate()], budget: 500, capacity: DSH_CAPACITY })

  test('首次编译时所有非空段都算变化', () => {
    const diff = diffPlans(undefined, base)
    assert.ok(diff.changed.includes('P'))
    assert.ok(diff.changed.includes('S1'))
  })

  test('同一份计划再比一次，没有任何段变化', () => {
    const diff = diffPlans(base, base)
    assert.deepEqual(diff.changed, [])
    assert.equal(diff.driftTokens, 0)
  })

  test('只有内容变的段算变化', () => {
    const next = compileInjectionPlan({
      candidates: [candidate({ body: '构建改用 bun' })],
      budget: 500,
      capacity: DSH_CAPACITY,
    })
    const diff = diffPlans(base, next)
    assert.deepEqual(diff.changed, ['S1'], 'P 段与 S0 都不该变')
    assert.ok(diff.unchanged.includes('P'))
    assert.ok(diff.driftTokens > 0)
  })
})

// ══════════════════════════════════════════════════════════════════
// RRF 融合
// ══════════════════════════════════════════════════════════════════

describe('fuseRanks：不同通道的分数尺度不可比，但名次可比', () => {
  test('全通道第一 = 1', () => {
    // 默认假设 4 个通道（exact/fca/lexical/vector）都命中且都排第一。
    assert.equal(fuseRanks({ exact: 1, fca: 1, lexical: 1, vector: 1 }), 1)
  })

  test('单通道第一不是满分 —— 归一化用全局上界', () => {
    // 这是被修过的 bug：按"本次参与通道数"归一会让单通道命中得 1 分，
    // 于是"词面命中一次"与"四通道一致命中"打平，最强的信号被抹掉。
    assert.ok(fuseRanks({ lexical: 1 }) < 1, 'one channel must not score a perfect 1')
  })

  test('名次越靠后分数越低', () => {
    assert.ok(fuseRanks({ lexical: 1 }) > fuseRanks({ lexical: 5 }))
  })

  test('多通道命中优于单通道命中（同一名次）', () => {
    assert.ok(fuseRanks({ lexical: 3, fca: 3 }) > fuseRanks({ lexical: 3 }))
  })

  test('空 ranks 是 0', () => {
    assert.equal(fuseRanks({}), 0)
  })

  test('结果永远在 0..1（不会因异常名次溢出）', () => {
    assert.ok(fuseRanks({ a: -5, b: 0, c: 1e9 }) <= 1)
    assert.ok(fuseRanks({ a: -5 }) >= 0)
  })
})
