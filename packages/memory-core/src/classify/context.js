/**
 * 形式背景（Formal Context）—— FCA 的数学底座。
 *
 * ## 概念
 *
 * 形式背景是一个三元组 `(G, M, I)`：
 * - `G` = 对象集（这里是记忆 id）；
 * - `M` = 属性集（这里是 facets 原子）；
 * - `I ⊆ G × M` = 关联关系（某条记忆有某个原子）。
 *
 * 两个导算子：
 * - `A'` = { m ∈ M | 所有 g ∈ A 都有 (g,m) ∈ I } —— 对象的共同属性；
 * - `B'` = { g ∈ G | 所有 m ∈ B 都有 (g,m) ∈ I } —— 具备这些属性的对象。
 *
 * **概念** = 一对 `(A, B)` 满足 `A' = B` 且 `B' = A`。`A` 叫外延（extent），
 * `B` 叫内涵（intent）。`closure(B) = B''` 是"把 B 补全到不动点"。
 *
 * ## 为什么概念 id 就是 `hash(sorted facets)`
 *
 * 关键性质：一条记忆 `g` 自己贡献的恰好是 `facets(g)`，所以
 * `intent(extent(facets(g))) = facets(g)` —— 对象集在它自己存在之后**已经闭合**。
 * 于是预测一条新记忆的概念 id 不需要改上下文，直接哈希排序后的 facets 即可。
 *
 * 这条性质让"写入前预览概念"成为纯函数，也保证了 α 保结构（验收 A4）：
 * 同样的 facets 集合必然得到同一个概念 id。
 *
 * @module classify/context
 */

import { createHash } from 'node:crypto'

import { isSubset } from './atoms.js'

/**
 * 概念 id —— `hash(sorted facets)` 的短形式。
 *
 * @param {readonly string[]} intent 已排序的内涵。
 * @returns {string}
 */
export function conceptIdOf(intent) {
  const key = [...intent].sort().join('\u0000')
  return `c_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)}`
}

/**
 * 形式背景。
 */
export class FormalContext {
  /**
   * @param {{ memory_id: string, facets: string[] }[]} [observations]
   */
  constructor(observations) {
    /** @type {Map<string, string[]>} 对象 → 属性集（已排序） */
    this.objects = new Map()
    /** @type {Map<string, Set<string>>} 属性 → 对象集 */
    this.attributes = new Map()

    if (Array.isArray(observations)) {
      for (const observation of observations) {
        this.add(observation.memory_id, observation.facets)
      }
    }
  }

  /**
   * 加入/更新一个对象。
   *
   * @param {string} memoryId
   * @param {readonly string[]} facets
   */
  add(memoryId, facets) {
    this.remove(memoryId)
    const atoms = [...new Set(facets)].sort()
    this.objects.set(memoryId, atoms)
    for (const atom of atoms) {
      let bucket = this.attributes.get(atom)
      if (bucket === undefined) {
        bucket = new Set()
        this.attributes.set(atom, bucket)
      }
      bucket.add(memoryId)
    }
  }

  /**
   * 移除一个对象。
   *
   * @param {string} memoryId
   * @returns {boolean} 是否存在（决定调用方要不要重建格）。
   */
  remove(memoryId) {
    const atoms = this.objects.get(memoryId)
    if (atoms === undefined) return false
    for (const atom of atoms) {
      const bucket = this.attributes.get(atom)
      if (bucket === undefined) continue
      bucket.delete(memoryId)
      if (bucket.size === 0) this.attributes.delete(atom)
    }
    this.objects.delete(memoryId)
    return true
  }

  /** 对象数。 */
  size() {
    return this.objects.size
  }

  /**
   * 一个对象的属性集。
   * @param {string} memoryId
   * @returns {string[]}
   */
  obsOf(memoryId) {
    return [...(this.objects.get(memoryId) ?? [])]
  }

  /**
   * 全部属性（升序）。
   * @returns {string[]}
   */
  atoms() {
    return [...this.attributes.keys()].sort()
  }

  /**
   * 属性的出现次数（给词表统计用）。
   * @returns {{ atom: string, count: number }[]}
   */
  atomFrequencies() {
    return this.atoms()
      .map((atom) => ({ atom, count: this.attributes.get(atom)?.size ?? 0 }))
      .sort((a, b) => b.count - a.count || (a.atom < b.atom ? -1 : 1))
  }

  /**
   * 导算子 `B'`：具备**全部** `atoms` 的对象集。
   *
   * @param {readonly string[]} atoms
   * @returns {string[]} 外延（升序）。
   */
  extent(atoms) {
    if (atoms.length === 0) return [...this.objects.keys()].sort()

    // 从最小的属性桶开始求交，交集最快的做法。
    const sorted = [...atoms].sort((a, b) => {
      const sizeA = this.attributes.get(a)?.size ?? 0
      const sizeB = this.attributes.get(b)?.size ?? 0
      return sizeA - sizeB
    })

    let current
    for (const atom of sorted) {
      const bucket = this.attributes.get(atom)
      if (bucket === undefined) return []
      if (current === undefined) {
        current = new Set(bucket)
        continue
      }
      for (const memoryId of current) {
        if (!bucket.has(memoryId)) current.delete(memoryId)
      }
      if (current.size === 0) return []
    }
    return [...(current ?? [])].sort()
  }

  /**
   * 导算子 `A'`：所有对象的共同属性。
   *
   * @param {readonly string[]} memoryIds
   * @returns {string[]} 内涵（升序）。
   */
  intent(memoryIds) {
    if (memoryIds.length === 0) return this.atoms()
    let result
    for (const memoryId of memoryIds) {
      const atoms = this.objects.get(memoryId)
      if (atoms === undefined) return []
      if (result === undefined) {
        result = new Set(atoms)
        continue
      }
      for (const atom of result) {
        if (!atoms.includes(atom)) result.delete(atom)
      }
      if (result.size === 0) return []
    }
    return [...(result ?? [])].sort()
  }

  /**
   * 闭包 `B''`：把属性集补全到不动点。
   *
   * **幂等**（验收 A1）：`closure(closure(B)) === closure(B)`。
   * 因为 `B'''' = B''` 是 Galois 连接的基本性质。
   *
   * @param {readonly string[]} atoms
   * @returns {string[]} 闭合后的内涵（升序）。
   */
  closure(atoms) {
    const extent = this.extent(atoms)
    // 无支持：没有任何对象同时具备这些属性 → 不构成概念（验收 A8）。
    if (extent.length === 0) return []
    return this.intent(extent)
  }

  /**
   * 一个对象所属的概念。
   *
   * 因为对象自己贡献 facets，所以 `intent(extent(facets)) = facets`，
   * 这里直接返回自身即可（见模块头）。但外部可能传入未经排序的 facets，
   * 所以仍走一次规范化。
   *
   * @param {string} memoryId
   * @returns {{ id: string, intent: string[] } | undefined}
   */
  conceptOf(memoryId) {
    const atoms = this.objects.get(memoryId)
    if (atoms === undefined || atoms.length === 0) return undefined
    return { id: conceptIdOf(atoms), intent: [...atoms] }
  }

  /**
   * 判断 `a` 是否为 `b` 的属性子集（供格覆盖关系用）。
   * @param {readonly string[]} a
   * @param {readonly string[]} b
   * @returns {boolean}
   */
  isSubset(a, b) {
    return isSubset(a, b)
  }
}
