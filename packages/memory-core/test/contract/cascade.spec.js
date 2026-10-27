/**
 * 级联注入测试 —— 查询 → 记忆 → 片段 → LLM。
 *
 * 重点钉住：
 * 1. 第 ①② 段是本地免费的（不花模型调用）；
 * 2. 第 ③ 段模型不可用时**按本地顺序注入，不丢信息**；
 * 3. 模型说"一个都不需要"时尊重它，但不能和"解析失败"混为一谈；
 * 4. 片段去重（多条记忆指向同一段只注入一次）。
 *
 * @module test/contract/cascade.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import {
  MAX_PASSAGES,
  buildPassagePrompt,
  collectPassages,
  parsePassageSelection,
  selectPassages,
} from '../../src/inject/passages.js'
import { createAnchor } from '../../src/docs/anchor.js'

// ══════════════════════════════════════════════════════════════════
// 第 ② 段：映射与去重
// ══════════════════════════════════════════════════════════════════

describe('collectPassages：映射到片段并去重', () => {
  /** 造一个 resolve 桩：按 memory_id 返回预设来源。 */
  function resolver(map) {
    return (memoryId) => map[memoryId]
  }

  test('多条记忆指向同一片段只保留一次', () => {
    const shared = {
      state: 'exact',
      doc_id: 'doc_a',
      title: '构建约定',
      passage: { path: ['包管理'], text: '构建用 pnpm。' },
    }
    const passages = collectPassages({
      hits: [
        { memory_id: 'm1', rank: 1 },
        { memory_id: 'm2', rank: 2 },
      ],
      resolve: resolver({ m1: shared, m2: shared }),
    })
    assert.equal(passages.length, 1)
    assert.deepEqual(passages[0].memory_ids.sort(), ['m1', 'm2'])
  })

  test('按最好名次排序', () => {
    const passages = collectPassages({
      hits: [
        { memory_id: 'm1', rank: 5 },
        { memory_id: 'm2', rank: 1 },
      ],
      resolve: resolver({
        m1: { state: 'exact', doc_id: 'd', title: 'A', passage: { path: [], text: '甲' } },
        m2: { state: 'exact', doc_id: 'd', title: 'B', passage: { path: [], text: '乙' } },
      }),
    })
    assert.equal(passages[0].text, '乙', 'the best-ranked memory must come first')
  })

  test('没有文档来源的记忆被忽略', () => {
    const passages = collectPassages({
      hits: [{ memory_id: 'm1', rank: 1 }],
      resolve: resolver({ m1: undefined }),
    })
    assert.deepEqual(passages, [])
  })

  test('有文档但没有片段的来源被忽略（不注入整份文档）', () => {
    const passages = collectPassages({
      hits: [{ memory_id: 'm1', rank: 1 }],
      resolve: resolver({ m1: { state: 'exact', doc_id: 'd', title: 'A' } }),
    })
    assert.deepEqual(passages, [])
  })

  test('多条记忆对同一片段的状态取最严格的', () => {
    const passages = collectPassages({
      hits: [
        { memory_id: 'm1', rank: 1 },
        { memory_id: 'm2', rank: 2 },
      ],
      resolve: resolver({
        m1: { state: 'exact', doc_id: 'd', title: 'A', passage: { path: [], text: '同一段' } },
        m2: { state: 'superseded', doc_id: 'd', title: 'A', passage: { path: [], text: '同一段' } },
      }),
    })
    assert.equal(passages.length, 1)
    assert.equal(passages[0].state, 'superseded', 'if any memory says superseded, treat it as superseded')
  })
})

// ══════════════════════════════════════════════════════════════════
// 第 ③ 段：提示词与解析
// ══════════════════════════════════════════════════════════════════

describe('buildPassagePrompt', () => {
  const prompt = buildPassagePrompt({
    query: '构建用哪个包管理器',
    context: ['上一轮：讨论了测试框架'],
    passages: [
      { doc_id: 'd1', title: '构建约定', path: ['包管理'], text: '构建用 pnpm。', state: 'exact' },
      { doc_id: 'd2', title: '构建约定', path: ['测试'], text: '测试用 vitest。', state: 'superseded' },
    ],
    budgetTokens: 300,
  })

  test('含查询与上下文', () => {
    assert.ok(prompt.includes('构建用哪个包管理器'))
    assert.ok(prompt.includes('上一轮：讨论了测试框架'))
  })

  test('含候选片段与序号', () => {
    assert.ok(prompt.includes('### 1.'))
    assert.ok(prompt.includes('### 2.'))
  })

  test('标出非 exact 的状态', () => {
    assert.ok(prompt.includes('[superseded]'))
  })

  test('含预算说明', () => {
    assert.ok(prompt.includes('300'))
  })

  test('规定单行 JSON 数组输出', () => {
    assert.match(prompt, /一行 JSON 数组/)
  })
})

describe('parsePassageSelection：严格校验', () => {
  test('正常解析并转 0 基', () => {
    assert.deepEqual(parsePassageSelection('[3, 1, 7]', 10), [2, 0, 6])
  })

  test('保持模型给的顺序', () => {
    assert.deepEqual(parsePassageSelection('[2, 1]', 5), [1, 0])
  })

  test('去重', () => {
    assert.deepEqual(parsePassageSelection('[1, 1, 2]', 5), [0, 1])
  })

  test('越界下标被丢弃', () => {
    assert.deepEqual(parsePassageSelection('[1, 99, 0, -1]', 3), [0])
  })

  test('空数组返回空', () => {
    assert.deepEqual(parsePassageSelection('[]', 5), [])
  })

  test('包了 markdown 围栏也能解析', () => {
    assert.deepEqual(parsePassageSelection('```json\n[1]\n```', 3), [0])
  })

  test('非 JSON 返回空', () => {
    assert.deepEqual(parsePassageSelection('我觉得第三个不错', 5), [])
  })

  test('字符串数字也能接受', () => {
    assert.deepEqual(parsePassageSelection('["1", "2"]', 5), [0, 1])
  })
})

// ══════════════════════════════════════════════════════════════════
// selectPassages：失败行为
// ══════════════════════════════════════════════════════════════════

describe('selectPassages：失败时保留本地顺序，不丢信息', () => {
  const sample = [
    { doc_id: 'd1', title: 'A', path: [], text: '构建用 pnpm。', state: 'exact' },
    { doc_id: 'd2', title: 'B', path: [], text: '测试用 vitest。', state: 'exact' },
  ]

  test('没有候选时不调用模型', async () => {
    let called = false
    const result = await selectPassages({
      query: 'x',
      passages: [],
      complete: async () => {
        called = true
        return '[1]'
      },
    })
    assert.equal(called, false)
    assert.deepEqual(result.passages, [])
  })

  test('只有一个候选时不调用模型', async () => {
    let called = false
    const result = await selectPassages({
      query: 'x',
      passages: [sample[0]],
      complete: async () => {
        called = true
        return '[1]'
      },
    })
    assert.equal(called, false, 'a single candidate does not justify a model call')
    assert.equal(result.passages.length, 1)
  })

  test('模型报错时按本地顺序注入', async () => {
    const result = await selectPassages({
      query: 'x',
      passages: sample,
      complete: async () => {
        throw new Error('timeout')
      },
    })
    assert.equal(result.passages.length, 2, 'a model failure must not drop content')
    assert.match(String(result.degraded), /passage-select-failed/)
  })

  test('模型输出不可解析时按本地顺序注入', async () => {
    const result = await selectPassages({ query: 'x', passages: sample, complete: async () => '随便说点什么' })
    assert.equal(result.passages.length, 2)
    assert.match(String(result.degraded), /passage-select-invalid/)
  })

  test('模型明确给出空数组 → 尊重它，且不记降级', async () => {
    const result = await selectPassages({ query: 'x', passages: sample, complete: async () => '[]' })
    assert.deepEqual(result.passages, [])
    assert.equal(result.selected, true)
    assert.equal(result.degraded, undefined, 'saying "none needed" is a decision, not a degradation')
  })

  test('模型挑选后按模型的顺序返回', async () => {
    const result = await selectPassages({ query: 'x', passages: sample, complete: async () => '[2, 1]' })
    assert.equal(result.passages[0].doc_id, 'd2')
    assert.equal(result.selected, true)
  })

  test('片段数不超过上限', async () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      doc_id: `d${index}`,
      title: 'T',
      path: [],
      text: `片段 ${index}`,
      state: 'exact',
    }))
    const result = await selectPassages({ query: 'x', passages: many, maxPassages: 3 })
    assert.ok(result.passages.length <= 3)
    assert.ok(MAX_PASSAGES >= 3)
  })
})

// ══════════════════════════════════════════════════════════════════
// 端到端：service.compileCascade
// ══════════════════════════════════════════════════════════════════

describe('compileCascade：完整三段管线', () => {
  /** @type {string} */
  let home
  /** @type {MemoryService} */
  let service
  /** @type {string} */
  let docId

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mc-cascade-'))
    service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    service.open()

    const doc = service.createDoc({
      title: '构建约定',
      body: '## 包管理\n\n构建一律使用 pnpm 而不是 npm。\n\n## 产物目录\n\n构建产物输出到 dist 目录，不提交到仓库。',
    })
    docId = doc.doc_id

    // 两条记忆分别指向不同的段落。
    service.write(
      {
        body: '包管理：pnpm',
        kind: 'fact',
        facets: ['domain:build', 'tool:pnpm'],
        scope: 'global',
        source_doc: docId,
        source_anchor: createAnchor({ doc: docId, path: ['包管理'], text: '构建一律使用 pnpm 而不是 npm。' }),
        bypassGate: true,
      },
      { turn: 1 },
    )
    service.write(
      {
        body: '产物输出到 dist',
        kind: 'fact',
        facets: ['domain:build'],
        scope: 'global',
        source_doc: docId,
        source_anchor: createAnchor({ doc: docId, path: ['产物目录'], text: '构建产物输出到 dist 目录，不提交到仓库。' }),
        bypassGate: true,
      },
      { turn: 2 },
    )
  })

  afterEach(() => {
    service.close()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  test('没有模型时仍给出片段（本地两段就够）', async () => {
    const result = await service.compileCascade({ query: '构建用哪个包管理器' })
    assert.ok(result.passages.length > 0, 'the local stages must work without a model')
    assert.equal(result.selected, false)
    assert.ok(result.passages.some((passage) => passage.text.includes('pnpm')))
  })

  test('模型参与时按模型的选择返回', async () => {
    const result = await service.compileCascade({
      query: '构建用哪个包管理器',
      complete: async () => '[1]',
    })
    assert.equal(result.selected, true)
    assert.equal(result.passages.length, 1)
  })

  test('报告检索通道与降级', async () => {
    const result = await service.compileCascade({ query: '构建用哪个包管理器' })
    assert.ok(Array.isArray(result.channels))
    assert.ok(Array.isArray(result.degradations))
  })

  test('没有文档来源的记忆不会产生片段（不报错）', async () => {
    service.write({ body: '用户偏好简洁回答不要客套', kind: 'preference', scope: 'global', bypassGate: true }, { turn: 3 })
    const result = await service.compileCascade({ query: '用户偏好简洁回答不要客套' })
    // 至少不抛错，且片段只来自有来源的那些。
    assert.ok(Array.isArray(result.passages))
    assert.ok(result.passages.every((passage) => passage.doc_id === docId))
  })

  test('查不到任何记忆时返回空片段而不是报错', async () => {
    const result = await service.compileCascade({ query: '完全无关的词汇组合甲乙丙' })
    assert.deepEqual(result.passages, [])
    assert.equal(result.selected, false)
  })

  test('预算约束片段总量', async () => {
    const result = await service.compileCascade({ query: '构建', budgetTokens: 20 })
    let total = 0
    for (const passage of result.passages) total += passage.text.length
    assert.ok(total <= 200, 'a tight budget must not be exceeded')
  })
})
