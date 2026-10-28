/**
 * 向量通道 —— feature hashing 的相似度。
 *
 * ## 先说清楚它不是什么
 *
 * 这**不是**语义向量。真正的语义召回需要神经网络模型（embedding），
 * 那要下载权重、要推理运行时，与"零运行时依赖"（设计 C2）直接冲突。
 *
 * 这里实现的是 **feature hashing（哈希技巧 / 随机投影）**：
 * 把词元（bigram + 英文词）哈希到固定维度的桶里，累加计数，再归一化。
 * 两段文本的余弦相似度反映的是**词元分布的相似程度**。
 *
 * ## 那它比 lexical 通道强在哪
 *
 * 纯词面匹配（BM25）只回答"这个查询里的词在不在文档里"。它有两个短板，
 * 哈希向量能补上一部分：
 *
 * 1. **部分词重叠**：查询"构建脚本配置"与文档"构建脚本放在 package.json 里"
 *    只共享两个词元，BM25 的分数会被长度惩罚压低；归一化的余弦对
 *    "共享比例"更宽容。
 * 2. **文档长度差异**：余弦按向量模长归一，长文档不会因为"分母大"被系统性压分。
 *
 * 所以它的定位是：**在词元层面做一次更平滑的相似度估计**。
 * 对同义改写（"装依赖" vs "安装包"）**无效**——那需要真正的语义模型。
 *
 * 有测试专门钉住这条边界：同义改写在向量通道上**不应该**被误认为高相似。
 *
 * ## 接入方式（U-CAP-02 已解决"换不掉"的问题）
 *
 * 默认的 `HashEmbedder` 只是**特征哈希**，不是语义模型，而且实测无增益：
 * 英文 91.7%/91.7%，中文修复后也 91.7%。接入真语义模型时换掉 
 * `#embedder()` 即可，下游一行不用改。见 docs/未完成清单.md。
 *
 * ## 为什么仍然值得有
 *
 * 1. 它是**可重建**的：不依赖任何外部模型文件，索引删了能重算；
 * 2. 它给 RRF 提供了第三个**独立口径**（词元分布 vs BM25 的词频饱和 vs 概念的偏序），
 *    多口径融合比单口径稳；
 * 3. 它为将来的真向量留好了接口：`embedText` 换成模型推理即可，
 *    下游（索引入库、召回、融合）一行不用改。
 *
 * @module retrieve/vector
 */

import { createHash } from 'node:crypto'

import { tokenize } from '../index/sqlite.js'

/** 默认维度。 */
export const DEFAULT_DIM = 256

/**
 * 把文本编码成稀疏向量（`桶下标 → 权重`）。
 *
 * 权重约定：
 * - 词元出现次数开方（`sqrt(tf)`）而不是原值 —— 抑制高频词元的支配；
 * - 每个词元的桶位置由哈希定，符号也由哈希的一个比特决定
 *   （这是 feature hashing 的标准做法：随机符号让无偏估计成立，
 *   否则所有词元都往正方向累加会让任意两条文本都"相似"）。
 *
 * @param {string} text
 * @param {number} [dim]
 * @returns {Map<number, number>}
 */
export function encodeSparse(text, dim = DEFAULT_DIM) {
  /** @type {Map<string, number>} */
  const counts = new Map()
  for (const token of tokenize(text)) {
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }

  /** @type {Map<number, number>} */
  const vector = new Map()
  for (const [token, count] of counts) {
    const digest = createHash('sha256').update(token, 'utf8').digest()
    const bucket = digest.readUInt32BE(0) % dim
    // 用第 4 字节的最低位决定符号，与桶位置独立。
    const sign = (digest[4] & 1) === 1 ? 1 : -1
    const weight = Math.sqrt(count) * sign
    vector.set(bucket, (vector.get(bucket) ?? 0) + weight)
  }
  return vector
}

/**
 * 稀疏向量的 L2 模长。
 *
 * @param {Map<number, number>} vector
 * @returns {number}
 */
export function norm(vector) {
  let sum = 0
  for (const value of vector.values()) sum += value * value
  return Math.sqrt(sum)
}

/**
 * 两个稀疏向量的余弦相似度。
 *
 * 只遍历较小的那个，复杂度 `O(min(|a|,|b|))`。
 *
 * @param {Map<number, number>} a
 * @param {Map<number, number>} b
 * @returns {number} `-1..1`；任一为空时 `0`。
 */
export function cosine(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let dot = 0
  for (const [bucket, value] of small) {
    const other = large.get(bucket)
    if (other === undefined) continue
    dot += value * other
  }
  const denom = norm(a) * norm(b)
  if (denom === 0) return 0
  return dot / denom
}

/**
 * 把特征哈希的余弦映射成"是否够近"的可用分数。
 *
 * 为什么需要映射：随机投影的余弦在**无关文本**上期望为 0，
 * 但方差不为 0——两个完全无关的短文本也可能偶然得到 0.2~0.3。
 * 直接把 `max(0, cosine)` 当分数会让噪声混进 RRF。
 *
 * ## 死区来自实测，不是拍脑袋
 *
 * 在 `eval/recall-zh-24-v0`（24 题 × 24 条文档 = 576 对）上测得的分布：
 *
 * | 分布 | min | p50 | p90 | p99 | max |
 * |---|---|---|---|---|---|
 * | 正确文档 | 0.000 | **0.229** | 0.393 | 0.510 | 0.510 |
 * | 无关文档 | -0.261 | 0.000 | 0.101 | **0.215** | 0.285 |
 *
 * **正确文档的中位数（0.229）只比无关文档的 p99（0.215）高 0.014**——
 * 两条分布几乎重叠。这说明特征哈希在这个规模上**区分度很弱**。
 *
 * 死区取 **0.25**：高于无关文档 p99（0.215），能挡掉绝大部分偶然相似，
 * 同时保留正确文档里偏上的那一半。取更低会把噪声放进来，取更高则几乎选不出东西。
 *
 * ## 这个数字的含义
 *
 * 它**不是**"效果好"的证据，恰恰是"效果有限"的证据。详见模块头的说明。
 *
 * @param {number} value 余弦值。
 * @param {number} [floor]
 * @returns {number} `0..1`
 */
export function scoreFromCosine(value, floor = 0.25) {
  // 与 `contract/types.js` 的 `clamp01` 保持**同一套边界语义**：
  // `NaN` → 0（算不出来按最低分）、`+Infinity` → 1（有效的大小关系）、
  // `-Infinity` → 0。同一语义在两处用不同规则，迟早会出矛盾——
  // 之前 `clamp01(Infinity)` 被压成 0 就是个真 bug。
  if (Number.isNaN(value)) return 0
  if (value === Number.POSITIVE_INFINITY) return 1
  if (value === Number.NEGATIVE_INFINITY) return 0
  if (value <= floor) return 0
  // 把 [floor, 1] 线性映射到 (0, 1]，保证"刚过死区"也是正分。
  return Math.min(1, (value - floor) / (1 - floor))
}

/**
 * 一个可复用 Embedder —— 缓存已算过的文本向量。
 *
 * 缓存键用文本本身（哈希后）：同样内容只编码一次。
 * 缓存上限防止长会话把内存吃满。
 */
export class HashEmbedder {
  /**
   * @param {object} [options]
   * @param {number} [options.dim]
   * @param {number} [options.floor]
   * @param {number} [options.cacheSize]
   */
  constructor(options = {}) {
    /** @type {number} */
    this.dim = options.dim ?? DEFAULT_DIM
    /** @type {number} */
    this.floor = options.floor ?? 0.25
    /** @type {number} */
    this.cacheSize = options.cacheSize ?? 5000
    /** @type {Map<string, Map<number, number>>} */
    this.cache = new Map()
    /** @type {string} 标识，进检索结果与审计。 */
    this.tier = 'hash'
  }

  /**
   * 文本 → 稀疏向量（带缓存）。
   *
   * @param {string} text
   * @returns {Map<number, number>}
   */
  embed(text) {
    const key = createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 32)
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached

    const vector = encodeSparse(text, this.dim)
    if (this.cache.size >= this.cacheSize) {
      // 简单的 FIFO 淘汰：不追求 LRU 的最优命中率，只求内存有界。
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, vector)
    return vector
  }

  /**
   * 查询与一组文档的相似度，返回按分排序的结果。
   *
   * 只是 `rankWith` 的薄委托 —— 排序逻辑只有一份，外部 embedder 与
   * 内置的走同一套打分，不会出现"换了模型分数尺度就不一样"的问题。
   *
   * @param {string} query
   * @param {readonly { memory_id: string, text: string }[]} documents
   * @returns {{ memory_id: string, rank: number, cosine: number, score: number }[]}
   */
  rank(query, documents) {
    return rankWith(this, query, documents, this.floor)
  }
}

/**
 * 用**任意** embedder 排序（U-CAP-02 的可插拔落点）。
 *
 * ## 外部 embedder 只需要实现一个方法
 *
 * ```js
 * { embed(text) { return new Map([[0, 1.0], [7, 0.5]]) } }
 * ```
 *
 * 返回**稀疏**向量（`Map<维度下标, 权重>`）。用 `Map` 而不是 `Float64Array`
 * 不是随意选择：真向量模型动辄 768/1536 维而大部分为 0，稠密数组在
 * 本项目的场景（逐条比对几百条记忆）里会白白搬运大量零。真模型若只给
 * 稠密数组，调用方自己过滤掉 0 再转 `Map` 即可 —— 这一步放在适配器里，
 * 不污染这里的实现。
 *
 * ## 为什么把排序抽出来
 *
 * 原先排序逻辑长在 `HashEmbedder.rank()` 里，于是一个外部 embedder 光有
 * `embed()` 还不够 —— 它得**重新实现一遍排序与阈值**。那既容易写错
 * （分数尺度不一致），也让"可插拔"变成"可替换整个类"。
 *
 * 抽成自由函数之后，契约缩到 `embed()` 一个方法，打分与排序由这里统一
 * 负责：换了模型只换"如何把文本变成向量"，不换"如何比较向量"。
 *
 * @param {{ embed: (text: string) => Map<number, number> }} embedder
 * @param {string} query
 * @param {readonly { memory_id: string, text: string }[]} documents
 * @param {number} [floor] 余弦死区：低于它的直接不算命中。
 * @returns {{ memory_id: string, rank: number, cosine: number, score: number }[]}
 */
export function rankWith(embedder, query, documents, floor = 0.25) {
  const queryVector = embedder.embed(query)
  if (queryVector === undefined || queryVector.size === 0) return []

  /** @type {{ memory_id: string, cosine: number, score: number }[]} */
  const scored = []
  for (const document of documents) {
    const value = cosine(queryVector, embedder.embed(document.text))
    const score = scoreFromCosine(value, floor)
    if (score <= 0) continue
    scored.push({ memory_id: document.memory_id, cosine: value, score })
  }

  scored.sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : a.memory_id < b.memory_id ? -1 : 1))
  return scored.map((entry, index) => ({ ...entry, rank: index + 1 }))
}
