import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { isMemError } from '../src/core/errors.ts'
import { compileInjection, type InjectionItem } from '../src/injection/compiler.ts'

const config = loadConfig({ env: {} })

function item(id: string, tokens: number, pin = false, score = 0.5): InjectionItem {
  return { memory_id: id, version: 1, title: `title-${id}`, text: `body-${id}`, tokens, pin, score }
}

test('tail delivery degrades every segment replacement and says so in the text', () => {
  const plan = compileInjection(config, {
    pinned: [],
    selected: [item('m1', 10)],
    budget: 200,
    cursor: 3,
    delivery: 'tail',
    pHash: 'p1',
    previousPHash: 'p1',
    calibration: 1,
  })
  assert.deepEqual(plan.ops, ['TAIL_APPEND'])
  assert.equal(plan.degraded.length, 3)
  assert.match(plan.text, /\[memory:delivery=tail;degraded=s0,s1,slot\]/)
  assert.equal(plan.next_cursor, 3)
  assert.equal(plan.injection_id.startsWith('inj_'), true)
})

test('segment delivery keeps the requested operators and has no degradation marker', () => {
  const plan = compileInjection(config, {
    pinned: [item('p1', 10, true)],
    selected: [],
    budget: 200,
    cursor: 1,
    delivery: 'segment',
    pHash: null,
    previousPHash: null,
    calibration: 1,
  })
  assert.deepEqual(plan.ops, ['S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE'])
  assert.equal(plan.degraded.length, 0)
  assert.doesNotMatch(plan.text, /degraded=/)
})

test('the budget is respected and pinned items win over selected ones', () => {
  const pinned = [item('p1', 60, true), item('p2', 60, true)]
  const selected = Array.from({ length: 20 }, (_, index) => item(`s${index}`, 40))
  const plan = compileInjection(config, {
    pinned,
    selected,
    budget: 200,
    cursor: 1,
    delivery: 'tail',
    pHash: null,
    previousPHash: null,
    calibration: 1,
  })
  assert.ok(plan.tokens <= 200, `tokens ${plan.tokens} > 200`)
  assert.match(plan.text, /title-p1/)
  assert.match(plan.text, /title-p2/)
  const s0 = plan.segments.find((segment) => segment.id === 'S0')
  assert.equal(s0?.content.split('\n').length, 2)
})

test('pinned memories that cannot fit the S0 budget raise E_BUDGET', () => {
  assert.throws(
    () =>
      compileInjection(config, {
        pinned: [item('p1', 500, true)],
        selected: [],
        budget: 200,
        cursor: 1,
        delivery: 'tail',
        pHash: null,
        previousPHash: null,
        calibration: 1,
      }),
    (error: unknown) => isMemError(error) && error.code === 'E_BUDGET',
  )
})

test('a drifting P hash violates the prefix invariant', () => {
  assert.throws(
    () =>
      compileInjection(config, {
        pinned: [],
        selected: [],
        budget: 200,
        cursor: 1,
        delivery: 'tail',
        pHash: 'new',
        previousPHash: 'old',
        calibration: 1,
      }),
    (error: unknown) => isMemError(error) && error.code === 'E_PREFIX',
  )
})

test('compilation is deterministic (same input → same id and text)', () => {
  const input = {
    pinned: [item('p1', 10, true)],
    selected: [item('m1', 10, false, 0.9), item('m2', 10, false, 0.8)],
    budget: 300,
    cursor: 7,
    delivery: 'hook-tail' as const,
    pHash: 'p',
    previousPHash: 'p',
    calibration: 1,
  }
  const first = compileInjection(config, input)
  const second = compileInjection(config, input)
  assert.equal(first.injection_id, second.injection_id)
  assert.equal(first.text, second.text)
})

test('selected items are ordered by score, ties by id', () => {
  const plan = compileInjection(config, {
    pinned: [],
    selected: [item('b', 5, false, 0.5), item('a', 5, false, 0.5), item('c', 5, false, 0.9)],
    budget: 300,
    cursor: 1,
    delivery: 'tail',
    pHash: null,
    previousPHash: null,
    calibration: 1,
  })
  const s1 = plan.segments.find((segment) => segment.id === 'S1')
  assert.ok(s1)
  const order = s1.content
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(':')[0].replace('- title-', ''))
  assert.deepEqual(order, ['c', 'a', 'b'])
})
