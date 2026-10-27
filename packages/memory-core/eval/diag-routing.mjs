// 诊断：向量路由到底匹配到了什么？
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
const { HashEmbedder } = await import(new URL('src/retrieve/vector.js', PKG).href)

const dir = mkdtempSync(join(tmpdir(), 'diag-'))
const s = new MemoryService({ home: dir })
s.open()
const ids = new Map()
for (const m of EVAL_MEMORIES) {
  const r = s.write({ body: m.body, kind: m.kind, facets: m.facets, scope: 'global', bypassGate: true }, { turn: 1 })
  ids.set(r.memory_id, m.id)
}

const engine = s.classifierEngine()
console.log('概念数:', engine.size(), '| 原子数:', engine.vocabulary().length)

const embedder = new HashEmbedder()
// 直接看某个查询与所有概念的余弦
for (const q of ['这个项目装依赖要用哪个包管理器？', '测试挂了先做什么', '为什么上下文会越来越多']) {
  console.log('')
  console.log('查询:', q)
  const docs = [...engine.concepts.values()].map((c) => ({
    memory_id: c.id,
    text: c.intent.map((a) => { const i = a.indexOf(':'); return i > 0 ? `${a.slice(i + 1)} ${a.slice(0, i)}` : a }).join(' '),
    intent: c.intent,
  }))
  const ranked = embedder.rank(q, docs)
  console.log('  向量 rank 结果数:', ranked.length, '（死区 0.25）')
  for (const r of ranked.slice(0, 5)) {
    const doc = docs.find((d) => d.memory_id === r.memory_id)
    console.log(`    cosine=${r.cosine.toFixed(3)} intent=${JSON.stringify(doc?.intent)} text="${doc?.text}"`)
  }
  // 词表路由看到什么
  const word = engine.matchText(q)
  console.log('  词表路由命中:', word.length, '个概念')
}

s.close()
rmSync(dir, { recursive: true, force: true })
