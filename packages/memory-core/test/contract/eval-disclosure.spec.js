/**
 * 评测报告必须自带口径声明（U-P2-07）。
 *
 * ## 为什么这条要测
 *
 * `formatReport` 打出的 top1 / MRR 是最容易被引用、也最容易被误读的数字。
 * 有人会把它贴进 README、贴进 issue、拿去和别的记忆系统比 ——
 * 而那些比较**没有意义**：题集不同、语料不同、判据不同。
 *
 * 所以口径必须**长在读数旁边**，而不是藏在文档里等人去查。
 * 这条测试钉住的是"它不会被静默删除"：删掉任何一条口径，测试就红。
 *
 * 这也是一条"元测试"：它不改任何行为，只是保证**诚实说明还在**。
 *
 * @module test/contract/eval-disclosure.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { EVAL_MEMORIES, EVAL_QUERIES } from '../../eval/corpus.js'
import { formatReport } from '../../eval/run.js'

/** 造一份最小可用的评测结果（形状与 `evaluate()` 的返回一致）。 */
function fakeResult() {
  /** @type {any[]} */
  const perQuery = EVAL_QUERIES.map((query, index) => ({
    q: query.q,
    expect: query.expect,
    scenario: query.scenario,
    distance: query.distance,
    hit: index === 0,
    position: index === 0 ? 1 : 2,
  }))
  const total = EVAL_QUERIES.length
  return {
    pipeline: {
      top1: 1,
      mrr: 1,
      noise: 1,
      per_query: perQuery,
    },
    baseline: {
      top1: 0,
      mrr: 0.5,
      noise: 2,
      per_query: perQuery,
    },
    total,
  }
}

describe('formatReport：口径必须长在读数旁边', () => {
  test('打出"口径"小节', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /口径（读这个数之前先看这一段）/)
  })

  test('声明样本量极小', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /极小/)
    // 单题值必须真的算出来，不能是写死的字符串。
    assert.match(report, new RegExp(`${(100 / EVAL_QUERIES.length).toFixed(1)}%`))
  })

  test('声明语料不是公开基准', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /不是公开基准/)
    assert.match(report, /recall-zh-24/)
  })

  test('声明分词口径', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /2-gram/)
    assert.match(report, /不是分词质量/)
  })

  test('声明结果确定性（所以没有置信区间）', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /完全确定/)
    assert.match(report, /置信区间/)
  })

  test('声明与别的系统不可比', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /不可比/)
  })

  test('声明结论边界：能答"变好还是变坏"，不能答"有多好"', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /不能回答/)
  })

  test('**明确说这不是排行榜**', () => {
    const report = formatReport(fakeResult())
    assert.match(report, /这不是排行榜/)
    assert.match(report, /回归/)
  })

  test('口径在读数**之后**（先看数再看边界，符合阅读顺序）', () => {
    const report = formatReport(fakeResult())
    const top1At = report.indexOf('top1')
    const disclosureAt = report.indexOf('口径（读这个数之前先看这一段）')
    assert.ok(top1At >= 0 && disclosureAt >= 0)
    assert.ok(disclosureAt > top1At, 'the caveat must follow the numbers, not precede them')
  })

  test('样本量与语料里的实际条数一致（不是写死的）', () => {
    const report = formatReport(fakeResult())
    assert.ok(
      report.includes(`${EVAL_QUERIES.length} 道题`),
      'the sample size must be derived from the corpus, not hard-coded',
    )
    assert.ok(report.includes(`${EVAL_MEMORIES.length} 条记忆`))
  })
})
