/**
 * 派生索引测试 —— 重点验证两件事：
 *
 * 1. **中文 bigram 检索真的能命中**（`porter unicode61` 在中文上几乎失效）；
 * 2. **索引可丢弃重建**（K1 的承诺）。
 *
 * @module test/contract/index.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryIndex, buildMatchExpression, tokenize } from '../../src/index/sqlite.js'

/** @type {string} */
let dir
/** @type {MemoryIndex} */
let index

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-index-'))
  index = new MemoryIndex({ path: join(dir, 'index.sqlite') })
  index.open()
})

afterEach(() => {
  index.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 句柄释放偶发延迟。
  }
})

/** 造一条记录。 */
function record(overrides = {}) {
  return {
    memory_id: 'mem_01',
    version: 1,
    kind: 'fact',
    status: 'active',
    content_hash: 'h1',
    concept_id: undefined,
    scope: 'session',
    scope_key: 'sess-1',
    weight: 1,
    reinforce_count: 0,
    pin: false,
    sensitive: false,
    created_turn: 1,
    updated_at: '2026-10-27T00:00:00.000Z',
    facets: [],
    body: '构建用 pnpm',
    ...overrides,
  }
}

// ══════════════════════════════════════════════════════════════════
// 中文分词
// ══════════════════════════════════════════════════════════════════

describe('tokenize：中文切 bigram，英文按词', () => {
  test('中文切成相邻二字组合', () => {
    assert.deepEqual(tokenize('构建脚本'), ['构建', '建脚', '脚本'])
  })

  test('单个汉字保留单字', () => {
    assert.deepEqual(tokenize('好'), ['好'])
  })

  test('英文按非字母数字切，长度 >= 2', () => {
    assert.deepEqual(tokenize('use pnpm, not npm'), ['use', 'pnpm', 'not', 'npm'])
  })

  test('单字母被丢弃（噪声太大）', () => {
    assert.deepEqual(tokenize('a b cd'), ['cd'])
  })

  test('中英混排各自处理', () => {
    assert.deepEqual(tokenize('用 pnpm 构建'), ['用', 'pnpm', '构建'])
  })

  test('空文本得到空数组', () => {
    assert.deepEqual(tokenize(''), [])
    assert.deepEqual(tokenize(/** @type {any} */ (undefined)), [])
  })

  test('标点被当分隔符', () => {
    assert.deepEqual(tokenize('构建，脚本'), ['构建', '脚本'])
  })
})

describe('buildMatchExpression：OR 连接，词元加引号', () => {
  test('多个词元用 OR 连接', () => {
    const expr = buildMatchExpression('构建脚本')
    assert.equal(expr, '"构建" OR "建脚" OR "脚本"')
  })

  test('重复词元被去重', () => {
    // 「构建 构建」分词后都是同一个 bigram「构建」，去重后只剩 1 个。
    const expr = buildMatchExpression('构建 构建')
    assert.equal(expr, '"构建"')
  })

  test('特殊字符被引号保护，不会破坏 FTS5 语法', () => {
    // 单字符会被 tokenize 丢弃，所以用带长度的词验证引号保护。
    const expr = buildMatchExpression('pnpm-not:npm*')
    assert.ok(expr !== undefined)
    assert.ok(expr.includes('"pnpm"'), 'tokens must be quoted so FTS5 metacharacters cannot leak')
    assert.ok(expr.includes(' OR '))
  })

  test('没有可用词元时返回 undefined', () => {
    assert.equal(buildMatchExpression('   '), undefined)
  })
})

// ══════════════════════════════════════════════════════════════════
// 中文检索
// ══════════════════════════════════════════════════════════════════

describe('searchLexical：中文子串检索能命中', () => {
  test('「构建」能命中「构建一律使用 pnpm」', () => {
    index.upsert(record({ body: '构建一律使用 pnpm 而不是 npm' }))
    const hits = index.searchLexical('构建')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].memory_id, 'mem_01')
  })

  test('「脚本」能命中「构建脚本」—— bigram 的核心价值', () => {
    index.upsert(record({ body: '构建脚本放在 package.json 里' }))
    const hits = index.searchLexical('脚本')
    assert.equal(hits.length, 1)
  })

  test('整词「构建脚本」能命中（两个 bigram 都出现在索引里）', () => {
    index.upsert(record({ body: '构建脚本放在 package.json 里' }))
    const hits = index.searchLexical('构建脚本')
    assert.equal(hits.length, 1)
  })

  test('不相关查询返回空', () => {
    index.upsert(record({ body: '构建一律使用 pnpm' }))
    assert.deepEqual(index.searchLexical('数据库迁移'), [])
  })

  test('多条命中时按相关性排序', () => {
    index.upsert(record({ memory_id: 'mem_A', body: '构建构建构建' }))
    index.upsert(record({ memory_id: 'mem_B', body: '构建' }))
    const hits = index.searchLexical('构建')
    assert.ok(hits.length >= 2)
    assert.equal(hits[0].memory_id, 'mem_A', 'more occurrences should rank first')
  })

  test('英文检索可用', () => {
    index.upsert(record({ body: 'always use pnpm for installs' }))
    assert.equal(index.searchLexical('pnpm').length, 1)
  })
})

// ══════════════════════════════════════════════════════════════════
// 作用域与敏感项
// ══════════════════════════════════════════════════════════════════

describe('检索过滤：作用域与敏感项', () => {
  test('作用域过滤生效', () => {
    index.upsert(record({ memory_id: 'mem_A', body: '构建用 pnpm', scope_key: 'sess-1' }))
    index.upsert(record({ memory_id: 'mem_B', body: '构建用 pnpm', scope_key: 'sess-2' }))
    const hits = index.searchLexical('构建', { scopes: [{ scope: 'session', scope_key: 'sess-1' }] })
    assert.deepEqual(hits.map((h) => h.memory_id), ['mem_A'])
  })

  test('默认排除敏感项', () => {
    index.upsert(record({ memory_id: 'mem_S', body: '构建用 pnpm', sensitive: true }))
    assert.deepEqual(index.searchLexical('构建'), [])
  })

  test('显式要求时可包含敏感项', () => {
    index.upsert(record({ memory_id: 'mem_S', body: '构建用 pnpm', sensitive: true }))
    const hits = index.searchLexical('构建', { includeSensitive: true })
    assert.deepEqual(hits.map((h) => h.memory_id), ['mem_S'])
  })
})

// ══════════════════════════════════════════════════════════════════
// 概念检索
// ══════════════════════════════════════════════════════════════════

describe('searchConcepts：按概念 id 定位', () => {
  test('命中指定概念', () => {
    index.upsert(record({ memory_id: 'mem_A', concept_id: 'c1' }))
    index.upsert(record({ memory_id: 'mem_B', concept_id: 'c2' }))
    assert.deepEqual(
      index.searchConcepts(['c1']).map((h) => h.memory_id),
      ['mem_A'],
    )
  })

  test('不传概念返回空（不报错）', () => {
    assert.deepEqual(index.searchConcepts([]), [])
  })

  test('只返回 active 状态', () => {
    index.upsert(record({ memory_id: 'mem_A', concept_id: 'c1', status: 'superseded' }))
    assert.deepEqual(index.searchConcepts(['c1']), [])
  })
})

// ══════════════════════════════════════════════════════════════════
// 可重建
// ══════════════════════════════════════════════════════════════════

describe('可丢弃重建：clear 后重灌结果一致', () => {
  test('同样的数据重灌后检索结果相同', () => {
    const records = [
      record({ memory_id: 'mem_A', body: '构建用 pnpm', concept_id: 'c1', facets: ['domain:build'] }),
      record({ memory_id: 'mem_B', body: '测试用 vitest', concept_id: 'c2', facets: ['domain:test'] }),
    ]
    for (const item of records) index.upsert(item)
    const before = index.searchLexical('构建').map((h) => h.memory_id)

    index.clear()
    assert.equal(index.count(), 0)

    for (const item of records) index.upsert(item)
    const after = index.searchLexical('构建').map((h) => h.memory_id)
    assert.deepEqual(after, before)
  })

  test('upsert 是幂等的（同一条写两次不重复）', () => {
    index.upsert(record())
    index.upsert(record())
    assert.equal(index.count(), 1)
    assert.equal(index.searchLexical('构建').length, 1)
  })

  test('facets 更新是整体替换而非累加', () => {
    index.upsert(record({ facets: ['a', 'b'] }))
    index.upsert(record({ facets: ['c'] }))
    assert.deepEqual(index.get('mem_01')?.facets, ['c'])
  })

  test('remove 之后检索不到（墓碑的可见性控制）', () => {
    index.upsert(record())
    index.remove('mem_01')
    assert.equal(index.searchLexical('构建').length, 0)
    assert.equal(index.get('mem_01'), undefined)
  })
})

// ══════════════════════════════════════════════════════════════════
// 候选与审计
// ══════════════════════════════════════════════════════════════════

describe('候选：复现计数与过期清理', () => {
  test('同样的内容再次出现时 sightings 累加', () => {
    const first = index.upsertCandidate({ body: '可能有用的内容', kind: 'fact', confidence: 0.3, turn: 1, ttlTurns: 30 })
    assert.equal(first.sightings, 1)
    const second = index.upsertCandidate({ body: '可能有用的内容', kind: 'fact', confidence: 0.4, turn: 2, ttlTurns: 30 })
    assert.equal(second.memory_id, first.memory_id, 'the same content must land on the same candidate row')
    assert.equal(second.sightings, 2)
  })

  test('过期候选被清理', () => {
    index.upsertCandidate({ body: '会过期的内容', kind: 'fact', confidence: 0.3, turn: 1, ttlTurns: 5 })
    assert.equal(index.candidateStats().total, 1)
    assert.equal(index.purgeExpiredCandidates(100), 1)
    assert.equal(index.candidateStats().total, 0)
  })

  test('未过期的候选不被清理', () => {
    index.upsertCandidate({ body: '还新鲜的内容', kind: 'fact', confidence: 0.3, turn: 1, ttlTurns: 100 })
    assert.equal(index.purgeExpiredCandidates(10), 0)
    assert.equal(index.candidateStats().total, 1)
  })
})

describe('审计：只存引用，不存正文副本', () => {
  test('记录后能按 id 读回', () => {
    index.recordInjection({
      injection_id: 'inj_1',
      turn: 3,
      session: 'sess-1',
      tokens: 12,
      refs: [{ memory_id: 'mem_A', version: 2 }],
    })
    const row = index.getInjection('inj_1')
    assert.deepEqual(row?.refs, [{ memory_id: 'mem_A', version: 2 }])
    assert.equal(row?.tokens, 12)
  })

  test('记录里没有正文（回放靠重新渲染）', () => {
    index.recordInjection({ injection_id: 'inj_2', turn: 1, session: 's', tokens: 1, refs: [] })
    const row = index.getInjection('inj_2')
    assert.equal('body' in (row ?? {}), false)
    assert.equal('memory_refs' in (row ?? {}), true)
  })
})

describe('stats：给 memory_stats 的结构', () => {
  test('统计各状态条数', () => {
    index.upsert(record({ memory_id: 'mem_A' }))
    index.upsert(record({ memory_id: 'mem_B', status: 'superseded' }))
    const stats = index.stats()
    assert.equal(stats.total, 2)
    assert.equal(stats.active, 1)
    assert.equal(stats.schema_version, 1)
  })
})
