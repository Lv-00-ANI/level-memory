import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { atomsMentionedIn, normalizeFacets } from '../src/classification/atoms.ts'
import { FormalContext, type Observation } from '../src/classification/context.ts'
import { ClassificationEngine } from '../src/classification/engine.ts'

const config = loadConfig({ env: {} })

const OBS: Observation[] = [
  { memory_id: 'm1', facets: ['domain:k8s', 'task:debug', 'artifact:pod', 'symptom:crashloop'] },
  { memory_id: 'm2', facets: ['domain:k8s', 'task:design', 'artifact:service'] },
  { memory_id: 'm3', facets: ['domain:ci', 'task:debug', 'artifact:pipeline'] },
  { memory_id: 'm4', facets: ['task:debug'] },
]

test('facets: normalize, sort, dedupe and reject junk', () => {
  const atoms = normalizeFacets([' Task:Debug ', 'domain:k8s', 'task:debug'], config.facets)
  assert.deepEqual(atoms, ['domain:k8s', 'task:debug'])
  assert.deepEqual(normalizeFacets(['Domain:K8S'], config.facets), ['domain:k8s'])
  assert.throws(() => normalizeFacets(['kubectl logs pod'], config.facets), /invalid facet atom/)
  assert.throws(() => normalizeFacets(['domain:ok!'], config.facets), /invalid facet value/)
  assert.throws(() => normalizeFacets(Array.from({ length: 9 }, (_, i) => `domain:d${i}`), config.facets), /too many facets/)
})

test('closure is idempotent and respects the Galois connection', () => {
  const ctx = new FormalContext(OBS)
  const allAtoms = ctx.atoms()
  const subsets = [allAtoms, allAtoms.slice(0, 2), ['task:debug'], ['domain:k8s', 'task:debug'], []]
  for (const subset of subsets) {
    const closed = ctx.closure(subset)
    if (closed === null) continue
    assert.deepEqual(ctx.closure(closed), closed, 'closure must be idempotent')
  }
  // B ⊆ intent(X) ⟺ X ⊆ extent(B)
  const objects = [['m1'], ['m1', 'm3'], ['m1', 'm2', 'm3', 'm4']]
  for (const subset of subsets) {
    for (const x of objects) {
      const intent = ctx.intent(x)
      const extent = ctx.extent(subset)
      const left = subset.every((atom) => intent.includes(atom))
      const right = x.every((id) => extent.includes(id))
      assert.equal(left, right, `Galois mismatch for ${subset.join(',')} / ${x.join(',')}`)
    }
  }
})

test('a memory with attributes becomes the concept of its closed intent', () => {
  const engine = ClassificationEngine.build(OBS)
  const m1 = engine.conceptOf('m1')
  assert.ok(m1)
  assert.deepEqual(m1.intent, ['artifact:pod', 'domain:k8s', 'symptom:crashloop', 'task:debug'])
  assert.deepEqual(engine.extent(m1.id), ['m1'])

  const m4 = engine.conceptOf('m4')
  assert.ok(m4)
  assert.deepEqual(m4.intent, ['task:debug'])
  assert.deepEqual(engine.extent(m4.id).sort(), ['m1', 'm3', 'm4'])
})

test('the concept lattice keeps the cover relation (multi-parent ready)', () => {
  const engine = ClassificationEngine.build(OBS)
  const debug = engine.conceptOf('m4')!
  const m1 = engine.conceptOf('m1')!
  const m3 = engine.conceptOf('m3')!
  assert.deepEqual(engine.parents(m1.id).map((c) => c.id), [debug.id])
  assert.deepEqual(engine.parents(m3.id).map((c) => c.id), [debug.id])
  assert.deepEqual(engine.children(debug.id).map((c) => c.id).sort(), [m1.id, m3.id].sort())
  assert.equal(engine.parents(debug.id).length, 0)
})

test('insertion order does not change the lattice (concepts and edges)', () => {
  const forward = ClassificationEngine.build(OBS)
  const backward = ClassificationEngine.build([...OBS].reverse())
  const normalize = (doc: ReturnType<ClassificationEngine['toDoc']>) => ({
    concepts: doc.concepts.map((concept) => ({ id: concept.id, intent: concept.intent })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: doc.edges.map((edge) => `${edge.parent}>${edge.child}`).sort(),
  })
  assert.deepEqual(normalize(forward.toDoc()), normalize(backward.toDoc()))
})

test('incremental insert equals batch build', () => {
  const incremental = ClassificationEngine.empty()
  for (const observation of OBS) incremental.insert(observation.memory_id, observation.facets, new Date(0).toISOString())
  const batch = ClassificationEngine.build(OBS, new Date(0).toISOString())
  const normalize = (doc: ReturnType<ClassificationEngine['toDoc']>) => ({
    concepts: doc.concepts.map((concept) => ({ id: concept.id, intent: concept.intent })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: doc.edges.map((edge) => `${edge.parent}>${edge.child}`).sort(),
  })
  assert.deepEqual(normalize(incremental.toDoc()), normalize(batch.toDoc()))
})

test('suspending an observation prunes concepts that lose their support', () => {
  const engine = ClassificationEngine.build(OBS)
  const m2 = engine.conceptOf('m2')!
  const removed = engine.remove('m2')
  assert.ok(removed.includes(m2.id))
  assert.equal(engine.concept(m2.id), null)
  assert.equal(engine.conceptOf('m1')?.id !== undefined, true)
})

test('no support means no concept (A8)', () => {
  const ctx = new FormalContext(OBS)
  assert.equal(ctx.closure(['artifact:does-not-exist']), null)
  const engine = ClassificationEngine.empty()
  assert.equal(engine.insert('m9', []), null)
  assert.equal(engine.conceptOf('m9'), null)
})

test('labels are names, not identity; duplicate labels are rejected', () => {
  const engine = ClassificationEngine.build(OBS)
  const debug = engine.conceptOf('m4')!
  const m1 = engine.conceptOf('m1')!
  engine.setLabel(debug.id, 'debugging')
  assert.equal(engine.findByLabel('debugging')?.id, debug.id)
  assert.throws(() => engine.setLabel(m1.id, 'debugging'), /already names concept/)
})

test('vocabulary and query routing', () => {
  const engine = ClassificationEngine.build(OBS)
  const vocabulary = engine.vocabulary()
  assert.ok(vocabulary.some((entry) => entry.atom === 'domain:k8s' && entry.count === 2))
  const matchedAtoms = atomsMentionedIn('排查 k8s pod CrashLoopBackOff', vocabulary.map((entry) => entry.atom))
  assert.deepEqual(matchedAtoms, ['artifact:pod', 'domain:k8s'])
  const matches = engine.matchText('k8s pod')
  assert.ok(matches.length > 0)
  assert.ok(matches[0].hits.length >= 1)
})

test('restore from a persisted document keeps ids stable', () => {
  const engine = ClassificationEngine.build(OBS)
  const doc = engine.toDoc()
  const restored = ClassificationEngine.restore(OBS, doc)
  assert.equal(restored.conceptOf('m1')?.id, engine.conceptOf('m1')?.id)
  assert.equal(restored.stats().concepts, engine.stats().concepts)
})
