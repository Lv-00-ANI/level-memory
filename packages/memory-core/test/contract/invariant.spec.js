/**
 * 不变式测试 —— 钉住 I 设计的 I1–I8。
 *
 * 重点验证**修正后的语义**：I1 在"只能追加"的 DSH 上仍然成立，
 * 但判据变成了"段文本是否逐字节不变"，而不是"是否只替换了末尾段"。
 *
 * @module test/contract/invariant.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  INVARIANTS,
  InvariantError,
  checkAttribution,
  checkHarnessOwnership,
  checkNoSilentDegradation,
  checkNoVolatileTime,
  checkPinnedPrefixStable,
  checkPlan,
  checkPrefixMonotonic,
  checkSegmentBounds,
  checkSortStable,
} from '../../src/contract/invariant.js'

// ══════════════════════════════════════════════════════════════════
// I1 前缀单调（修正后的语义）
// ══════════════════════════════════════════════════════════════════

describe('I1：判据是"文本是否逐字节不变"，与通道能否替换无关', () => {
  test('首次提交不算漂移', () => {
    assert.deepEqual(checkPrefixMonotonic(undefined, 'abc'), { ok: true, drifted: false })
  })

  test('文本相同 ⇒ 缓存仍有效（理想情况）', () => {
    assert.deepEqual(checkPrefixMonotonic('abc', 'abc'), { ok: true, drifted: false })
  })

  test('文本变了 ⇒ 不算违反，但 drift 必须被知道', () => {
    const result = checkPrefixMonotonic('abc', 'abd')
    assert.equal(result.ok, true, 'changing text is legal — it just invalidates the cache')
    assert.equal(result.drifted, true, 'the change must be observable, never silent')
  })

  test('空白差异也算漂移（缓存按字节比）', () => {
    assert.equal(checkPrefixMonotonic('abc', 'abc ').drifted, true)
  })
})

// ══════════════════════════════════════════════════════════════════
// I3 harness 拥有 R 段
// ══════════════════════════════════════════════════════════════════

describe('I3：R 段归 harness，记忆永不写它', () => {
  test('R 归 harness 时通过', () => {
    assert.doesNotThrow(() => checkHarnessOwnership([{ id: 'R', owner: 'harness' }]))
  })

  test('记忆声称拥有 R 段时抛错', () => {
    assert.throws(
      () => checkHarnessOwnership([{ id: 'R', owner: 'memory' }]),
      (error) => {
        assert.ok(error instanceof InvariantError)
        assert.equal(error.invariant, 'I3')
        return true
      },
    )
  })

  test('其他段无所谓归属', () => {
    assert.doesNotThrow(() =>
      checkHarnessOwnership([
        { id: 'P', owner: 'memory' },
        { id: 'S0', owner: 'memory' },
        { id: 'R', owner: 'harness' },
      ]),
    )
  })
})

// ══════════════════════════════════════════════════════════════════
// I4 P 段零漂移
// ══════════════════════════════════════════════════════════════════

describe('I4：P 段首次之后不得再变', () => {
  test('首次通过', () => {
    assert.doesNotThrow(() => checkPinnedPrefixStable(undefined, '约定文字'))
  })

  test('相同通过', () => {
    assert.doesNotThrow(() => checkPinnedPrefixStable('约定文字', '约定文字'))
  })

  test('变了就抛 —— 一个字符都会让整条前缀失效', () => {
    assert.throws(
      () => checkPinnedPrefixStable('约定文字', '约定文字。'),
      (error) => {
        assert.ok(error instanceof InvariantError)
        assert.equal(error.invariant, 'I4')
        return true
      },
    )
  })
})

// ══════════════════════════════════════════════════════════════════
// I2 段长有界
// ══════════════════════════════════════════════════════════════════

describe('I2：每段与总量都不超预算', () => {
  test('在预算内通过', () => {
    assert.doesNotThrow(() => checkSegmentBounds([{ id: 'S0', tokens: 10 }, { id: 'S1', tokens: 20 }], 100))
  })

  test('总量超预算抛错', () => {
    assert.throws(
      () => checkSegmentBounds([{ id: 'S0', tokens: 80 }, { id: 'S1', tokens: 30 }], 100),
      (error) => {
        assert.equal(error.invariant, 'I2')
        return true
      },
    )
  })

  test('单段超预算抛错（即使总量没超）', () => {
    assert.throws(
      () => checkSegmentBounds([{ id: 'S1', tokens: 50 }, { id: 'S0', tokens: 1 }], 100, { S1: 20 }),
      (error) => {
        assert.equal(error.invariant, 'I2')
        assert.match(error.message, /segment S1/)
        return true
      },
    )
  })

  test('空段集合通过', () => {
    assert.doesNotThrow(() => checkSegmentBounds([], 100))
  })
})

// ══════════════════════════════════════════════════════════════════
// I5 槽内顺序稳定
// ══════════════════════════════════════════════════════════════════

describe('I5：同一集合两次排序结果一致', () => {
  /** 全序比较：score 降序，最后用 id 破平（保证没有并列）。 */
  const byScoreThenId = (items) =>
    [...items].sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  test('全序排序对逆序输入也稳定', () => {
    const items = [
      { id: 'a', score: 1 },
      { id: 'b', score: 1 },
      { id: 'c', score: 2 },
    ]
    assert.equal(checkSortStable(byScoreThenId, items), true)
  })

  test('有并列且无破平键时不稳定 —— 这正是要避免的写法', () => {
    const onlyByScore = (items) => [...items].sort((a, b) => b.score - a.score)
    const items = [
      { id: 'a', score: 1 },
      { id: 'b', score: 1 },
    ]
    // 不同引擎对相等元素的稳定性不同，但这里至少断言"我们自己的规则必须稳定"：
    // 如果只按 score 排，两个相等项的相对顺序依赖输入顺序。
    const forward = onlyByScore(items).map((x) => x.id)
    const backward = onlyByScore([...items].reverse()).map((x) => x.id)
    assert.notDeepEqual(forward, backward, 'a non-total order yields different results for reversed input')
  })
})

// ══════════════════════════════════════════════════════════════════
// I6 不静默降级
// ══════════════════════════════════════════════════════════════════

describe('I6：降级必须三要素齐全', () => {
  test('齐全时通过', () => {
    assert.doesNotThrow(() =>
      checkNoSilentDegradation([{ requested: 'SLOT_REPLACE', applied: 'TAIL_APPEND', reason: 'no replace channel' }]),
    )
  })

  test('缺 applied 抛错', () => {
    assert.throws(
      () => checkNoSilentDegradation([{ requested: 'SLOT_REPLACE', reason: 'x' }]),
      (error) => {
        assert.equal(error.invariant, 'I6')
        assert.match(error.message, /missing applied/)
        return true
      },
    )
  })

  test('缺 reason 抛错 —— 没有理由的降级等于静默', () => {
    assert.throws(
      () => checkNoSilentDegradation([{ requested: 'A', applied: 'B' }]),
      (error) => {
        assert.match(error.message, /missing reason/)
        return true
      },
    )
  })

  test('空数组通过（没有降级）', () => {
    assert.doesNotThrow(() => checkNoSilentDegradation([]))
  })
})

// ══════════════════════════════════════════════════════════════════
// I7 归因完整
// ══════════════════════════════════════════════════════════════════

describe('I7：有内容的段必须能追到 memory_id@version', () => {
  test('正常段落通过', () => {
    assert.doesNotThrow(() =>
      checkAttribution([{ id: 'S0', content: '- 用 pnpm', items: [{ memory_id: 'mem_1', version: 1 }] }]),
    )
  })

  test('P 段是常量约定，允许没有 items', () => {
    assert.doesNotThrow(() => checkAttribution([{ id: 'P', content: '记忆约定文字', items: [] }]))
  })

  test('非 P 段有内容却没引用 ⇒ 抛错', () => {
    assert.throws(
      () => checkAttribution([{ id: 'S1', content: '- 某条记忆', items: [] }]),
      (error) => {
        assert.equal(error.invariant, 'I7')
        return true
      },
    )
  })

  test('空内容不要求引用', () => {
    assert.doesNotThrow(() => checkAttribution([{ id: 'S1', content: '   ', items: [] }]))
  })

  test('版本号非法 ⇒ 抛错', () => {
    assert.throws(
      () => checkAttribution([{ id: 'S0', content: '- x', items: [{ memory_id: 'mem_1', version: 0 }] }]),
      (error) => {
        assert.equal(error.invariant, 'I7')
        assert.match(error.message, /invalid version/)
        return true
      },
    )
  })
})

// ══════════════════════════════════════════════════════════════════
// 组合检查
// ══════════════════════════════════════════════════════════════════

describe('checkPlan：一次性跑完可离线检查的不变式', () => {
  /** 一个合规的计划。 */
  const plan = {
    segments: [
      { id: 'P', owner: 'memory', content: '约定', tokens: 5, items: [] },
      { id: 'R', owner: 'harness', content: '', tokens: 0, items: [] },
      { id: 'S0', owner: 'memory', content: '- 用 pnpm', tokens: 8, items: [{ memory_id: 'mem_1', version: 1 }] },
    ],
    degraded: [],
    tokens: 13,
    budget: 100,
  }

  test('合规计划通过，并报出检查了哪些', () => {
    const result = checkPlan(plan)
    assert.equal(result.ok, true)
    assert.deepEqual(result.checked.sort(), ['I2', 'I3', 'I6', 'I7'])
  })

  test('超预算的计划被拦下', () => {
    assert.throws(() => checkPlan({ ...plan, budget: 10 }), (error) => error.invariant === 'I2')
  })

  test('静默降级的计划被拦下', () => {
    assert.throws(
      () => checkPlan({ ...plan, degraded: [{ requested: 'S0_REPLACE' }] }),
      (error) => error.invariant === 'I6',
    )
  })

  test('不变式编号表稳定 —— 外部文档按编号引用', () => {
    // 这条测试的用途不是"证明编号没变"，而是**让加编号变成一个显式动作**。
    //
    // 外部文档（设计文档、缺陷记录、PHILOSOPHY）都按编号引用这些不变式，
    // 悄悄加一个会让那些引用失去对应物。所以新增不变式必须同时改这里——
    // 那一下"顺手改测试"的动作，就是提醒你去补文档的时机。
    //
    // I4b 是 2026-10-27 加的：铁律二原来的判据不够精确（分不清"连续变化的
    // 时间量"与"离散档位"），I4b 把它机械化。见 PHILOSOPHY §2.3.1。
    assert.deepEqual(Object.keys(INVARIANTS).sort(), [
      'I1',
      'I2',
      'I3',
      'I4',
      'I4b',
      'I5',
      'I6',
      'I7',
      'I8',
    ])
  })

  test('I4b 有对应的检查函数', () => {
    assert.equal(typeof checkNoVolatileTime, 'function')
    assert.equal(checkNoVolatileTime('构建一律使用 pnpm').ok, true)
    assert.equal(checkNoVolatileTime('耗时 1847ms').ok, false)
  })
})
