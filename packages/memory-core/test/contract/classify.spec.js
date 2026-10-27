/**
 * FCA 分类测试 —— 钉住 A1–A10 里与分类器直接相关的判据。
 *
 * 这些性质不是"实现细节"，而是**设计承诺**：
 * - 闭包幂等（A1）：重建两次结果一致；
 * - 顺序无关（A6）：`['a','b']` 与 `['b','a']` 是同一个概念；
 * - 无支持不建概念（A8）：没有对象支撑的属性组合不是概念。
 *
 * @module test/contract/classify.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_ALIASES,
  DEFAULT_NAMESPACES,
  atomsMentionedIn,
  expandAliases,
  isStrictSubset,
  isSubset,
  mentionsValue,
  namespaceOf,
  normalizeAtom,
  parseAtom,
  valueOf,
} from '../../src/classify/atoms.js'
import { FormalContext, conceptIdOf } from '../../src/classify/context.js'
import { ClassificationEngine } from '../../src/classify/engine.js'

// ══════════════════════════════════════════════════════════════════
// 原子
// ══════════════════════════════════════════════════════════════════

describe('原子：受控词表', () => {
  test('合法原子解析出命名空间与值', () => {
    const parsed = parseAtom('domain:build')
    assert.equal(parsed.namespace, 'domain')
    assert.equal(parsed.value, 'build')
    assert.equal(parsed.provisional, false)
  })

  test('未知命名空间被接受但标记 provisional（不拒绝，让它可见）', () => {
    const parsed = parseAtom('weird:thing')
    assert.equal(parsed.provisional, true, 'unknown namespaces must be visible, not silently accepted')
  })

  test('缺冒号、空命名空间、空值都被拒', () => {
    assert.throws(() => parseAtom('build'), /use namespace:value/)
    assert.throws(() => parseAtom(':build'), /use namespace:value/)
    assert.throws(() => parseAtom('domain:'), /use namespace:value/)
  })

  test('非法字符被拒', () => {
    // 注意 `Domain:build` 归一化后会变成 `domain:build`（小写化），
    // 所以它**不**是非法输入——归一化在解析之前发生。
    // 真正的非法是归一化之后仍不合语法的。
    assert.throws(() => parseAtom('1domain:build'), /invalid facet namespace/)
    // normalizeAtom 会把空白折叠成连字符，所以 `domain:two words` 其实合法。
    // 真正会被拒的是含冒号（atom 的分隔符）或以连字符开头的值。
    assert.throws(() => parseAtom('domain:a:b'), /invalid facet value/)
    assert.throws(() => parseAtom('domain: build'), /invalid facet value/)
  })

  test('中文值受支持（跨语言别名的前提）', () => {
    // 早期 VALUE_RE 只允许 ASCII，中文属性值不可用。
    // 放开后同一件事可以有中文标签，特征哈希才有可能在中文查询与
    // 中文标签之间看到共享的 bigram（英文标识符与中文句子词元零重合）。
    const parsed = parseAtom('domain:构建')
    assert.equal(parsed.namespace, 'domain')
    assert.equal(parsed.value, '构建')
    assert.equal(parsed.atom, 'domain:构建')
  })

  test('归一化：trim + 小写 + 空白转连字符', () => {
    assert.equal(normalizeAtom('  Domain:Build  '), 'domain:build')
    // 空白折叠成连字符；冒号保留。
    assert.equal(normalizeAtom('tool:  pnpm'), 'tool:-pnpm')
  })

  test('取命名空间与值', () => {
    assert.equal(namespaceOf('tool:pnpm'), 'tool')
    assert.equal(valueOf('tool:pnpm'), 'pnpm')
    assert.equal(namespaceOf('nocolon'), '')
  })

  test('受控命名空间有 12 个', () => {
    assert.equal(DEFAULT_NAMESPACES.length, 12)
  })
})

// ══════════════════════════════════════════════════════════════════
// 文本路由（中文是关键）
// ══════════════════════════════════════════════════════════════════

describe('mentionsValue：不用 \\b，中文必须能匹配', () => {
  test('英文按分界字符判', () => {
    assert.equal(mentionsValue('use pnpm here', 'pnpm'), true)
    assert.equal(mentionsValue('pnpmx', 'pnpm'), false, '"pnpm" must not match "pnpmx"')
  })

  test('中文值后面跟汉字也能匹配（\\b 在这里永不生效）', () => {
    assert.equal(mentionsValue('构建脚本放在这里', '构建'), true)
  })

  test('中文值在句首句尾也能匹配', () => {
    assert.equal(mentionsValue('构建', '构建'), true)
    assert.equal(mentionsValue('先构建再说', '构建'), true)
  })

  test('空值不匹配', () => {
    assert.equal(mentionsValue('anything', ''), false)
  })
})

describe('atomsMentionedIn：三种命中方式', () => {
  const vocabulary = ['tool:pnpm', 'domain:build', 'domain:test', 'domain:deps']

  test('值命中', () => {
    assert.deepEqual(atomsMentionedIn('我们用 pnpm', vocabulary), ['tool:pnpm'])
  })

  test('原样命中完整原子', () => {
    assert.deepEqual(atomsMentionedIn('看 domain:build 这条', vocabulary), ['domain:build'])
  })

  test('别名命中（"包管理器" → pnpm）', () => {
    // 用只含 tool 原子的词表，避免"装依赖"同时命中 domain:deps
    // （那是**正确**行为：那句话确实同时涉及依赖与 pnpm）。
    assert.deepEqual(atomsMentionedIn('要用哪个包管理器', ['tool:pnpm']), ['tool:pnpm'])
  })

  test('同一条文本可以同时触发多个别名（不要为了单值断言而收窄）', () => {
    // "装依赖要用哪个包管理器" 同时提到"装依赖"（→pnpm）与"依赖"（→deps）。
    const hits = atomsMentionedIn('装依赖要用哪个包管理器', ['tool:pnpm', 'domain:deps'])
    assert.deepEqual(hits, ['domain:deps', 'tool:pnpm'])
  })

  test('一条文本可同时命中多个原子', () => {
    const hits = atomsMentionedIn('构建和测试都用 pnpm', vocabulary)
    assert.deepEqual(hits, ['domain:build', 'domain:test', 'tool:pnpm'])
  })

  test('空文本返回空', () => {
    assert.deepEqual(atomsMentionedIn('', vocabulary), [])
  })

  test('命中的原子是升序的（便于比较）', () => {
    const hits = atomsMentionedIn('测试用 pnpm 构建', vocabulary)
    assert.deepEqual(hits, [...hits].sort())
  })
})

describe('expandAliases：受控映射，不是语义模型', () => {
  test('命中别名返回目标值', () => {
    assert.deepEqual(expandAliases('哪个包管理器'), ['pnpm'])
  })

  test('多个别名同时命中时合并', () => {
    const values = expandAliases('构建和测试')
    assert.deepEqual(values, ['build', 'test'])
  })

  test('未命中返回空', () => {
    assert.deepEqual(expandAliases('完全不相关的句子'), [])
  })

  test('别名表是可枚举的（可审计，不是黑箱）', () => {
    assert.ok(Object.keys(DEFAULT_ALIASES).length > 20)
    for (const targets of Object.values(DEFAULT_ALIASES)) {
      assert.ok(Array.isArray(targets), 'every alias must map to a list of values')
      assert.ok(targets.length > 0)
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 形式背景
// ══════════════════════════════════════════════════════════════════

describe('FormalContext：闭包与 Galois', () => {
  /** 一个小背景：3 条记忆。 */
  const context = new FormalContext([
    { memory_id: 'm1', facets: ['a', 'b'] },
    { memory_id: 'm2', facets: ['a'] },
    { memory_id: 'm3', facets: ['b', 'c'] },
  ])

  test('外延 = 具备全部属性的对象', () => {
    assert.deepEqual(context.extent(['a']), ['m1', 'm2'])
    assert.deepEqual(context.extent(['a', 'b']), ['m1'])
    assert.deepEqual(context.extent(['a', 'z']), [])
  })

  test('空属性集的外延是全部对象', () => {
    assert.deepEqual(context.extent([]), ['m1', 'm2', 'm3'])
  })

  test('内涵 = 对象的共同属性', () => {
    assert.deepEqual(context.intent(['m1', 'm2']), ['a'])
    assert.deepEqual(context.intent(['m1']), ['a', 'b'])
  })

  test('A1：闭包幂等', () => {
    const once = context.closure(['a'])
    const twice = context.closure(once)
    assert.deepEqual(twice, once)
  })

  test('A2：Galois（B ⊆ B\'\'，且 B\' = B\'\'）', () => {
    const b = ['a']
    const closed = context.closure(b)
    assert.ok(isSubset(['a'], closed), 'B must be a subset of its closure')
    assert.deepEqual(context.extent(b), context.extent(closed))
  })

  test('A6：顺序无关', () => {
    assert.deepEqual(context.closure(['b', 'a']), context.closure(['a', 'b']))
  })

  test('A8：无支持不建概念', () => {
    assert.deepEqual(context.closure(['z']), [], 'an attribute with no object is not a concept')
  })

  test('对象自身贡献的 facets 天然闭合（概念 id 可直接算）', () => {
    const concept = context.conceptOf('m1')
    assert.ok(concept !== undefined)
    assert.deepEqual(concept.intent, ['a', 'b'])
    assert.equal(concept.id, conceptIdOf(['a', 'b']))
  })

  test('移除对象后属性桶被清理', () => {
    const local = new FormalContext([{ memory_id: 'x', facets: ['only'] }])
    assert.deepEqual(local.atoms(), ['only'])
    local.remove('x')
    assert.deepEqual(local.atoms(), [])
  })
})

describe('conceptIdOf：身份 = 内涵', () => {
  test('同样内涵同样 id', () => {
    assert.equal(conceptIdOf(['a', 'b']), conceptIdOf(['b', 'a']))
  })

  test('不同内涵不同 id', () => {
    assert.notEqual(conceptIdOf(['a']), conceptIdOf(['a', 'b']))
  })

  test('id 形如 c_<16 hex>', () => {
    assert.match(conceptIdOf(['a']), /^c_[0-9a-f]{16}$/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 分类引擎
// ══════════════════════════════════════════════════════════════════

describe('ClassificationEngine：格与路由', () => {
  /** 三条记忆，形成 2 层格。 */
  function build() {
    return ClassificationEngine.build([
      { memory_id: 'm1', facets: ['domain:build', 'tool:pnpm'] },
      { memory_id: 'm2', facets: ['domain:build'] },
      { memory_id: 'm3', facets: ['domain:test', 'tool:vitest'] },
    ])
  }

  test('概念数与去重', () => {
    const engine = build()
    // 三个不同的内涵集合 → 三个概念
    assert.equal(engine.size(), 3)
  })

  test('子概念关系（多父 DAG 的边）', () => {
    const engine = build()
    const buildConcept = conceptIdOf(['domain:build'])
    const pnpmConcept = conceptIdOf(['domain:build', 'tool:pnpm'])
    assert.deepEqual(engine.childrenOf(buildConcept), [pnpmConcept])
    assert.deepEqual(engine.parentsOf(pnpmConcept), [buildConcept])
  })

  test('subtree 含自身与全部后代', () => {
    const engine = build()
    const buildConcept = conceptIdOf(['domain:build'])
    const pnpmConcept = conceptIdOf(['domain:build', 'tool:pnpm'])
    assert.deepEqual(engine.subtree(buildConcept), [buildConcept, pnpmConcept].sort())
  })

  test('外延：概念包含哪些记忆', () => {
    const engine = build()
    assert.deepEqual(engine.extent(conceptIdOf(['domain:build'])), ['m1', 'm2'])
    assert.deepEqual(engine.extent(conceptIdOf(['domain:build', 'tool:pnpm'])), ['m1'])
  })

  test('A7：增量构建 = 批量构建', () => {
    const observations = [
      { memory_id: 'm1', facets: ['a', 'b'] },
      { memory_id: 'm2', facets: ['a'] },
      { memory_id: 'm3', facets: ['b', 'c'] },
    ]
    const batch = ClassificationEngine.build(observations)
    const incremental = new ClassificationEngine()
    for (const observation of observations) incremental.insert(observation.memory_id, observation.facets)
    assert.deepEqual(incremental.allIds(), batch.allIds())
    assert.deepEqual(incremental.toDoc().edges, batch.toDoc().edges)
  })

  test('A5：id 只依赖内涵（重开得到同一批 id）', () => {
    const first = build()
    const second = build()
    assert.deepEqual(first.allIds(), second.allIds())
  })

  test('要素（无 facets）不入格，但也不报错', () => {
    const engine = new ClassificationEngine()
    const result = engine.insert('m9', [])
    assert.equal(result, undefined)
    assert.equal(engine.size(), 0)
    assert.equal(engine.context.size(), 1, 'the observation still exists; it is just not a concept')
  })

  test('A9：移除观测后失去支持的概念被剪掉，数据不报错', () => {
    const engine = build()
    const before = engine.size()
    engine.remove('m1')
    assert.ok(engine.size() < before, 'concepts without support must be pruned')
  })

  test('matchText：中文查询能路由到概念', () => {
    const engine = build()
    const matches = engine.matchText('构建用哪个包管理器')
    assert.ok(matches.length > 0, 'a Chinese query must route to concepts via aliases and values')
    assert.ok(matches.some((match) => match.intent.includes('domain:build')))
  })

  test('matchText：命中数多的排前面，其次内涵更具体的', () => {
    const engine = build()
    const matches = engine.matchText('pnpm 构建')
    assert.ok(matches.length >= 2)
    // 两个原子的那条（domain:build + tool:pnpm）应该最前
    assert.deepEqual(matches[0].intent, ['domain:build', 'tool:pnpm'])
  })

  test('matchText：无命中返回空（不猜）', () => {
    const engine = build()
    assert.deepEqual(engine.matchText('完全不相关的一句话'), [])
  })

  test('stats 报告结构完整', () => {
    const stats = build().stats()
    assert.equal(stats.observations, 3)
    assert.equal(stats.concepts, 3)
    assert.ok(stats.atoms > 0)
    assert.ok(stats.edges >= 0)
  })

  test('isStrictSubset 判据', () => {
    assert.equal(isStrictSubset(['a'], ['a', 'b']), true)
    assert.equal(isStrictSubset(['a', 'b'], ['a', 'b']), false)
    assert.equal(isStrictSubset(['b'], ['a']), false)
  })
})
