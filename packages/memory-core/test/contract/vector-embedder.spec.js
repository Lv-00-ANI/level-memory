/**
 * 向量通道的可插拔（U-CAP-02）。
 *
 * ## 修的是「文档承诺了但实现做不到」
 *
 * 源码注释原来写着：
 *
 * > 保留是因为它给将来的真向量留好了接口（**换掉 `#embedder()` 即可**）
 *
 * 但 `#embedder()` 是**私有方法**，内部直接 `new HashEmbedder(...)` ——
 * 不编辑源码就换不了。也就是说"可插拔"只存在于注释里。
 *
 * 现在：`new MemoryService({ embedder })`。契约只有一个方法
 * `embed(text) -> Map<维度下标, 权重>`，排序与打分由 `rankWith` 统一负责。
 * 换模型只换"文本怎么变成向量"，不换"向量怎么比较"——后者换一次就会让
 * 所有阈值失去标定意义。
 *
 * ## 为什么测试里要给一个假 embedder
 *
 * 特征哈希只测词元分布，同义词是完全不相关的向量，所以它证明不了"插槽能用"。
 * 这里给一个**手写的近义 embedder**：它把词映射到少数几个维度，于是
 * 「构建」与「build」落在同一个维度上。这样能验证两件真事：
 *
 * 1. 注入的 embedder 真的被用上了（读数不一样）
 * 2. 注入之后 `vectorEnabled` 仍然独立控制开关（两个旋钮，不是一件事）
 *
 * @module test/contract/vector-embedder.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import { HashEmbedder, rankWith } from '../../src/retrieve/vector.js'

/** @type {string} */
let home

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 手写的近义 embedder：只认几组等价说法，落到固定维度。
 *
 * 用途很明确 —— **证明插槽接得通**，不假装它是语义模型。
 *
 * @returns {{ embed: (text: string) => Map<number, number>, tier: string }}
 */
function makeSynonymEmbedder() {
  /** 词 → 维度。同一组里的词共享维度。 */
  const BUCKETS = [
    ['构建', 'build', '编译'],
    ['测试', 'test', '验证'],
    ['日志', 'log', '提交'],
  ]
  /** @type {Map<string, number>} */
  const dimensionOf = new Map()
  BUCKETS.forEach((words, index) => {
    for (const word of words) dimensionOf.set(word, index)
  })

  return {
    tier: 'synonym-mock',
    embed(text) {
      /** @type {Map<number, number>} */
      const vector = new Map()
      const haystack = String(text).toLowerCase()
      for (const [word, dimension] of dimensionOf) {
        if (!haystack.includes(word)) continue
        vector.set(dimension, (vector.get(dimension) ?? 0) + 1)
      }
      return vector
    },
  }
}

/**
 * 建一个注入了 embedder 的服务。
 *
 * @param {object} [options]
 * @returns {MemoryService}
 */
function makeService(options = {}) {
  home = mkdtempSync(join(tmpdir(), 'dsh-vec-'))
  return new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z', ...options })
}

/** 写一条记忆。 */
function write(service, body) {
  return service.write({ body, kind: 'fact', scope: 'global', bypassGate: true }).memory_id
}

/** 召回（可开向量通道）。 */
function recall(service, query, extra = {}) {
  return service.recall({
    query,
    scopes: [{ scope: 'global', scope_key: '' }],
    k: 8,
    ...extra,
  })
}

describe('rankWith：打分与排序只有一份', () => {
  test('任意 embedder 都能排序', () => {
    const embedder = makeSynonymEmbedder()
    const documents = [
      { memory_id: 'm1', text: 'build 的事情' },
      { memory_id: 'm2', text: '完全无关的内容' },
    ]
    const ranked = rankWith(embedder, '构建', documents)
    assert.equal(ranked.length, 1, 'only the synonym match should clear the floor')
    assert.equal(ranked[0].memory_id, 'm1')
    assert.equal(ranked[0].rank, 1)
  })

  test('空向量查询返回空（不抛）', () => {
    const embedder = makeSynonymEmbedder()
    assert.deepEqual(rankWith(embedder, 'zzz', [{ memory_id: 'm1', text: 'x' }]), [])
  })

  test('内置 HashEmbedder 走的是同一条路径', () => {
    const hash = new HashEmbedder()
    const documents = [{ memory_id: 'm1', text: '构建一律使用 pnpm' }]
    const viaMethod = hash.rank('构建', documents)
    const viaFunction = rankWith(hash, '构建', documents, hash.floor)
    assert.deepEqual(viaMethod, viaFunction, 'the method must be a thin delegate, not a second implementation')
  })
})

describe('注入的 embedder 真的被用上', () => {
  test('近义 embedder 让同义说法命中（词面通道命中不了）', () => {
    const service = makeService({ embedder: makeSynonymEmbedder() })
    try {
      write(service, 'build 工具选 pnpm')

      // 词面通道：查询「构建」在工作区里没有出现，命不中。
      const lexicalOnly = recall(service, '构建')
      assert.equal(lexicalOnly.candidates.length, 0, 'sanity: the words do not overlap')

      // 开向量通道：注入的 embedder 把「构建」与「build」映射到同一维度。
      const withVector = recall(service, '构建', { vectorEnabled: true })
      assert.ok(withVector.channels.includes('vector'), `channels should include vector: ${JSON.stringify(withVector.channels)}`)
      assert.equal(withVector.candidates.length, 1)
    } finally {
      service.close?.()
    }
  })

  test('`vectorEnabled` 与 `embedder` 是**两个**旋钮', () => {
    const service = makeService({ embedder: makeSynonymEmbedder() })
    try {
      write(service, 'build 工具选 pnpm')
      // 注入了 embedder，但通道默认仍然关闭。
      assert.equal(recall(service, '构建').channels.includes('vector'), false)
      assert.equal(recall(service, '构建', { vectorEnabled: true }).channels.includes('vector'), true)
    } finally {
      service.close?.()
    }
  })

  test('不注入时回退到特征哈希（默认行为不变）', () => {
    const service = makeService()
    try {
      write(service, '构建一律使用 pnpm')
      assert.ok(service.embedder === undefined, 'lazy: nothing built until the channel is used')
      const result = recall(service, '构建', { vectorEnabled: true })
      assert.ok(result.channels.includes('vector'))
      assert.equal(service.embedder?.tier, 'hash', 'the default must still be the feature-hash embedder')
    } finally {
      service.close?.()
    }
  })

  test('注入的对象只实现 embed() 也能用（适配层补上 rank）', () => {
    const bare = { embed: makeSynonymEmbedder().embed }
    const service = makeService({ embedder: bare })
    try {
      write(service, 'build 工具选 pnpm')
      const result = recall(service, '构建', { vectorEnabled: true })
      assert.ok(result.channels.includes('vector'))
      assert.equal(result.candidates.length, 1)
      assert.equal(service.embedder?.tier, 'injected', 'tier must be labelled so readings stay honest')
    } finally {
      service.close?.()
    }
  })

  test('注入的 embedder 抛错时不炸（向量通道是增强，不是依赖）', () => {
    const service = makeService({
      embedder: {
        embed() {
          throw new Error('model offline')
        },
      },
    })
    try {
      write(service, '构建一律使用 pnpm')
      // 词面通道仍应工作；向量通道失败不该让召回整体失败。
      assert.doesNotThrow(() => recall(service, '构建', { vectorEnabled: true }))
    } finally {
      service.close?.()
    }
  })
})
