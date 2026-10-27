import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const SRC = join(process.cwd(), 'src')

interface Rule {
  dir: string
  forbidden: string[]
}

/**
 * Layering is enforced by a test, not by convention. `core` is the bottom and
 * may not import anything above it; `classification` may use `core`; `store`
 * may use `core`; only `service`/`server`/`cli` may touch everything.
 */
const RULES: Rule[] = [
  { dir: 'core', forbidden: ['store', 'classification', 'retrieval', 'injection', 'server', 'harness', 'service', 'cli'] },
  { dir: 'classification', forbidden: ['store', 'retrieval', 'injection', 'server', 'harness', 'service', 'cli'] },
  { dir: 'store', forbidden: ['retrieval', 'injection', 'server', 'harness', 'service', 'cli'] },
  { dir: 'retrieval', forbidden: ['server', 'harness', 'cli'] },
  { dir: 'injection', forbidden: ['server', 'harness', 'cli'] },
]

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return filesUnder(full)
    return entry.name.endsWith('.ts') ? [full] : []
  })
}

test('module layering holds (no upward imports)', () => {
  const violations: string[] = []
  for (const rule of RULES) {
    const root = join(SRC, rule.dir)
    for (const file of filesUnder(root)) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
        const specifier = match[1]
        for (const forbidden of rule.forbidden) {
          if (specifier.includes(`/${forbidden}/`) || specifier.startsWith(`../${forbidden}/`)) {
            violations.push(`${file} imports ${specifier} (forbidden: ${forbidden})`)
          }
        }
      }
    }
  }
  assert.deepEqual(violations, [])
})

test('all relative imports carry the .ts extension (Node strip-only mode)', () => {
  const violations: string[] = []
  for (const file of filesUnder(SRC)) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
      if (!match[1].endsWith('.ts')) violations.push(`${file} imports ${match[1]}`)
    }
  }
  assert.deepEqual(violations, [])
})

test('production code has no third-party imports (zero runtime dependencies)', () => {
  const allowed = /^(node:|\.{1,2}\/)/
  const violations: string[] = []
  for (const file of filesUnder(SRC)) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
      if (!allowed.test(match[1])) violations.push(`${file} imports ${match[1]}`)
    }
  }
  assert.deepEqual(violations, [])
})
