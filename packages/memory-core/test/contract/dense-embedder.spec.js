/**
 * 稠密向量适配（`R-VEC-01` 的落地）。
 *
 * ## 为什么这不是"顺手加个工具函数"
 *
 * `R-VEC-01` 原本的判断是「特征哈希冒充语义召回 —— 不做，接入真模型时再说」。
 * F 阶段把插槽做通了（`new MemoryService({ embedder })`），于是那个触发条件
 * **已经到达**。但它还差一步：真模型返回的是**稠密**数组，而 core 的契约是
 * **稀疏** `Map`。
 *
 * 缺这一步，"可插拔"就只是"理论上可插拔" —— 使用者得自己写转换，
 * 而转换里有两个容易错的点（丢零、丢 NaN）。
 *
 * ## 这里钉住什么
 *
 * | 判据 | 为什么要紧 |
 * |---|---|
 * | 零被丢掉 | 1536 维里通常只有几十个非零；留着它们让每次比较白搬 20 倍数据 |
 * | NaN / Infinity 被丢掉 | 模型偶尔吐 NaN，留着会让余弦变 NaN，**静默污染整批排序** |
 * | 稀疏与稠密的余弦结果相同 | 换适配不能改变语义 |
 * | 走完整召回路径可用 | 只测转换函数不算"接上了" |
 *
 * @module test/contract/dense-embedder.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import { createDenseEmbedder, denseToSparse } from '../../src/retrieve/dense.js'
import { cosine } from '../../src/retrieve/vector.js'

/** @type {string} */
let home

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

describe('denseToSparse', () => {
  test('零被丢掉（稀疏化才有意义）', () => {
    const sparse = denseToSparse([0, 0.5, 0, 0, -2, 0])
    assert.deepEqual([...sparse.entries()], [
      [1, 0.5],
      [4, -2],
    ])
    assert.equal(sparse.size, 2)
  })

  test('NaN 与 Infinity 被丢掉（否则余弦会变 NaN）', () => {
    const sparse = denseToSparse([1, Number.NaN, 2, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    assert.deepEqual([...sparse.entries()], [[0, 1], [2, 2]])
  })

  test('全零 -> 空 Map（调用方据此当作"没有向量"）', () => {
    assert.equal(denseToSparse([0, 0, 0]).size, 0)
  })

  test('接受 Float32Array / Float64Array（模型的典型返回）', () => {
    assert.deepEqual([...denseToSparse(new Float32Array([1, 0, 2])).entries()], [[0, 1], [2, 2]])
    assert.deepEqual([...denseToSparse(new Float64Array([0, 3])).entries()], [[1, 3]])
  })

  test('非序列输入 -> TypeError（不静默返回空）', () => {
    for (const bad of [null, undefined, 42, {}, 'text']) {
      assert.throws(() => denseToSparse(/** @type {any} */ (bad)), TypeError, `should reject ${String(bad)}`)
    }
  })

  test('**记住下标**（维度位置不能因为丢零而错位）', () => {
    const sparse = denseToSparse([0, 0, 0, 7])
    assert.deepEqual([...sparse.keys()], [3], 'the surviving value must keep its original index')
  })
})

describe('稀疏与稠密的余弦一致（换适配不改变语义）', () => {
  test('同一对向量的余弦相同', () => {
    const a = [0.1, 0, 0.9, 0, 0, 0.3]
    const b = [0.2, 0, 0.4, 0.8, 0, 0.1]
    const sparseCosine = cosine(denseToSparse(a), denseToSparse(b))

    // 手算稠密余弦作为对照。
    let dot = 0
    let na = 0
    let nb = 0
    for (let index = 0; index < a.length; index += 1) {
      dot += a[index] * b[index]
      na += a[index] * a[index]
      nb += b[index] * b[index]
    }
    const denseCosine = dot / (Math.sqrt(na) * Math.sqrt(nb))

    assert.ok(Math.abs(sparseCosine - denseCosine) < 1e-12, `${sparseCosine} vs ${denseCosine}`)
  })
})

describe('createDenseEmbedder', () => {
  test('包一层就能当 embedder 用，tier 可标注', () => {
    const embedder = createDenseEmbedder(() => [1, 0, 2], { tier: 'my-model' })
    assert.equal(embedder.tier, 'my-model')
    assert.deepEqual([...embedder.embed('随便').entries()], [[0, 1], [2, 2]])
  })

  test('默认 tier 是 dense（读数里能区分出不是 hash）', () => {
    assert.equal(createDenseEmbedder(() => [1]).tier, 'dense')
  })

  test('不是函数 -> TypeError', () => {
    assert.throws(() => createDenseEmbedder(/** @type {any} */ (null)), TypeError)
  })
})

describe('走完整召回路径（只测转换函数不算"接上了"）', () => {
  test('注入稠密 embedder 后，同义说法能通过向量通道命中', () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-dense-'))
    // 一个"手写的语义模型"：把词映射到固定维度。它能证明插槽通了，
    // 不假装是语义模型 —— 真模型由使用者提供。
    const BUCKETS = [
      ['构建', 'build', '编译'],
      ['测试', 'test', '验证'],
    ]
    const dimensionOf = new Map()
    BUCKETS.forEach((words, index) => {
      for (const word of words) dimensionOf.set(word, index)
    })
    const DIM = 8
    /** @type {(text: string) => number[]} */
    const fakeModel = (text) => {
      const dense = new Array(DIM).fill(0)
      const haystack = String(text).toLowerCase()
      for (const [word, dimension] of dimensionOf) {
        if (haystack.includes(word)) dense[dimension] += 1
      }
      return dense
    }

    const service = new MemoryService({
      home,
      now: () => '2026-10-28T00:00:00.000Z',
      embedder: createDenseEmbedder(fakeModel, { tier: 'fake-semantic' }),
    })
    try {
      service.write({ body: 'build 工具选 pnpm', kind: 'fact', scope: 'global', bypassGate: true })

      // 词面通道命不中（"构建"没出现过）。
      const lexicalOnly = service.recall({ query: '构建', scopes: [{ scope: 'global', scope_key: '' }], k: 8 })
      assert.equal(lexicalOnly.candidates.length, 0)

      // 开向量通道就命中了 —— 而且走的是 denseToSparse 之后的稀疏余弦。
      const withVector = service.recall({
        query: '构建',
        scopes: [{ scope: 'global', scope_key: '' }],
        k: 8,
        vectorEnabled: true,
      })
      assert.ok(withVector.channels.includes('vector'), `channels: ${JSON.stringify(withVector.channels)}`)
      assert.equal(withVector.candidates.length, 1)
      assert.equal(service.embedder?.tier, 'fake-semantic')
    } finally {
      service.close?.()
    }
  })
})
