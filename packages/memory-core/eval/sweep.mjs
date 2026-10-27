#!/usr/bin/env node
/**
 * 权重扫描 —— 用真实语料找 `CHANNEL_WEIGHTS` 与 `RRF_K` 的合适取值。
 *
 * ## 为什么需要这个脚本
 *
 * 24 题上每题值 4.2 个百分点，凭直觉调权重非常容易"调出一个好数字、
 * 却不知道它是不是噪声"。所以：**穷举一小片参数空间，把整张表打出来**，
 * 再挑一个在邻域内也稳定的点。
 *
 * 判据用 top1 为主、MRR 为副：两者同时好的点才可信（只看 top1 容易过拟合）。
 *
 * 用法：
 *   node eval/sweep.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EVAL_MEMORIES, EVAL_QUERIES } from './corpus.js'
import { evaluate } from './run.js'
import { MemoryService } from '../src/service.js'

const dir = mkdtempSync(join(tmpdir(), 'mc-sweep-'))
const service = new MemoryService({ home: dir })
service.open()

try {
  /** @type {Map<string, string>} */
  const idMap = new Map()
  for (const memory of EVAL_MEMORIES) {
    const result = service.write(
      { body: memory.body, kind: /** @type {any} */ (memory.kind), facets: memory.facets, scope: 'global', bypassGate: true },
      { turn: 1 },
    )
    if (result.memory_id !== undefined) idMap.set(result.memory_id, memory.id)
  }

  /** @type {(query: string) => string[]} */
  const search = (query) => {
    const result = service.recall({ query, k: 24 })
    return result.candidates.map((candidate) => idMap.get(candidate.memory_id) ?? candidate.memory_id)
  }

  // 让 service 能接受外部权重：直接改模块常量不可行（Object.freeze），
  // 所以这里通过环境变量让 service 读取覆盖值。
  const rows = []
  for (const lexicalWeight of [0.7, 0.85, 1.0]) {
    for (const fcaWeight of [0.3, 0.45, 0.6, 0.8, 1.0]) {
      for (const k of [5, 10, 20]) {
        process.env.MC_WEIGHT_LEXICAL = String(lexicalWeight)
        process.env.MC_WEIGHT_FCA = String(fcaWeight)
        process.env.MC_RRF_K = String(k)
        // 每次重建 service 让新权重生效。
        service.classifier = undefined
        const result = evaluate(search)
        rows.push({
          lexical: lexicalWeight,
          fca: fcaWeight,
          k,
          top1: result.top1 / EVAL_QUERIES.length,
          mrr: result.mrr,
        })
      }
    }
  }

  rows.sort((a, b) => b.top1 - a.top1 || b.mrr - a.mrr)
  console.log('lexical  fca    k    top1     MRR')
  for (const row of rows.slice(0, 15)) {
    console.log(
      `${row.lexical.toFixed(2)}     ${row.fca.toFixed(2)}   ${String(row.k).padEnd(4)} ${(row.top1 * 100).toFixed(1)}%   ${row.mrr.toFixed(3)}`,
    )
  }
} finally {
  service.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}
