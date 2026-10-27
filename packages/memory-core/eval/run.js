/**
 * 召回评测 —— 跑 `recall-zh-24-v0`，输出可对照的读数。
 *
 * ## 判分标准
 *
 * 只有一条：**目标记忆是否排第 1**（top1）。
 *
 * 为什么不看 MRR / top5 当主判据：那会让"排第 3"也算部分成功，掩盖了
 * "记忆系统没帮上忙"的实际情况——模型拿到 5 条候选时，排第 3 的那条基本
 * 不会被用上。top1 是最诚实的判据。
 *
 * ## 同时跑 2-gram 基线
 *
 * 基线的意义：如果新通道只比"最笨的 bigram + TF"高几个百分点，
 * 那在 24 题上**不构成显著**（每题 4.2 个百分点），必须诚实说出来。
 *
 * ## 输出
 *
 * 分三组统计：场景（context/decision/preference/fact）、
 * 词面距离（exact/mixed/paraphrase）、以及总体。
 *
 * @module eval/run
 */

import { EVAL_MEMORIES, EVAL_QUERIES, CORPUS_VERSION } from './corpus.js'
import { tokenize } from '../src/index/sqlite.js'

/**
 * 跑一次检索，返回排好序的记忆 id。
 *
 * @param {(query: string) => string[]} search 检索函数。
 * @returns {{ top1: number, mrr: number, noise: number, per_query: Record<string, unknown>[] }}
 */
export function evaluate(search) {
  let top1 = 0
  let reciprocal = 0
  let returned = 0
  /** @type {Record<string, unknown>[]} */
  const perQuery = []

  for (const query of EVAL_QUERIES) {
    const ranked = search(query.q)
    returned += ranked.length
    const position = ranked.indexOf(query.expect)
    const hit = position === 0
    if (hit) top1 += 1
    if (position >= 0) reciprocal += 1 / (position + 1)
    perQuery.push({
      q: query.q,
      expect: query.expect,
      scenario: query.scenario,
      distance: query.distance,
      position: position < 0 ? null : position + 1,
      hit,
      returned: ranked.length,
      ranked: ranked.slice(0, 3),
    })
  }

  return {
    top1,
    mrr: reciprocal / EVAL_QUERIES.length,
    noise: returned / EVAL_QUERIES.length,
    per_query: perQuery,
  }
}

/**
 * 2-gram 基线 —— 用同一套 bigram 分词 + 纯词频重叠打分。
 *
 * 刻意**不用** BM25、不用 IDF、不用 RRF：它代表"不用任何检索工程、
 * 只数词面重叠"的下限。
 *
 * @param {readonly { id: string, body: string }[]} memories
 * @returns {(query: string) => string[]}
 */
export function gramBaseline(memories) {
  // 预算每条记忆的词元集合。
  const index = memories.map((memory) => ({
    id: memory.id,
    tokens: new Set(tokenize(memory.body)),
  }))

  return (query) => {
    const queryTokens = new Set(tokenize(query))
    if (queryTokens.size === 0) return []
    return index
      .map((entry) => {
        let overlap = 0
        for (const token of queryTokens) {
          if (entry.tokens.has(token)) overlap += 1
        }
        return { id: entry.id, score: overlap / queryTokens.size }
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : a.id < b.id ? -1 : 1))
      .map((entry) => entry.id)
  }
}

/**
 * 按某个维度分组统计命中率。
 *
 * @param {Record<string, unknown>[]} perQuery
 * @param {string} field
 * @returns {Record<string, { top1: number, total: number, rate: number }>}
 */
export function groupBy(perQuery, field) {
  /** @type {Record<string, { top1: number, total: number, rate: number }>} */
  const groups = {}
  for (const row of perQuery) {
    const key = String(row[field])
    const group = groups[key] ?? { top1: 0, total: 0, rate: 0 }
    group.total += 1
    if (row.hit === true) group.top1 += 1
    groups[key] = group
  }
  for (const group of Object.values(groups)) {
    group.rate = group.total === 0 ? 0 : group.top1 / group.total
  }
  return groups
}

/**
 * 把读数格式化成可读报告。
 *
 * @param {object} result
 * @param {ReturnType<typeof evaluate>} result.pipeline 新通道读数。
 * @param {ReturnType<typeof evaluate>} result.baseline 2-gram 基线读数。
 * @returns {string}
 */
export function formatReport(result) {
  const total = EVAL_QUERIES.length
  const lines = []

  lines.push(`题集 ${CORPUS_VERSION}：${EVAL_MEMORIES.length} 条记忆 / ${total} 道题`)
  lines.push('')
  lines.push('总体：')
  lines.push(`  top1        新通道 ${pct(result.pipeline.top1 / total)}  |  2-gram 基线 ${pct(result.baseline.top1 / total)}`)
  lines.push(`  MRR         新通道 ${result.pipeline.mrr.toFixed(3)}  |  基线 ${result.baseline.mrr.toFixed(3)}`)
  lines.push(`  平均返回条数 ${result.pipeline.noise.toFixed(2)}  |  基线 ${result.baseline.noise.toFixed(2)}`)
  lines.push('')

  const scenarioGroups = groupBy(result.pipeline.per_query, 'scenario')
  lines.push('按场景（新通道 top1）：')
  for (const [name, group] of Object.entries(scenarioGroups).sort()) {
    lines.push(`  ${name.padEnd(12)} ${group.top1}/${group.total}  ${pct(group.rate)}`)
  }
  lines.push('')

  const distanceGroups = groupBy(result.pipeline.per_query, 'distance')
  lines.push('按词面距离（新通道 top1）：')
  for (const name of ['exact', 'mixed', 'paraphrase']) {
    const group = distanceGroups[name]
    if (group === undefined) continue
    lines.push(`  ${name.padEnd(12)} ${group.top1}/${group.total}  ${pct(group.rate)}`)
  }
  lines.push('')

  const misses = result.pipeline.per_query.filter((row) => row.hit !== true)
  if (misses.length > 0) {
    lines.push(`未命中 ${misses.length} 题：`)
    for (const row of misses) {
      lines.push(`  [${row.distance}] ${row.q}`)
      lines.push(`      期望 ${row.expect}，实际 ${row.position === null ? '返回空' : `排第 ${row.position}`}`)
    }
    lines.push('')
  }

  const delta = (result.pipeline.top1 - result.baseline.top1) / total
  lines.push(`相对 2-gram 基线：${delta >= 0 ? '+' : ''}${pct(delta)}`)
  if (Math.abs(delta) < 0.125) {
    lines.push('  注意：24 题上每题值 4.2 个百分点，这个差距不构成显著差异。')
  }

  return lines.join('\n')
}

/**
 * 百分比格式化。
 * @param {number} value
 * @returns {string}
 */
function pct(value) {
  return `${(value * 100).toFixed(1)}%`
}
