#!/usr/bin/env node
/**
 * 召回评测入口 —— 跑 `recall-zh-24-v0`，打印对照报告。
 *
 * 用法：
 *   node eval/cli.mjs              # 用临时目录跑完整通道
 *   node eval/cli.mjs --json       # 只输出 JSON（给 CI 或对比脚本用）
 *
 * **退出码**：top1 >= 75% 时 0，否则 1。这样它能直接当 P1 的验收门。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CORPUS_VERSION, EVAL_MEMORIES, EVAL_QUERIES } from './corpus.js'
import { evaluate, formatReport, gramBaseline, groupBy } from './run.js'
import { MemoryService } from '../src/service.js'

/** P1 的验收门槛。 */
const TARGET_TOP1 = 0.75

const jsonOnly = process.argv.includes('--json')

const dir = mkdtempSync(join(tmpdir(), 'mc-eval-'))
const service = new MemoryService({ home: dir })
service.open()

try {
  // ── 灌语料 ──
  //
  // 用 bypassGate：这些是评测语料，不该被写入闸门筛选
  // （否则"好的"这类内容会被丢掉，评测就测不到检索本身）。
  /** @type {Map<string, string>} 语料 id → memory_id */
  const idMap = new Map()
  for (const memory of EVAL_MEMORIES) {
    const result = service.write(
      {
        body: memory.body,
        kind: /** @type {any} */ (memory.kind),
        facets: memory.facets,
        scope: 'global',
        bypassGate: true,
      },
      { turn: 1 },
    )
    if (result.memory_id === undefined) throw new Error(`corpus memory ${memory.id} was not accepted`)
    idMap.set(memory.id, result.memory_id)
  }

  // ── 新通道：跑 service.recall，把 memory_id 映射回语料 id ──
  const pipelineSearch = (query) => {
    const result = service.recall({ query, k: 24 })
    const reverse = new Map([...idMap.entries()].map(([corpusId, memoryId]) => [memoryId, corpusId]))
    return result.candidates.map((candidate) => reverse.get(candidate.memory_id) ?? candidate.memory_id)
  }

  // ── 基线：同一套 bigram 词元 + 纯词频重叠 ──
  const baselineSearch = gramBaseline(EVAL_MEMORIES)

  const pipeline = evaluate(pipelineSearch)
  const baseline = evaluate(baselineSearch)

  if (jsonOnly) {
    console.log(
      JSON.stringify(
        {
          corpus: CORPUS_VERSION,
          total: EVAL_QUERIES.length,
          pipeline: {
            top1_rate: pipeline.top1 / EVAL_QUERIES.length,
            mrr: pipeline.mrr,
            noise: pipeline.noise,
            by_scenario: groupBy(pipeline.per_query, 'scenario'),
            by_distance: groupBy(pipeline.per_query, 'distance'),
            misses: pipeline.per_query.filter((row) => row.hit !== true),
          },
          baseline: {
            top1_rate: baseline.top1 / EVAL_QUERIES.length,
            mrr: baseline.mrr,
            noise: baseline.noise,
          },
          target_top1: TARGET_TOP1,
          pass: pipeline.top1 / EVAL_QUERIES.length >= TARGET_TOP1,
        },
        null,
        2,
      ),
    )
  } else {
    console.log(formatReport({ pipeline, baseline }))
  }

  const rate = pipeline.top1 / EVAL_QUERIES.length
  if (!jsonOnly) {
    console.log('')
    console.log(`验收线 ${(TARGET_TOP1 * 100).toFixed(0)}%：${rate >= TARGET_TOP1 ? 'PASS' : 'FAIL'}`)
  }
  process.exit(rate >= TARGET_TOP1 ? 0 : 1)
} finally {
  service.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 句柄释放偶发延迟。
  }
}
