import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  contentHashOf,
  normalizeStringArray,
  parseDocument,
  serializeDocument,
} from '../src/core/frontmatter.ts'

test('parses scalars, quoted strings, booleans and inline arrays', () => {
  const text = [
    '---',
    'memory_id: mem_1',
    'version: 2',
    'facets: [domain:k8s, task:debug]',
    "label: 'has space'",
    'gaze: up',
    'pin: true',
    'note: "quoted value"',
    '---',
    'body line',
  ].join('\n')
  const parsed = parseDocument(text)
  assert.equal(parsed.data.memory_id, 'mem_1')
  assert.equal(parsed.data.version, 2)
  assert.deepEqual(parsed.data.facets, ['domain:k8s', 'task:debug'])
  assert.equal(parsed.data.label, 'has space')
  assert.equal(parsed.data.gaze, 'up')
  assert.equal(parsed.data.pin, true)
  assert.equal(parsed.data.note, 'quoted value')
  assert.equal(parsed.body, 'body line')
})

test('rejects malformed frontmatter instead of guessing', () => {
  assert.throws(() => parseDocument('no frontmatter'), /must start with '---'/)
  assert.throws(() => parseDocument('---\na: 1\n'), /not closed/)
  assert.throws(() => parseDocument('---\na:\n  b: 1\n---\n'), /nested frontmatter/)
  assert.throws(() => parseDocument('---\na: |\n---\n'), /block scalars/)
  assert.throws(() => parseDocument("---\na: 'unterminated\n---\n"), /unterminated/)
  assert.throws(() => parseDocument('---\n: value\n---\n'), /cannot parse/)
})

test('serialize → parse roundtrips the canonical fields', () => {
  const data = {
    memory_id: 'mem_2',
    version: 1,
    content_hash: 'sha256:abc',
    facets: ['domain:ci', 'task:deploy'],
    concept_id: 'c_0123456789ab',
    label: 'ci-deploy',
    gaze: 'up',
    created_at: '2026-10-27T00:00:00.000Z',
    updated_at: '2026-10-27T00:00:00.000Z',
    tags: ['a', 'b'],
    related: [],
  }
  const text = serializeDocument(data, '# title\nbody\n')
  const parsed = parseDocument(text)
  assert.deepEqual(parsed.data.facets, data.facets)
  assert.equal(parsed.data.label, 'ci-deploy')
  assert.equal(parsed.data.concept_id, 'c_0123456789ab')
  assert.equal(parsed.data.gaze, 'up')
  assert.equal(parsed.body, '# title\nbody\n')
  assert.ok(text.indexOf('memory_id') < text.indexOf('facets'), 'canonical key order')
})

test('content hash covers facets and body, but not gaze/label/concept_id', () => {
  const base = { facets: ['domain:k8s', 'task:debug'], tags: [], related: [], pin: false, sensitive: false }
  const hash = contentHashOf(base, 'body')
  assert.equal(contentHashOf({ ...base }, 'body'), hash)
  assert.equal(contentHashOf({ ...base, label: 'x', concept_id: 'c_1', gaze: 'none' }, 'body'), hash)
  assert.notEqual(contentHashOf({ ...base, facets: ['domain:ci'] }, 'body'), hash)
  assert.notEqual(contentHashOf(base, 'body2'), hash)
  assert.equal(contentHashOf({ ...base, facets: ['task:debug', 'domain:k8s'] }, 'body'), hash, 'facet order is irrelevant')
})

test('normalizeStringArray trims, drops empties and accepts a single string', () => {
  assert.deepEqual(normalizeStringArray([' a ', '', 'b']), ['a', 'b'])
  assert.deepEqual(normalizeStringArray('solo'), ['solo'])
  assert.deepEqual(normalizeStringArray(undefined), [])
})
