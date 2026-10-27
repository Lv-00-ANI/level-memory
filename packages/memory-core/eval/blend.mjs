// 方案 A 评测：对比「仅词表路由」与「词表 + 向量路由」。
//
// 目的：用读数决定向量辅助 FCA 到底有没有用，而不是凭直觉。
//
// 模块路径从 `import.meta.url` 推导（本文件在 `<pkg>/eval/` 下）。
// 早先硬编码了开发机的绝对路径，换机器就 `ERR_MODULE_NOT_FOUND`。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 包根：本文件在 `eval/`，`..` 即包根。 */
const PKG = new URL('..', import.meta.url)

const { MemoryService } = await import(new URL('src/service.js', PKG).href)
const { EVAL_MEMORIES, EVAL_QUERIES } = await import(new URL('eval/corpus.js', PKG).href)

/**
 * 跑一种配置。
 * @param {object} options
 * @param {'lexical-only' | 'blended'} options.routing
 * @param {number} [options.floor] 概念路由死区
 */
async function run({ routing, floor }) {
  const dir = mkdtempSync(join(tmpdir(), 'mix-'))
  const s = new MemoryService({ home: dir })
  if (floor !== undefined) s.conceptRouterFloor = floor
  s.open()
  const ids = new Map()
  for (const m of EVAL_MEMORIES) {
    const r = s.write({ body: m.body, kind: m.kind, facets: m.facets, scope: 'global', bypassGate: true }, { turn: 1 })
    ids.set(r.memory_id, m.id)
  }

  let hit = 0
  let fcaUsed = 0
  const misses = []
  for (const q of EVAL_QUERIES) {
    const r = s.recall({ query: q.q, k: 24, conceptRouting: routing })
    const ranked = r.candidates.map((c) => ids.get(c.memory_id))
    if (ranked[0] === q.expect) hit += 1
    else misses.push(`${q.q} → 期望 ${q.expect}，实得 ${ranked[0] ?? '(空)'}`)
    if (r.channels.includes('fca')) fcaUsed += 1
  }
  s.close()
  rmSync(dir, { recursive: true, force: true })
  return { hit, fcaUsed, misses }
}

const only = await run({ routing: 'lexical-only' })
console.log(`仅词表路由      : top1 ${only.hit}/24 (${((only.hit / 24) * 100).toFixed(1)}%)  fca 启用于 ${only.fcaUsed} 题`)

for (const floor of [0.4, 0.45, 0.5, 0.55, 0.6]) {
  const blended = await run({ routing: 'blended', floor })
  console.log(`词表+向量 (${floor}) : top1 ${blended.hit}/24 (${((blended.hit / 24) * 100).toFixed(1)}%)  fca 启用于 ${blended.fcaUsed} 题`)
}
