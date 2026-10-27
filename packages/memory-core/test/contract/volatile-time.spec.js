/**
 * I4b：段文本里不得出现连续变化的时间量。
 *
 * ## 背景：铁律二原来不够精确
 *
 * 原文是「渲染里**禁止**出现时钟、轮次、随机数」。方向对，判据不够用——
 * 它把下面两类混为一谈：
 *
 * | 形态 | 例子 | 每轮是否变 |
 * |---|---|---|
 * | **连续变化** | `elapsed: 1847ms`、`2026-10-27T23:31:07` | 每轮都变 |
 * | **离散档位** | `改动：刚刚 / 几分钟前 / 今天` | 极少变 |
 *
 * 离散档位落在有限集合里，大多数轮次字节不变，是**可以接受**的；
 * 连续的毫秒/秒级时间戳则每轮必变，等于每轮都在制造漂移。
 *
 * 所以判据修正为：**禁止连续变化的时间量；要表达时间就离散化成有限档位，
 * 并在代码里注明为什么这点信息值得那点漂移。**
 *
 * ## 这条测试的边界（必须说清）
 *
 * 它检查的是**我们生成的脚手架**，不是记忆正文。正文里出现日期是内容：
 * 它变不变取决于那条记忆是否被改写，不是渲染的错。把正文也扫进来会让
 * 规则变成"记忆里不许写日期"，那是荒谬的。
 *
 * @module test/contract/volatile-time.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { VOLATILE_TIME_PATTERNS, checkNoVolatileTime } from '../../src/contract/invariant.js'
import { compileInjectionPlan, renderCandidateLine } from '../../src/inject/compiler.js'

describe('checkNoVolatileTime：抓得到该抓的', () => {
  const VOLATILE = [
    '耗时 1847ms 完成检索',
    '更新于 2026-10-27T23:31:07+08:00',
    '时间戳 1761576667000',
    '3 分钟前改过',
    '5 hours ago',
    '当前时间 23:31',
    '当前时间 23:31:07',
    '第 5 轮注入',
    'turn 12 injected',
    '延迟 1.5s',
  ]

  for (const sample of VOLATILE) {
    test(`抓住：${sample}`, () => {
      const result = checkNoVolatileTime(sample)
      assert.equal(result.ok, false, `should flag volatile time: ${sample}`)
      assert.ok(result.violations.length > 0)
      assert.equal(result.check, 'I4b')
    })
  }
})

describe('checkNoVolatileTime：不误伤', () => {
  const STABLE = [
    '构建一律使用 pnpm',
    '记忆 3 条',
    '版本 1.2.3',
    'IP 192.168.1.100:8080',
    '日期 2026-10-27（只要日期不要时刻，一天内不变）',
    '比例 3:1',
    '端口 8080',
    '路径 /usr/local/lib',
    '耗时以档位表示：快 / 中 / 慢',
  ]

  for (const sample of STABLE) {
    test(`不抓：${sample}`, () => {
      const result = checkNoVolatileTime(sample)
      assert.deepEqual(result.violations, [], `should not flag: ${sample}`)
      assert.equal(result.ok, true)
    })
  }

  test('纯日期（无时刻）是允许的档位', () => {
    // 刻意说明：日期是"天"级档位，一天之内不变。要精确到分钟才致命。
    assert.equal(checkNoVolatileTime('2026-10-27').ok, true)
  })
})

describe('规则表本身', () => {
  test('每条规则都有 label 与 pattern', () => {
    for (const rule of VOLATILE_TIME_PATTERNS) {
      assert.equal(typeof rule.label, 'string')
      assert.ok(rule.pattern.length > 0)
      // 每条都必须能编译。
      assert.doesNotThrow(() => new RegExp(rule.pattern, 'gu'))
    }
  })

  test('覆盖六类：iso / epoch / elapsed / relative / clock / turn', () => {
    const labels = VOLATILE_TIME_PATTERNS.map((rule) => rule.label).sort()
    assert.deepEqual(labels, ['clock', 'elapsed', 'epoch-ms', 'iso-datetime', 'relative', 'turn-number'])
  })
})

describe('实际渲染的脚手架必须过 I4b', () => {
  /**
   * 造一个最小候选。
   *
   * @param {string} id
   * @param {string} body
   * @returns {any}
   */
  function candidate(id, body) {
    // `compileInjectionPlan` 要的是 `{ candidate, memory_id }` 的包装形态。
    return {
      memory_id: `mem_${id}`,
      candidate: {
        id,
        memory_id: `mem_${id}`,
        version: 1,
        kind: 'fact',
        body,
        facets: [],
        value: 0.9,
        tokens: 10,
        score: 0.9,
        recency: 1,
        sourcePriority: 'a',
      },
    }
  }

  test('renderCandidateLine 的输出不含易变时间', () => {
    // renderCandidateLine 直接吃扁平候选（`{ kind, body }`），不吃包装形态。
    const line = renderCandidateLine({ kind: 'fact', body: '构建一律使用 pnpm' })
    const result = checkNoVolatileTime(line)
    assert.deepEqual(result.violations, [], `rendered line: ${line}`)
  })

  test('空计划的段文本不含易变时间（这是"空槽渲染空串"的旁边一条）', () => {
    const plan = compileInjectionPlan({
      candidates: [],
      budget: 2048,
      capacity: { systemPromptSegment: true, runtimeContext: true },
      injectionId: 'inj_test',
    })
    // 段文本在 plan.segments 里；把它们的 text 拼起来检查。
    const rendered = JSON.stringify(plan.segments ?? plan)
    const result = checkNoVolatileTime(rendered)
    assert.deepEqual(result.violations, [], 'plumbing must not carry a clock')
  })

  test('有候选时的段文本不含易变时间', () => {
    const plan = compileInjectionPlan({
      candidates: [
        candidate('a', '构建一律使用 pnpm'),
        candidate('b', '不要用 npm 装依赖'),
        candidate('c', '中文检索用 2-gram'),
      ],
      budget: 2048,
      capacity: { systemPromptSegment: true, runtimeContext: true },
      injectionId: 'inj_test',
    })
    const rendered = JSON.stringify(plan.segments ?? plan)
    const result = checkNoVolatileTime(rendered)
    assert.deepEqual(
      result.violations,
      [],
      `segment plumbing must be byte-stable; found: ${JSON.stringify(result.violations)}`,
    )
  })
})
