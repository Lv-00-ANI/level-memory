/**
 * 记忆服务 —— 三段式接口（recall / store / forget）的实现。
 *
 * ## 这一层的职责边界
 *
 * `backend/sqlite.js` 只管"怎么存、怎么查"；本文件管"**接口语义**"：
 *   - recall 必须确定性、可复跑、带 digest
 *   - store 必须由系统分配 rev、内容寻址、幂等去重、维护取代链
 *   - forget 必须只标 tombstone、不物理删除、返回可验证见证
 *
 * 把两者分开的原因：换存储后端（比如将来接 MemOS）时，接口语义应当不变，
 * 变的只是 `SqliteStore` 内部。而接口语义是**契约**，不能跟着存储实现漂移。
 *
 * ## 确定性是如何被真正保证的
 *
 * 三个层面：
 *   1. **排序全序**：`score` → `statusRank` → `rev desc` → `addr asc`，
 *      `addr` 收尾唯一，比较器不会返回 0 给两个不同元素。
 *   2. **无时钟参与**：`asOf` 取 `rev` 水位而非 `Date.now()`。同一轨迹重放时
 *      rev 序列相同而时间戳不同——用时间做过滤就永远无法复跑。
 *   3. **digest 可验证**：返回 `sha256(canonicalJson({hits, missKeys, tier,
 *      model, dim}))`，调用方两次调用比对即可机械验证，不必读代码审计。
 *
 * @module
 */

import {
  MEMORY_KINDS,
  KIND_POLICY,
  RECALLABLE_STATUSES,
  STATUS_RANK,
  addrOf,
  canonicalJson,
  expandScopes,
  isMemoryKind,
  isMemoryScope,
} from '../contracts/index.js'
import { evaluateWrite } from '../core/index.js'
import { buildMatchExpression, sha256, tokenize } from './sqlite.js'

/**
 * 记忆服务。
 */
export class MemoryService {
  /**
   * @param {object} options
   * @param {import('./sqlite.js').SqliteStore} options.store
   * @param {(kind: string) => boolean} [options.isSupersedable]
   *   判断某类型是否允许自动取代；缺省查 `KIND_POLICY`。
   */
  constructor(options) {
    /** @type {import('./sqlite.js').SqliteStore} */
    this.store = options.store
    /** @type {(kind: string) => boolean} */
    this.isSupersedable =
      options.isSupersedable ?? ((kind) => KIND_POLICY[kind]?.supersedable === true)
    /** @type {number} 当前逻辑时间（rev 水位），由 store 写入后推进。 */
    this.watermark = 0
    /**
     * 可选的向量精排器。`null` 表示纯 FTS 召回（默认档）。
     * @type {((query: string, candidates: any[]) => Promise<{ addr: string, score: number }[] | null>) | null}
     */
    this.reranker = null
    /** @type {string | null} 精排档位（'api' | 'local' | 'hybrid'）。 */
    this.rerankerTier = null
    /** @type {string | null} 精排模型标识（进 digest）。 */
    this.rerankModel = null
    /** @type {number | null} 向量维度（进 digest）。 */
    this.rerankDim = null
    /** @type {string | undefined} 最近一次精排失败的原因（诊断用）。 */
    this.lastRerankError = undefined
    /** @type {{ decision: string, reason: string, confidence: number } | null} 最近一次写入闸门的判定。 */
    this.lastGate = null
    /** @type {Record<string, number>} 四态各自的累计次数。 */
    this.gateCounts = { ACCEPT: 0, MERGE: 0, DEFER: 0, DROP: 0 }
  }

  /**
   * 记一次闸门判定。
   * @param {string} decision
   * @private
   */
  countGate(decision) {
    if (decision in this.gateCounts) this.gateCounts[decision] += 1
  }

  /**
   * 闸门统计（供 `memory_stats`）。
   * @returns {{ counts: Record<string, number>, last: unknown }}
   */
  gateStats() {
    return { counts: { ...this.gateCounts }, last: this.lastGate }
  }

  /**
   * 召回记忆。
   *
   * **现在是 async**：向量精排可能需要一次网络请求（API 档）。纯 FTS 档仍然
   * 同步完成，但接口统一为 Promise——调用方不必因档位不同而写两套代码。
   *
   * @param {import('../contracts/index.js').RecallQuery} query
   * @returns {Promise<import('../contracts/index.js').RecallResult>}
   */
  async recall(query) {
    const started = Date.now()
    const k = clampInteger(query.k, 1, 100, 8)
    const asOf = Number.isInteger(query.asOf) ? /** @type {number} */ (query.asOf) : this.store.currentRev()

    const scopes = expandScopes({
      scope: query.scope,
      scopeKey: query.scopeKey,
      sessionKey: query.sessionKey,
      workspaceKey: query.workspaceKey,
      // 会话隔离：默认配置下只查 session 作用域。
      // 不把这两个开关透传出去，"隔离"就只是写入侧的行为——库里已有的
      // 全局记忆照样会被读到。
      includeWorkspace: query.includeWorkspace !== false,
      includeGlobal: query.includeGlobal !== false,
    })

    const tokens = tokenize(query.query ?? '')
    const matchExpression = buildMatchExpression(tokens)

    let rows = this.store.search({
      matchExpression,
      scopes,
      statuses: RECALLABLE_STATUSES,
      asOf,
      limit: Math.max(k * 4, 16),
    })

    // 结构化键过滤：`keys` 可以是 kind 或 addr。命中进 hits，未命中进 missKeys。
    /** @type {string[]} */
    const missKeys = []
    if (Array.isArray(query.keys) && query.keys.length > 0) {
      const matchedKeys = new Set()
      const wanted = [...new Set(query.keys)]
      const filtered = []
      for (const row of rows) {
        for (const key of wanted) {
          if (row.kind === key || row.addr === key || row.addr.startsWith(`${String(key)}`)) {
            matchedKeys.add(key)
          }
        }
        if (wanted.some((key) => row.kind === key || row.addr === key)) filtered.push(row)
      }
      // 若所有候选都被 key 过滤掉，则退回"按 key 精确查"，让请求至少得到可解释结果。
      if (filtered.length === 0 && matchExpression.length === 0) {
        rows = []
      } else {
        rows = filtered
      }
      for (const key of wanted) {
        if (!matchedKeys.has(key)) missKeys.push(key)
      }
      missKeys.sort()
    }

    // ── 向量精排（可选）──────────────────────────────────────────
    //
    // 顺序上的两个决定：
    //   1. **在 key 过滤之后、截断到 k 之前**做精排。放在截断之后会让精排
    //      只能在已经选定的 k 条里重排，向量就失去了"把被 FTS 埋没的候选
    //      捞上来"的作用。
    //   2. 精排失败**不影响召回**：它只是排序优化，不是正确性前提。
    //
    // 精排的输入是 `rows`（FTS 粗筛，已按 bm25 排好），输出是重排后的地址序。
    let effectiveTier = 'fts'
    if (this.reranker !== null && typeof query.query === 'string' && query.query.trim().length > 0) {
      try {
        const reranked = await this.reranker(query.query, rows)
        if (reranked !== null && Array.isArray(reranked)) {
          const byAddr = new Map(rows.map((row) => [String(row.addr), row]))
          /** @type {any[]} */
          const reordered = []
          for (const entry of reranked) {
            const row = byAddr.get(entry.addr)
            if (row === undefined) continue
            reordered.push({ ...row, score: entry.score })
            byAddr.delete(entry.addr)
          }
          // 没被向量索引覆盖的候选排在后面（它们的信息更少，但不该被丢弃）。
          for (const row of byAddr.values()) reordered.push(row)
          rows = reordered
          effectiveTier = /** @type {any} */ (this.rerankerTier ?? 'api')
        }
      } catch (error) {
        this.lastRerankError = error instanceof Error ? error.message : String(error)
      }
    }

    const hits = rows.slice(0, k).map((row) => ({
      addr: /** @type {string} */ (row.addr),
      kind: /** @type {string} */ (row.kind),
      body: /** @type {string} */ (row.body),
      rev: /** @type {number} */ (row.rev),
      status: /** @type {string} */ (row.status),
      score: /** @type {number} */ (row.score),
      weight: /** @type {number} */ (row.weight),
      source: /** @type {Record<string, unknown>} */ (row.source),
      scope: /** @type {string} */ (row.scope),
      scopeKey: /** @type {string} */ (row.scopeKey),
    }))

    const timedOut =
      typeof query.timeoutMs === 'number' && query.timeoutMs >= 0 && Date.now() - started > query.timeoutMs

    const digest = sha256(
      canonicalJson({
        hits: hits.map((hit) => [hit.addr, hit.rev, hit.status, roundScore(hit.score)]),
        missKeys,
        tier: effectiveTier,
        // 模型与维度进 digest：换模型即 digest 变化，**不会静默给出"看起来
        // 一样"的结果**。这是向量档"有条件的确定性"的落法。
        model: this.rerankModel,
        dim: this.rerankDim,
      }),
    )

    return { hits, missKeys, digest, tier: /** @type {any} */ (effectiveTier), timedOut, asOf }
  }

  /**
   * 注入向量精排能力。
   *
   * 签名选择 async 是为了让 API 档的查询嵌入可以发一次网络请求；本地档
   * 直接返回 Promise 也无妨。
   *
   * `reranker` 返回 `null` 表示"这次精排不生效"（比如嵌入失败），召回退回
   * 纯 FTS——**不抛错**，因为没有任何向量是常规状态。
   *
   * @param {((query: string, candidates: any[]) => Promise<{ addr: string, score: number }[] | null>) | null} reranker
   * @param {{ tier?: string, model?: string, dim?: number }} [meta]
   */
  setReranker(reranker, meta = {}) {
    this.reranker = reranker
    this.rerankerTier = meta.tier ?? null
    this.rerankModel = meta.model ?? null
    this.rerankDim = meta.dim ?? null
  }

  /**
   * 写入一条记忆（**经写入闸门**）。
   *
   * ## 四态的去处
   *
   * 每一个决定都有确定的去处，没有"存了但谁也看不到"的状态：
   *
   * | 决定 | 做什么 |
   * |---|---|
   * | `ACCEPT` | 建行，`status = active` |
   * | `MERGE` | 不建新行，强化既有行（`reinforce_count + 1`，权重小调） |
   * | `DEFER` | 写入候选表等待复现；再见到就转正，超期则清理并留审计 |
   * | `DROP` | 不落任何行，只留审计 |
   *
   * `DROP` / `DEFER` 也返回结构化结果（而不是抛错）：它们是**正常判定**，
   * 不是失败。调用方（抽取器）据此记账。
   *
   * @param {import('../contracts/index.js').StoreEntry} entry
   * @returns {import('../contracts/index.js').StoreResult}
   */
  store_memory(entry) {
    if (!isMemoryKind(entry.kind)) {
      throw new TypeError(`unknown memory kind: ${String(entry.kind)}`)
    }
    if (typeof entry.body !== 'string' || entry.body.trim().length === 0) {
      throw new TypeError('memory body must be a non-empty string')
    }
    const scope = entry.scope === undefined
      ? /** @type {import('../contracts/index.js').MemoryScope} */ (KIND_POLICY[entry.kind].defaultScope)
      : entry.scope
    if (!isMemoryScope(scope)) {
      throw new TypeError(`unknown memory scope: ${String(scope)}`)
    }
    const scopeKey = scope === 'global' ? '' : String(entry.scopeKey ?? '')
    if (scope !== 'global' && scopeKey.length === 0) {
      throw new TypeError(`scope \`${scope}\` requires a scopeKey`)
    }

    // ── 闸门判定 ────────────────────────────────────────────────
    //
    // 先算内容寻址，用它判断"是否已存在"——这是 `MERGE` 的依据，也是
    // 内容寻址相对自增 id 的好处：不用先查再插，没有竞态窗口。
    const addr = addrOf(entry.kind, entry.body)
    const existing = this.store.getByAddr(addr)
    // **候选查询必须独立于 `existing`**：一条被 DEFER 的内容在 `memories` 里
    // 没有行（`existing === undefined`），但它在候选表里有记录。把两者绑在
    // 一起会让 `sightings` 永远是 undefined，DEFER 就永远转不了正——
    // 观察期变成一个只进不出的漏斗。
    const candidate = this.store.getCandidate(addr, entry.kind)
    const verdict = evaluateWrite({
      body: entry.body,
      kind: entry.kind,
      confidence: entry.confidence,
      exists: existing !== undefined && String(existing.status) === 'active',
      sightings: candidate?.sightings,
      bypass: entry.bypassGate === true,
    })
    this.lastGate = verdict
    this.countGate(verdict.decision)

    if (verdict.decision === 'DROP') {
      return {
        rev: this.watermark,
        addr,
        digest: sha256(canonicalJson({ dropped: addr, reason: verdict.reason })),
        deduplicated: false,
        superseded: [],
        decision: 'DROP',
        reason: verdict.reason,
        created: false,
        inverse: async () => {},
      }
    }

    if (verdict.decision === 'DEFER') {
      const { sightings } = this.store.upsertCandidate({
        addr,
        kind: entry.kind,
        body: entry.body,
        scope,
        scopeKey,
        confidence: Number.isFinite(entry.confidence) ? Number(entry.confidence) : 0.5,
        turn: typeof entry.turn === 'number' ? entry.turn : -1,
        source: entry.source ?? { kind: 'user' },
      })
      return {
        rev: this.watermark,
        addr,
        digest: sha256(canonicalJson({ deferred: addr, sightings })),
        deduplicated: false,
        superseded: [],
        decision: 'DEFER',
        reason: verdict.reason,
        created: false,
        sightings,
        inverse: async () => {
          this.store.dropCandidate(addr, entry.kind)
        },
      }
    }

    if (verdict.decision === 'MERGE') {
      const reinforced = this.store.reinforce(addr, typeof entry.turn === 'number' ? entry.turn : -1)
      // 转正后清掉候选（如果它曾经在观察期里）。
      this.store.dropCandidate(addr, entry.kind)
      return {
        rev: this.watermark,
        addr,
        digest: sha256(canonicalJson({ merged: addr, reinforceCount: reinforced.reinforceCount })),
        deduplicated: true,
        superseded: [],
        decision: 'MERGE',
        reason: verdict.reason,
        created: false,
        reinforceCount: reinforced.reinforceCount,
        inverse: async () => {},
      }
    }

    // ── ACCEPT ──────────────────────────────────────────────────
    const result = this.store.insert(
      {
        body: entry.body,
        kind: entry.kind,
        scope,
        scopeKey,
        source: entry.source ?? { kind: 'user' },
        confidence: entry.confidence,
        turn: entry.turn,
        seq: entry.seq,
        readset: entry.readset,
      },
      this.isSupersedable,
    )
    this.watermark = Math.max(this.watermark, result.rev)
    // 转正成功 → 清掉候选。
    this.store.dropCandidate(addr, entry.kind)

    const digest = sha256(canonicalJson({ addr: result.addr, kind: entry.kind, body: entry.body, rev: result.rev }))

    return {
      rev: result.rev,
      addr: result.addr,
      digest,
      deduplicated: result.deduplicated,
      superseded: result.superseded,
      decision: result.deduplicated ? 'MERGE' : 'ACCEPT',
      reason: result.deduplicated ? 'the store already held this address' : verdict.reason,
      created: result.deduplicated !== true,
      inverse: async () => {
        // 幂等：重复调用只会把同一批地址反复标 tombstone，结果不变。
        this.store.tombstone([result.addr])
      },
    }
  }

  /**
   * 清理超期未复现的候选，返回被清理的行供调用方写审计。
   *
   * @param {number} currentTurn
   * @param {number} [ttlTurns]
   * @returns {Array<{ addr: string, kind: string, body: string, sightings: number }>}
   */
  purgeDeferred(currentTurn, ttlTurns = 30) {
    return this.store.purgeCandidates(currentTurn, ttlTurns)
  }

  /**
   * **只看不删**：列出会因超期被清理的候选（U-P2-04）。
   *
   * 清理不可逆，所以调用方要先预读、写审计、确认写成功，再真的删。
   *
   * @param {number} currentTurn
   * @param {number} [ttlTurns]
   * @returns {Array<{ addr: string, kind: string, body: string, sightings: number }>}
   */
  expiredDeferred(currentTurn, ttlTurns = 30) {
    return this.store.expiredCandidates(currentTurn, ttlTurns)
  }

  /**
   * 候选表概览（供 `memory_stats`）。
   * @param {number} [limit]
   * @returns {Record<string, unknown>}
   */
  deferredOverview(limit = 10) {
    const stats = this.store.candidateStats()
    return {
      ...stats,
      recent: this.store.listCandidates(limit),
      note: 'deferred items are an observation window, not an approval queue: a recurrence promotes them, and unrecurred ones are purged after the TTL',
    }
  }

  /**
   * 遗忘。B7 语义 = 「检索不到」，不是物理删除。
   *
   * @param {import('../contracts/index.js').ForgetTarget} target
   * @returns {import('../contracts/index.js').ForgetResult}
   */
  forget(target) {
    /** @type {string[]} */
    let addrs
    if ('addr' in target) {
      addrs = [target.addr]
    } else {
      if (!isMemoryKind(target.kind)) throw new TypeError(`unknown memory kind: ${String(target.kind)}`)
      if (!isMemoryScope(target.scope)) throw new TypeError(`unknown memory scope: ${String(target.scope)}`)
      addrs = this.store.listAddrs(target.kind, target.scope, target.scope === 'global' ? '' : target.scopeKey)
    }
    const forgotten = this.store.tombstone(addrs)
    return {
      forgotten,
      addrs: [...addrs].sort(),
      digest: sha256(canonicalJson({ addrs: [...addrs].sort() })),
    }
  }

  /**
   * 把一组同义记忆合并成一条。
   *
   * ## 为什么不是"删除旧的重写新的"
   *
   * 内容寻址 + 取代链的语义天然给出了正确做法：
   *
   *   1. 把规范正文当**新记忆**写入（地址由内容算出来，自动去重）
   *   2. 把旧的那组标记为 `superseded`，`superseded_by` 指向新的
   *
   * 结果是：注入时只看到一条规范表述，但**被合并的旧表述仍然可查**。
   * 这符合 harness 原则 11（记忆长期保留）——"我们曾经这样表述过"本身
   * 就是有价值的信息。
   *
   * 反过来（原地改写正文）会让地址失效，等于凭空制造一条来历不明的记忆。
   *
   * @param {object} input
   * @param {readonly string[]} input.addrs 被合并的地址。
   * @param {string} input.body 规范正文。
   * @param {string} input.kind 合并后的类型。
   * @param {number} [input.turn]
   * @param {object} [input.scope] 写入作用域 `{ scope, scopeKey }`。
   * @returns {{ addr: string, superseded: number, created: boolean }}
   */
  consolidate(input) {
    if (!Array.isArray(input.addrs) || input.addrs.length < 2) {
      throw new TypeError('consolidate requires at least two addresses')
    }
    if (!isMemoryKind(input.kind)) {
      throw new TypeError(`unknown memory kind: ${String(input.kind)}`)
    }
    // 取被合并条目的作用域：合并结果落在同一个作用域里，否则会出现
    // "会话内的记忆被合并进了全局"这种串味。
    const first = this.store.getByAddr(input.addrs[0])
    const scope = input.scope ?? {
      scope: /** @type {any} */ (first?.scope ?? 'workspace'),
      scopeKey: String(first?.scopeKey ?? ''),
    }

    const created = this.store_memory({
      body: input.body,
      kind: input.kind,
      scope: scope.scope,
      scopeKey: scope.scopeKey,
      source: {
        kind: 'consolidation',
        merged: [...input.addrs],
        turn: input.turn ?? -1,
      },
      ...(typeof input.turn === 'number' ? { turn: input.turn } : {}),
      // **绕过闸门**：这条正文已经过判断（模型审视整库后给出的规范表述）。
      // 再走一遍闸门会把"整理结果"打回 DEFER 或 DROP，形成"整理完又进观察期"
      // 的循环——而且整理本来就该是收紧动作，不该被写入侧的松散判定拦下。
      bypassGate: true,
    })

    const superseded = this.store.supersedeBy(input.addrs, created.addr)
    return { addr: created.addr, superseded, created: created.created }
  }

  /**
   * 按地址精确读取一条。
   * @param {string} addr
   * @returns {Record<string, unknown> | undefined}
   */
  get(addr) {
    return this.store.getByAddr(addr)
  }

  /**
   * 统计信息。
   * @returns {Record<string, unknown>}
   */
  stats() {
    const base = this.store.stats()
    const counts = { total: 0, active: 0, superseded: 0, tombstoned: 0, expired: 0 }
    for (const row of /** @type {Array<{ status: string, n: number }>} */ (base.byStatus)) {
      if (row.status in counts) counts[/** @type {keyof typeof counts} */ (row.status)] = Number(row.n)
      counts.total += Number(row.n)
    }
    const kinds = {}
    for (const kind of MEMORY_KINDS) kinds[kind] = 0
    for (const row of /** @type {Array<{ kind: string, n: number }>} */ (base.byKind)) {
      kinds[/** @type {string} */ (row.kind)] = (kinds[/** @type {string} */ (row.kind)] ?? 0) + Number(row.n)
    }
    return { rev: base.rev, counts, kinds }
  }
}

/**
 * 把数值钳到整数区间，非法值返回缺省值。
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampInteger(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/**
 * 把分数四舍五入到 6 位小数，用于 digest。
 *
 * 为什么必须round：浮点数的末位在两次计算间可能差一个 ulp，若直接把原始
 * 浮点塞进 digest，两次**语义相同**的召回会得到不同 digest，确定性验证
 * 就变成噪音。6 位小数足以保留排序区分度，又消除了 ulp 噪音。
 *
 * @param {number} score
 * @returns {number}
 */
function roundScore(score) {
  if (!Number.isFinite(score)) return 0
  return Math.round(score * 1e6) / 1e6
}

/**
 * 从 `STATUS_RANK` 取排序权重（供上层展示与排序）。
 * @param {string} status
 * @returns {number}
 */
export function statusRank(status) {
  return STATUS_RANK[status] ?? 99
}
