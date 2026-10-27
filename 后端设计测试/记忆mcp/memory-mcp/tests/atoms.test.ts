import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { atomsMentionedIn, isSubset, isStrictSubset, namespaceOf, normalizeFacets, valueOf } from '../src/classification/atoms.ts'

const limits = loadConfig({ env: {} }).facets

test('atom parsing rejects malformed inputs with E_FACET', () => {
  assert.throws(() => normalizeFacets(['missing-separator'], limits), /invalid facet atom/)
  assert.throws(() => normalizeFacets([':value'], limits), /invalid facet atom/)
  assert.throws(() => normalizeFacets(['domain:'], limits), /invalid facet atom/)
  assert.throws(() => normalizeFacets(['9domain:value'], limits), /invalid facet namespace/)
  assert.throws(() => normalizeFacets(['domain:has space!'], limits), /invalid facet value/)
  assert.throws(() => normalizeFacets([`domain:${'x'.repeat(40)}`], limits), /too long/)
})

test('atoms are lowercased, deduplicated and sorted', () => {
  assert.deepEqual(normalizeFacets([' Task:Debug ', 'domain:k8s', 'task:debug', 'TASK:DEBUG'], limits), ['domain:k8s', 'task:debug'])
  assert.equal(namespaceOf('domain:k8s'), 'domain')
  assert.equal(valueOf('domain:k8s'), 'k8s')
})

test('subset helpers compare sorted attribute sets', () => {
  assert.equal(isSubset(['a'], ['a', 'b']), true)
  assert.equal(isSubset(['a', 'b'], ['a']), false)
  assert.equal(isStrictSubset(['a'], ['a']), false)
  assert.equal(isStrictSubset(['a'], ['a', 'b']), true)
  assert.equal(isSubset([], ['a']), true)
})

test('query routing matches whole tokens, not substrings', () => {
  const vocabulary = ['domain:k8s', 'artifact:pod', 'symptom:crashloop', 'task:debug']
  assert.deepEqual(atomsMentionedIn('排查 k8s pod 崩溃', vocabulary), ['artifact:pod', 'domain:k8s'])
  assert.deepEqual(atomsMentionedIn('k8sx is not k8s', vocabulary), ['domain:k8s'])
  assert.deepEqual(atomsMentionedIn('nothing relevant', vocabulary), [])
  assert.deepEqual(atomsMentionedIn('domain:k8s', vocabulary), ['domain:k8s'], 'full atom form also matches')
})

test('provisional namespaces are accepted but reported', () => {
  const atoms = normalizeFacets(['weirdns:thing'], limits)
  assert.deepEqual(atoms, ['weirdns:thing'])
})
