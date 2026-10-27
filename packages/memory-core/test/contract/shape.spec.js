/**
 * 内容形态档测试 —— 两层五个标签。
 *
 * 重点钉住：
 * 1. 长度档按 **token** 而不是字符（否则中文被系统性判长）；
 * 2. 结构档只看**行首结构**（叙述里的标点不算格式化）；
 * 3. 两层正交，长度档**不**参与 FCA。
 *
 * @module test/contract/shape.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  LENGTH_BOUNDS,
  LENGTH_TIERS,
  STRUCTURE_TIERS,
  classifyShape,
  lengthTierOf,
  structureTierOf,
  suggestedBudget,
  validateShape,
} from '../../src/shape/classify.js'

// ══════════════════════════════════════════════════════════════════
// 长度档
// ══════════════════════════════════════════════════════════════════

describe('lengthTierOf：按 token 分档，中文不吃亏', () => {
  test('一句话是 short', () => {
    assert.equal(lengthTierOf('构建一律使用 pnpm'), 'short')
  })

  test('几段话是 medium', () => {
    const body = '构建流程有三步。'.repeat(10)
    assert.equal(lengthTierOf(body), 'medium')
  })

  test('长文本是 long', () => {
    const body = '这是一段很长的配置说明。'.repeat(60)
    assert.equal(lengthTierOf(body), 'long')
  })

  test('中文与英文按 token 比较，不按字符', () => {
    // 同样"信息量"下，中文字符数约为英文的 1/3.5，但 token 数接近。
    // 若按字符分档，中文会被系统性判长——这里验证它按 token 走。
    const chinese = '构建'.repeat(20) // 40 个字符
    const english = 'build '.repeat(20) // 120 个字符
    // 40 个汉字 ≈ 40 token；120 字符英文 ≈ 30 token。两者都应是 short。
    assert.equal(lengthTierOf(chinese), 'short')
    assert.equal(lengthTierOf(english), 'short')
  })

  test('空正文是 short（边界，不抛错）', () => {
    assert.equal(lengthTierOf(''), 'short')
  })

  test('档位边界是闭区间', () => {
    // shortMax 边界处仍是 short（≤ 而不是 <）。
    const exact = '字'.repeat(LENGTH_BOUNDS.shortMax)
    assert.equal(lengthTierOf(exact), 'short')
    const over = '字'.repeat(LENGTH_BOUNDS.shortMax + 1)
    assert.equal(lengthTierOf(over), 'medium')
  })
})

// ══════════════════════════════════════════════════════════════════
// 结构档
// ══════════════════════════════════════════════════════════════════

describe('structureTierOf：只看行首结构', () => {
  test('自然语言段落是 unformatted', () => {
    assert.equal(structureTierOf('构建一律使用 pnpm，因为它能避免依赖提升问题。'), 'unformatted')
  })

  test('两条以上列表项是 formatted', () => {
    assert.equal(structureTierOf('- 用 pnpm\n- 不要用 npm'), 'formatted')
    assert.equal(structureTierOf('1. 先装依赖\n2. 再跑测试'), 'formatted')
  })

  test('单条列表项不算 formatted（可能只是一句陈述）', () => {
    assert.equal(structureTierOf('- 构建用 pnpm'), 'unformatted')
  })

  test('围栏代码块是 formatted（即使只有一行）', () => {
    assert.equal(structureTierOf('```bash\npnpm install\n```'), 'formatted')
  })

  test('两条以上键值行是 formatted', () => {
    assert.equal(structureTierOf('tier: fts\ntimeoutMs: 3000'), 'formatted')
  })

  test('单条键值行不算（避免把叙述里的冒号误判）', () => {
    assert.equal(structureTierOf('注意：构建要用 pnpm'), 'unformatted')
  })

  test('表格是 formatted', () => {
    assert.equal(structureTierOf('| a | b |\n| - | - |\n| 1 | 2 |'), 'formatted')
  })

  test('叙述里出现"第一，第二"不算格式化', () => {
    assert.equal(structureTierOf('他说第一要快，第二要稳，第三要省。'), 'unformatted')
  })

  test('空正文是 unformatted', () => {
    assert.equal(structureTierOf(''), 'unformatted')
    assert.equal(structureTierOf('   \n  '), 'unformatted')
  })
})

// ══════════════════════════════════════════════════════════════════
// 组合
// ══════════════════════════════════════════════════════════════════

describe('classifyShape：两层正交', () => {
  test('短且结构化', () => {
    const shape = classifyShape('- 用 pnpm\n- 不写 npm')
    assert.equal(shape.length, 'short')
    assert.equal(shape.structure, 'formatted')
  })

  test('长且非结构化', () => {
    const shape = classifyShape('这是一段叙述。'.repeat(80))
    assert.equal(shape.length, 'long')
    assert.equal(shape.structure, 'unformatted')
  })

  test('报告 token 数', () => {
    assert.ok(classifyShape('构建用 pnpm').tokens > 0)
  })

  test('两层组合共 6 种可能（3 × 2）', () => {
    assert.equal(LENGTH_TIERS.length * STRUCTURE_TIERS.length, 6)
  })
})

describe('validateShape：模型输出要过这一关', () => {
  test('合法档位通过', () => {
    assert.deepEqual(validateShape({ length: 'short', structure: 'formatted' }), [])
  })

  test('非法长度档被拒', () => {
    const issues = validateShape({ length: 'huge', structure: 'formatted' })
    assert.ok(issues.some((issue) => issue.includes('length')))
  })

  test('非法结构档被拒', () => {
    const issues = validateShape({ length: 'short', structure: 'pretty' })
    assert.ok(issues.some((issue) => issue.includes('structure')))
  })

  test('非对象被拒', () => {
    assert.deepEqual(validateShape(null), ['shape must be an object'])
  })
})

describe('suggestedBudget：按实际大小分配注入预算', () => {
  test('短条目预算小', () => {
    assert.ok(suggestedBudget('short') < suggestedBudget('medium'))
  })

  test('长条目预算大但有上限', () => {
    assert.ok(suggestedBudget('long') > suggestedBudget('medium'))
    // 长文本也不能吃掉整段配额。
    assert.ok(suggestedBudget('long') <= 512)
  })

  test('未知档位回落到长文本预算（保守）', () => {
    assert.equal(suggestedBudget('unknown'), suggestedBudget('long'))
  })
})

// ══════════════════════════════════════════════════════════════════
// 与注入编译器的配合：长文本不再吃掉整段配额
// ══════════════════════════════════════════════════════════════════

describe('注入预算：长条目不挤掉短条目', () => {
  test('截短保留开头，并加省略号', async () => {
    const { truncateForBudget } = await import('../../src/inject/compiler.js')
    const line = '这是一段很长的配置说明。'.repeat(50)
    const shortened = truncateForBudget(line, 40)
    assert.ok(shortened.length < line.length)
    assert.ok(shortened.startsWith('这是一段很长的配置说明'), 'the head must survive')
    assert.ok(shortened.endsWith('…'), 'truncation must be visible')
  })

  test('在预算之内时不截断', async () => {
    const { truncateForBudget } = await import('../../src/inject/compiler.js')
    const line = '构建用 pnpm'
    assert.equal(truncateForBudget(line, 100), line)
  })

  test('截断后的 token 数不超过预算', async () => {
    const { truncateForBudget, estimateTokens } = await import('../../src/inject/compiler.js')
    const line = '长文本内容。'.repeat(200)
    for (const budget of [20, 50, 120]) {
      const shortened = truncateForBudget(line, budget)
      assert.ok(
        estimateTokens(shortened) <= budget,
        `truncated to ${estimateTokens(shortened)} tokens but the budget was ${budget}`,
      )
    }
  })

  test('fillSegment 按 cap 截短长条目而不是整条丢弃', async () => {
    const { fillSegment } = await import('../../src/inject/compiler.js')
    const longBody = '构建配置的关键约定。'.repeat(80)
    const result = fillSegment({
      id: 'S1',
      owner: 'memory',
      stability: 'stable',
      budget: 200,
      items: [
        {
          memory_id: 'mem_long',
          candidate: { version: 1, body: longBody, kind: 'fact', length_tier: 'long' },
          cap: 40,
        },
      ],
    })
    // 长条目被截短后仍然**进入**了段：首几行往往最有用。
    assert.equal(result.segment.items.length, 1, 'a long item must still be injected (truncated)')
    assert.deepEqual(result.truncated, ['mem_long'])
    assert.ok(result.segment.tokens <= 200)
  })

  test('短条目能进，长条目被截短后也能进（关键：短的不被挤掉）', async () => {
    const { fillSegment } = await import('../../src/inject/compiler.js')
    const longBody = '一段很长的配置说明。'.repeat(100)
    const result = fillSegment({
      id: 'S1',
      owner: 'memory',
      stability: 'stable',
      budget: 260,
      items: [
        {
          memory_id: 'mem_long',
          candidate: { version: 1, body: longBody, kind: 'fact', length_tier: 'long' },
          cap: 512,
        },
        {
          memory_id: 'mem_short',
          candidate: { version: 1, body: '构建用 pnpm', kind: 'fact', length_tier: 'short' },
          cap: 96,
        },
      ],
    })
    const ids = result.segment.items.map((item) => item.memory_id)
    assert.ok(ids.includes('mem_short'), 'the short, precise item must not be crowded out by the long one')
    assert.ok(result.segment.tokens <= 260)
  })
})
