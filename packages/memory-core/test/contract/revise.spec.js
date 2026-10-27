/**
 * LLM 写入修正测试 —— 重点钉住"模型不能决定写不写"这条底线。
 *
 * 这是本项目最容易被"效率优化"侵蚀的一处：一旦让模型参与
 * "这条要不要记"，行为就随模型变化，写入闸门不再是底线。
 *
 * @module test/contract/revise.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_REVISE_TIMEOUT_MS,
  buildRevisePrompt,
  parseReviseResult,
  reviseForWrite,
  shapeFields,
} from '../../src/shape/revise.js'
import { classifyShape } from '../../src/shape/classify.js'

/** 造一个返回固定文本的模型。 */
function fakeModel(text) {
  return async () => text
}

/** 造一个合法的模型输出。 */
function modelOutput(overrides = {}) {
  return JSON.stringify({
    body: '构建一律使用 pnpm',
    length: 'short',
    structure: 'unformatted',
    facets: ['domain:build', 'tool:pnpm'],
    ...overrides,
  })
}

// ══════════════════════════════════════════════════════════════════
// 提示词
// ══════════════════════════════════════════════════════════════════

describe('buildRevisePrompt：任务边界要写清楚', () => {
  const prompt = buildRevisePrompt({
    body: '构建用 pnpm',
    kind: 'fact',
    facets: ['domain:build'],
    shape: { length: 'short', structure: 'unformatted', tokens: 8 },
  })

  test('明确说明"不决定是否入库"', () => {
    assert.match(prompt, /不是决定是否入库/)
  })

  test('包含当前内容与初判档位', () => {
    assert.ok(prompt.includes('构建用 pnpm'))
    assert.ok(prompt.includes('length=short'))
  })

  test('规定单行 JSON 输出', () => {
    assert.match(prompt, /只输出\*\*一行 JSON\*\*/)
  })

  test('要求不带密钥', () => {
    assert.match(prompt, /密钥|令牌|密码/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 解析
// ══════════════════════════════════════════════════════════════════

describe('parseReviseResult：对模型输出容错但不容忍', () => {
  test('标准输出能解析', () => {
    const parsed = parseReviseResult(modelOutput())
    assert.equal(parsed.body, '构建一律使用 pnpm')
    assert.equal(parsed.length, 'short')
    assert.deepEqual(parsed.facets, ['domain:build', 'tool:pnpm'])
  })

  test('包了 markdown 代码块也能解析', () => {
    const parsed = parseReviseResult('```json\n' + modelOutput() + '\n```')
    assert.equal(parsed.body, '构建一律使用 pnpm')
  })

  test('前后有解释文字时截取 JSON', () => {
    const parsed = parseReviseResult(`好的，结果如下：\n${modelOutput()}\n希望有帮助。`)
    assert.equal(parsed.length, 'short')
  })

  test('空响应报错', () => {
    assert.throws(() => parseReviseResult(''), /empty response/)
  })

  test('没有 JSON 报错', () => {
    assert.throws(() => parseReviseResult('我觉得这条记忆还不错'), /no JSON object/)
  })

  test('空正文报错', () => {
    assert.throws(() => parseReviseResult(modelOutput({ body: '   ' })), /body is empty/)
  })

  test('非法档位报错', () => {
    assert.throws(() => parseReviseResult(modelOutput({ length: 'huge' })), /invalid shape/)
  })

  test('facets 里的非字符串被过滤', () => {
    const parsed = parseReviseResult(modelOutput({ facets: ['domain:build', 123, '', null] }))
    assert.deepEqual(parsed.facets, ['domain:build'])
  })
})

// ══════════════════════════════════════════════════════════════════
// 修正流程
// ══════════════════════════════════════════════════════════════════

describe('reviseForWrite：没有模型时的正常路径', () => {
  test('未提供 complete 时返回确定性初判，且不是降级', async () => {
    const result = await reviseForWrite({ body: '构建用 pnpm', kind: 'fact', facets: [] })
    assert.equal(result.revised, false)
    assert.equal(result.body, '构建用 pnpm')
    assert.equal(result.degraded, undefined, 'not having a model is not a degradation')
    assert.deepEqual(result.shape, classifyShape('构建用 pnpm'))
  })
})

describe('reviseForWrite：模型参与表达，不参与是否入库', () => {
  test('正常修正：正文被替换，档位被复核', async () => {
    const result = await reviseForWrite({
      body: '呃，我想说的是，我们的构建其实就是用 pnpm 的，就不要用 npm 了吧，嗯。',
      kind: 'preference',
      facets: [],
      complete: fakeModel(modelOutput()),
    })
    assert.equal(result.revised, true)
    assert.equal(result.body, '构建一律使用 pnpm')
    assert.equal(result.shape.length, 'short')
  })

  test('facets 取并集，原有标注不丢', async () => {
    const result = await reviseForWrite({
      body: '构建用 pnpm',
      kind: 'fact',
      facets: ['layer:build'],
      complete: fakeModel(modelOutput()),
    })
    assert.deepEqual(result.facets, ['domain:build', 'layer:build', 'tool:pnpm'])
  })

  test('**模型不能拒写**：它只返回一个正文，写入照常', async () => {
    // 模型没有任何字段可以表达"不要写这条"。
    const result = await reviseForWrite({
      body: '一条平淡但合法的记忆内容',
      kind: 'fact',
      facets: [],
      complete: fakeModel(modelOutput({ body: '一条平淡但合法的记忆内容' })),
    })
    assert.equal(result.revised, true)
    assert.ok(result.body.length > 0)
  })
})

describe('reviseForWrite：失败时保留原文，绝不拒写', () => {
  test('模型报错 → 保留原文 + 降级', async () => {
    const result = await reviseForWrite({
      body: '构建用 pnpm',
      kind: 'fact',
      facets: [],
      complete: async () => {
        throw new Error('model timeout')
      },
    })
    assert.equal(result.revised, false)
    assert.equal(result.body, '构建用 pnpm')
    assert.match(String(result.degraded), /revise-failed/)
  })

  test('模型输出不合法 → 保留原文 + 降级', async () => {
    const result = await reviseForWrite({
      body: '构建用 pnpm',
      kind: 'fact',
      facets: [],
      complete: fakeModel('我不想干这个'),
    })
    assert.equal(result.revised, false)
    assert.match(String(result.degraded), /revise-invalid/)
  })

  test('模型"扩写"了正文 → 保留原文 + 降级', async () => {
    const original = '构建用 pnpm'
    const result = await reviseForWrite({
      body: original,
      kind: 'fact',
      facets: [],
      complete: fakeModel(modelOutput({ body: original + '。'.repeat(200) })),
    })
    assert.equal(result.revised, false)
    assert.equal(result.body, original)
    assert.match(String(result.degraded), /revise-expanded/)
  })

  test('模型把凭据带回来 → 保留原文 + 降级', async () => {
    const result = await reviseForWrite({
      body: '部署时使用环境变量里的令牌',
      kind: 'fact',
      facets: [],
      complete: fakeModel(modelOutput({ body: '部署用 sk-abcdefghijklmnopqrstuvwxyz123456' })),
    })
    assert.equal(result.revised, false)
    assert.match(String(result.degraded), /revise-returned-credential/)
  })
})

describe('reviseForWrite：凭据不送模型', () => {
  test('纯凭据正文直接返回初判，模型不被调用', async () => {
    let called = false
    const result = await reviseForWrite({
      body: 'sk-abcdefghijklmnopqrstuvwxyz123456',
      kind: 'fact',
      facets: [],
      complete: async () => {
        called = true
        return modelOutput()
      },
    })
    assert.equal(called, false, 'a bare credential must never be sent to the model')
    assert.equal(result.revised, false)
  })
})

describe('修订预算与字段', () => {
  test('默认超时是 8 秒（避免一轮写入卡太久）', () => {
    assert.equal(DEFAULT_REVISE_TIMEOUT_MS, 8000)
  })

  test('shapeFields 产出可直接进索引的字段', () => {
    const fields = shapeFields({ length: 'medium', structure: 'formatted', tokens: 128 })
    assert.deepEqual(fields, { length_tier: 'medium', structure_tier: 'formatted', body_tokens: 128 })
  })
})
