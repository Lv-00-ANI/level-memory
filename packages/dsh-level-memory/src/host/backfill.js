/**
 * 向量自动补嵌。
 *
 * ## 问题
 *
 * 开启向量档之后，**已经在库里的记忆没有向量**。它们不会被语义精排捞到，
 * 只会以"缺向量"的身份排在候选尾部——比完全没有向量档更让人困惑：
 * 用户以为语义召回在工作，实际上大部分历史记忆根本没被索引。
 *
 * 补嵌不能阻塞前台：一条记忆的嵌入是一次模型/HTTP 调用，一批几十条就是
 * 几十次。所以它是**后台分批**的活。
 *
 * ## 三条设计约束
 *
 * ### 1. 每轮最多一批
 *
 * 一批默认 32 条。这给了确定的成本上界：每轮最多一次嵌入请求。补完 1000
 * 条记忆大约需要 31 轮——慢，但可预测，而且不打扰用户。
 *
 * ### 2. 失败即停这一轮，不重试
 *
 * 嵌入失败通常是端点问题（key 过期、网络断、模型下线）。同一轮内重试只会
 * 把一次失败放大成 N 次失败。下一轮再试即可。
 *
 * ### 3. 只在向量档真在工作时才跑
 *
 * 档位是 `fts` 时完全不动——没有索引可写，做了也是白做。
 *
 * ## 为什么按 `rev DESC` 取待补嵌的
 *
 * 新的记忆更可能被用到（recency 衰减）。先把最新的 32 条索引好，语义召回
 * 立刻就有价值；旧记忆慢慢补。
 *
 * @module
 */

/** 默认每批多少条。 */
export const DEFAULT_BATCH_SIZE = 32

/**
 * 补嵌调度器。
 */
export class BackfillScheduler {
  /**
   * @param {object} options
   * @param {number} [options.batchSize]
   */
  constructor(options = {}) {
    this.batchSize = Number.isFinite(options.batchSize) ? Number(options.batchSize) : DEFAULT_BATCH_SIZE
    /** @type {number} 累计成功嵌入的条数。 */
    this.embedded = 0
    /** @type {number} 累计失败的批次数。 */
    this.failedBatches = 0
    /** @type {string | null} 最近一次失败原因。 */
    this.lastError = null
    /** @type {boolean} 是否还有待补嵌（用于诊断与早停）。 */
    this.pending = false
    /** @type {number} 跑过的批次数。 */
    this.batches = 0
  }

  /**
   * 跑一批补嵌。
   *
   * @param {object} input
   * @param {any} input.index `VectorIndex` 实例。
   * @param {any} input.store 存储（用来取正文）。
   * @param {any} input.embedder 嵌入器：`{ embed(texts, purpose) }`。
   * @returns {Promise<{ embedded: number, remaining: boolean, reason?: string }>}
   */
  async runBatch(input) {
    const { index, store, embedder } = input
    if (index === null || store === null || embedder === null) {
      return { embedded: 0, remaining: false, reason: 'vector tier is not active' }
    }

    let missing
    try {
      missing = index.listMissing(this.batchSize)
    } catch (error) {
      return { embedded: 0, remaining: false, reason: `cannot list missing vectors: ${this.#message(error)}` }
    }
    if (missing.length === 0) {
      this.pending = false
      return { embedded: 0, remaining: false }
    }

    // 取正文。读不到的记忆跳过——不因为一条坏数据卡住整批。
    /** @type {{ addr: string, body: string }[]} */
    const batch = []
    for (const addr of missing) {
      try {
        const hit = store.getByAddr(addr)
        if (hit === undefined) continue
        const body = String(hit.body ?? '')
        if (body.length === 0) continue
        batch.push({ addr, body })
      } catch {
        // 单条读取失败不影响其余。
      }
    }
    if (batch.length === 0) {
      this.pending = false
      return { embedded: 0, remaining: false, reason: 'no readable memories in this batch' }
    }

    this.batches += 1
    let vectors
    try {
      // 文档用途：不加查询前缀。
      vectors = await embedder.embed(
        batch.map((entry) => entry.body),
        'document',
      )
    } catch (error) {
      this.failedBatches += 1
      this.lastError = this.#message(error)
      this.pending = true
      // **不重试**：失败通常是端点问题，同轮重试只会放大成 N 次失败。
      return { embedded: 0, remaining: true, reason: `embedding failed: ${this.lastError}` }
    }

    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      this.failedBatches += 1
      this.lastError = `embedding returned ${Array.isArray(vectors) ? vectors.length : typeof vectors} vector(s) for ${batch.length} input(s)`
      this.pending = true
      return { embedded: 0, remaining: true, reason: this.lastError }
    }

    let written = 0
    for (const [indexInBatch, entry] of batch.entries()) {
      const vector = vectors[indexInBatch]
      if (vector === undefined || vector.length === 0) continue
      try {
        index.put(entry.addr, vector)
        written += 1
      } catch (error) {
        this.lastError = this.#message(error)
      }
    }
    this.embedded += written
    this.pending = missing.length >= this.batchSize
    return { embedded: written, remaining: this.pending }
  }

  /**
   * 取错误信息。
   * @param {unknown} error
   * @returns {string}
   */
  #message(error) {
    return error instanceof Error ? error.message : String(error)
  }

  /** 诊断信息。 */
  describe() {
    return {
      embedded: this.embedded,
      batches: this.batches,
      failedBatches: this.failedBatches,
      batchSize: this.batchSize,
      pending: this.pending,
      ...(this.lastError === null ? {} : { lastError: this.lastError }),
      note: 'backfill runs at most one batch per turn so the cost per turn is bounded',
    }
  }
}
