/**
 * 向量通道测试 —— 重点钉住**它的局限**，而不是它的能力。
 *
 * 这一层最容易发生的误解是"我们有向量通道了，所以有语义召回了"。
 * 测试里专门有一条：同义改写**不应该**被判为高相似。
 *
 * @module test/contract/vector.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_DIM,
  HashEmbedder,
  cosine,
  encodeSparse,
  norm,
  scoreFromCosine,
} from '../../src/retrieve/vector.js'

// ══════════════════════════════════════════════════════════════════
// 编码
// ══════════════════════════════════════════════════════════════════

describe('encodeSparse：哈希到固定维度', () => {
  test('空文本得到空向量', () => {
    assert.equal(encodeSparse('').size, 0)
  })

  test('同样的文本得到同样的向量', () => {
    const a = encodeSparse('构建用 pnpm')
    const b = encodeSparse('构建用 pnpm')
    assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort())
  })

  test('向量维度不超过设定的桶数', () => {
    const vector = encodeSparse('构建脚本放在 package.json 里，用 pnpm 安装依赖', 64)
    for (const bucket of vector.keys()) {
      assert.ok(bucket >= 0 && bucket < 64, `bucket ${bucket} out of range`)
    }
  })

  test('默认维度是 256', () => {
    assert.equal(DEFAULT_DIM, 256)
  })

  test('模长恒为正（有内容时）', () => {
    assert.ok(norm(encodeSparse('构建用 pnpm')) > 0)
  })
})

// ══════════════════════════════════════════════════════════════════
// 相似度
// ══════════════════════════════════════════════════════════════════

describe('cosine：基本的相似度性质', () => {
  test('自己与自己 = 1', () => {
    const v = encodeSparse('构建用 pnpm')
    assert.equal(Number(cosine(v, v).toFixed(6)), 1)
  })

  test('空向量相似度为 0', () => {
    assert.equal(cosine(new Map(), encodeSparse('x')), 0)
  })

  test('结果落在 -1..1', () => {
    const pairs = [
      ['构建用 pnpm', '测试用 vitest'],
      ['构建用 pnpm', '构建用 pnpm 而不是 npm'],
      ['完全无关', '另一个东西'],
    ]
    for (const [a, b] of pairs) {
      const value = cosine(encodeSparse(a), encodeSparse(b))
      assert.ok(value >= -1 && value <= 1, `${value} out of range for "${a}" vs "${b}"`)
    }
  })

  test('词元完全重叠的文本比完全无关的更相似', () => {
    const base = '构建一律使用 pnpm'
    const related = cosine(encodeSparse(base), encodeSparse('构建脚本用 pnpm'))
    const unrelated = cosine(encodeSparse(base), encodeSparse('今天天气不错'))
    assert.ok(related > unrelated, `related ${related} should exceed unrelated ${unrelated}`)
  })
})

// ══════════════════════════════════════════════════════════════════
// 边界：它**不是**语义模型
// ══════════════════════════════════════════════════════════════════

describe('边界：特征哈希不是语义召回', () => {
  test('同义改写不应该得到高相似度', () => {
    // "装依赖" 与 "安装 npm 包" 语义相近，但词元几乎不重叠。
    // 特征哈希只认词面，所以这里必须**低**。
    const value = cosine(encodeSparse('装依赖要用哪个包管理器'), encodeSparse('安装 npm 包的命令'))
    assert.ok(
      value < 0.35,
      `a paraphrase must not look similar to feature hashing (got ${value.toFixed(3)}); ` +
        'if this ever passes, someone may have mistaken it for real semantic recall',
    )
  })

  test('完全无关的文本余弦接近 0（随机符号抵消）', () => {
    const value = cosine(encodeSparse('数据库迁移脚本'), encodeSparse('前端样式表布局'))
    assert.ok(Math.abs(value) < 0.3, `unrelated texts should sit near zero, got ${value.toFixed(3)}`)
  })
})

// ══════════════════════════════════════════════════════════════════
// 死区
// ══════════════════════════════════════════════════════════════════

describe('scoreFromCosine：死区来自实测标定', () => {
  test('低于死区记 0', () => {
    assert.equal(scoreFromCosine(0.1, 0.25), 0)
    assert.equal(scoreFromCosine(0.25, 0.25), 0)
  })

  test('高于死区映射到 (0,1]', () => {
    assert.ok(scoreFromCosine(0.5, 0.25) > 0)
    assert.equal(scoreFromCosine(1, 0.25), 1)
  })

  test('非有限值记 0', () => {
    assert.equal(scoreFromCosine(Number.NaN, 0.25), 0)
    assert.equal(scoreFromCosine(Number.POSITIVE_INFINITY, 0.25), 1)
    assert.equal(scoreFromCosine(Number.NEGATIVE_INFINITY, 0.25), 0)
  })

  test('死区越大，同一余弦得分越低', () => {
    assert.ok(scoreFromCosine(0.6, 0.25) > scoreFromCosine(0.6, 0.5))
  })
})

// ══════════════════════════════════════════════════════════════════
// Embedder
// ══════════════════════════════════════════════════════════════════

describe('HashEmbedder：缓存与排序', () => {
  test('tier 标识为 hash（诚实标注它不是模型）', () => {
    assert.equal(new HashEmbedder().tier, 'hash')
  })

  test('缓存命中返回同一个向量对象', () => {
    const embedder = new HashEmbedder()
    const first = embedder.embed('构建用 pnpm')
    const second = embedder.embed('构建用 pnpm')
    assert.equal(first, second)
  })

  test('缓存有上限（内存有界）', () => {
    const embedder = new HashEmbedder({ cacheSize: 2 })
    embedder.embed('a1')
    embedder.embed('b2')
    embedder.embed('c3')
    assert.ok(embedder.cache.size <= 2)
  })

  test('rank 只返回过了死区的文档，并按分降序', () => {
    const embedder = new HashEmbedder()
    const documents = [
      { memory_id: 'm1', text: '构建一律使用 pnpm 而不是 npm' },
      { memory_id: 'm2', text: '构建脚本放在 package.json 里用 pnpm' },
      { memory_id: 'm3', text: '今天天气不错适合出门' },
    ]
    const ranked = embedder.rank('构建用哪个包管理器', documents)
    // 全可能为空（都没过死区）——那是允许的：宁缺毋滥。
    for (let i = 1; i < ranked.length; i += 1) {
      assert.ok(ranked[i - 1].score >= ranked[i].score, 'results must be sorted by score')
    }
    assert.equal(ranked.some((entry) => entry.memory_id === 'm3'), false, 'an unrelated document must not pass the floor')
  })

  test('空查询返回空', () => {
    assert.deepEqual(new HashEmbedder().rank('', [{ memory_id: 'm', text: 'x' }]), [])
  })

  test('rank 给出 1 起的连续名次', () => {
    const embedder = new HashEmbedder()
    const ranked = embedder.rank('构建用 pnpm', [
      { memory_id: 'a', text: '构建用 pnpm' },
      { memory_id: 'b', text: '构建用 pnpm 而不是 npm' },
    ])
    ranked.forEach((entry, index) => assert.equal(entry.rank, index + 1))
  })
})
