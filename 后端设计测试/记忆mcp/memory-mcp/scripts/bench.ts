/**
 * Performance sanity check for the classification and index layers.
 *
 * Git is deliberately excluded: spawning `git` dominates write latency and is
 * measured separately by the service tests. This script answers "does the
 * classifier/search stay fast at thousands of memories?".
 *
 *   node scripts/bench.ts [count]
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/core/config.ts'
import { identifierTokens } from '../src/core/text.ts'
import { ClassificationEngine } from '../src/classification/engine.ts'
import { createEmbedder } from '../src/store/embeddings.ts'
import { SqliteIndex, type MemoryRow } from '../src/store/sqlite-index.ts'
import { searchMemories } from '../src/retrieval/search.ts'

const count = Number.parseInt(process.argv[2] ?? '3000', 10)
const config = loadConfig({ env: {} })
const atoms = Array.from({ length: 240 }, (_, index) => `domain:atom${index}`)

function pick(): string[] {
  const size = 3 + Math.floor(Math.random() * 3)
  const chosen = new Set<string>()
  while (chosen.size < size) chosen.add(atoms[Math.floor(Math.random() * atoms.length)])
  return [...chosen].sort()
}

const observations = Array.from({ length: count }, (_, index) => ({ memory_id: `mem_${index}`, facets: pick() }))

const buildStart = performance.now()
const engine = ClassificationEngine.build(observations)
const buildMs = performance.now() - buildStart

const insertStart = performance.now()
for (let index = 0; index < 100; index += 1) engine.insert(`extra_${index}`, pick())
const insertMs = (performance.now() - insertStart) / 100

const matchStart = performance.now()
let matched = 0
for (let index = 0; index < 200; index += 1) matched += engine.matchText(`atom${index % 240} debug`).length
const matchMs = (performance.now() - matchStart) / 200

const extentStart = performance.now()
const someConcepts = engine.toDoc().concepts.slice(0, 200)
for (const concept of someConcepts) engine.extent(concept.id)
const extentMs = (performance.now() - extentStart) / Math.max(1, someConcepts.length)

const dir = mkdtempSync(join(tmpdir(), 'memory-bench-'))
const index = new SqliteIndex(join(dir, 'index.sqlite'))
index.open()
const embedder = createEmbedder(config.embedding)
const vector = await embedder.embed('atom1 debug')
const indexStart = performance.now()
for (let position = 0; position < count; position += 1) {
  const observation = observations[position]
  const row: MemoryRow = {
    memory_id: observation.memory_id,
    version: 1,
    content_hash: `sha256:${position}`,
    concept_id: engine.conceptOf(observation.memory_id)?.id ?? null,
    facets: JSON.stringify(observation.facets),
    file_path: `concepts/x/${position}.md`,
    tags: '[]',
    updated_at: new Date(2026, 0, 1, 0, 0, position % 60).toISOString(),
    pin: 0,
    sensitive: 0,
    title: `memory ${position} atom${position % 240}`,
    forgotten: 0,
  }
  index.upsertLatest(row)
  index.insertVersion(row, row.updated_at, null)
  index.replaceSearchRows(row.memory_id, 1, `memory ${position} atom${position % 240} debug crashloop`, identifierTokens('atom debug crashloop'), row.content_hash)
  index.setAtoms(row.memory_id, observation.facets)
  index.upsertVector(row.memory_id, 1, vector, config.embedding.model)
}
const indexMs = performance.now() - indexStart

const searchStart = performance.now()
for (let indexRun = 0; indexRun < 20; indexRun += 1) {
  await searchMemories({ config, index, engine, embedder }, { query: 'atom12 debug', k: 10 })
}
const searchMs = (performance.now() - searchStart) / 20

const rebuildStart = performance.now()
const engineRebuilt = ClassificationEngine.build(engine.observations())
const rebuildMs = performance.now() - rebuildStart

index.close()
rmSync(dir, { recursive: true, force: true })

console.log(
  JSON.stringify(
    {
      memories: count,
      concepts: engine.stats().concepts,
      atoms: engine.stats().atoms,
      build_ms: Math.round(buildMs),
      insert_ms_avg: Number(insertMs.toFixed(2)),
      match_ms_avg: Number(matchMs.toFixed(2)),
      extent_ms_avg: Number(extentMs.toFixed(3)),
      index_insert_ms_avg: Number((indexMs / count).toFixed(2)),
      search_ms_avg: Number(searchMs.toFixed(2)),
      rebuild_ms: Math.round(rebuildMs),
      rebuild_concepts: engineRebuilt.stats().concepts,
      matched_avg: matched / 200,
    },
    null,
    2,
  ),
)
