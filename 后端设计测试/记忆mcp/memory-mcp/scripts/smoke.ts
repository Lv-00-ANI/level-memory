/**
 * Manual end-to-end smoke: writes memories, searches, compiles an injection and
 * suspends a memory. Run with `node scripts/smoke.ts` and inspect the JSON.
 * Not part of the test suite (tests/ covers the same paths with assertions).
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from '../src/core/config.ts'
import { MemoryService } from '../src/service.ts'

const home = join(process.cwd(), '.tmp-smoke')
rmSync(home, { recursive: true, force: true })
const config = loadConfig({ home, env: { MEMORY_HOME: home } })
const service = await MemoryService.open(config)

const m1 = await service.write({
  content: '# Pod CrashLoopBackOff 排查\n先看 kubectl logs --previous，再看 describe 与 probe 配置。',
  facets: ['domain:k8s', 'task:debug', 'artifact:pod', 'symptom:crashloop'],
  label: 'k8s-pod-crashloop',
})
const m2 = await service.write({
  content: '# Service Mesh 选型\n对比 istio 与 linkerd 的运维成本。',
  facets: ['domain:k8s', 'task:design', 'artifact:service'],
})
const m3 = await service.write({ content: '随手记：周五前整理桌面。' })

console.log('write', m1, m2, m3)

const search = await service.search({ query: 'k8s pod crashloop' })
console.log(
  'search',
  search.candidates.map((candidate) => ({ id: candidate.memory_id, score: candidate.score, channels: candidate.channels })),
  { classified: search.classified, concepts: search.concept_ids },
)

const context = await service.context({ budget: 400 })
console.log('context', { text: context.plan.text, tokens: context.plan.tokens, degraded: context.plan.degraded.length })

console.log('lattice', JSON.stringify(service.lattice(), null, 2))
console.log('stats', JSON.stringify(service.stats(), null, 2))

const suspended = await service.gaze({ memory_id: m1.memory_id, gaze: 'none' })
console.log('suspend', suspended, 'read', service.read(m1.memory_id).entry.frontmatter.gaze)
console.log('stats-after', JSON.stringify(service.stats().concepts))

service.close()
