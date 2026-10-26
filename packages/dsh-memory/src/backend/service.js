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
  canonicalJson,
  expandScopes,
  isMemoryKind,
  isMemoryScope,
} from '../contracts/index.js'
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
  }

  /**
   * 召回记忆。
   *
   * @param {import('../contracts/index.js').RecallQuery} query
   * @returns {import('../contracts/index.js').RecallResult}
   */
  recall(query) {
    const started = Date.now()
    const k = clampInteger(query.k, 1, 100, 8)
    const asOf = Number.isInteger(query.asOf) ? /** @type {number} */ (query.asOf) : this.store.currentRev()

    const scopes = expandScopes({
      scope: query.scope,
      scopeKey: query.scopeKey,
      sessionKey: query.sessionKey,
      workspaceKey: query.workspaceKey,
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
        tier: 'fts',
        model: null,
        dim: null,
      }),
    )

    return { hits, missKeys, digest, tier: 'fts', timedOut, asOf }
  }

  /**
   * 写入一条记忆。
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

    const digest = sha256(canonicalJson({ addr: result.addr, kind: entry.kind, body: entry.body, rev: result.rev }))

    return {
      rev: result.rev,
      addr: result.addr,
      digest,
      deduplicated: result.deduplicated,
      superseded: result.superseded,
      inverse: async () => {
        // 幂等：重复调用只会把同一批地址反复标 tombstone，结果不变。
        this.store.tombstone([result.addr])
      },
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
