/**
 * 服务层 —— 唯一编排点。
 *
 * ## 为什么要有这一层
 *
 * 六个模块各自只做一件事，但"写一条记忆"要跨五个模块：
 * 闸门 → 内容 → 日志 → 索引 → 审计。这些顺序与失败语义是**业务决策**，
 * 不能散落在两个前端里各写一遍（设计 C5：前端零业务逻辑）。
 *
 * 所以：前端只调 `service.write()` / `service.recall()` / `service.compile()`，
 * 拿到的要么是结果，要么是带稳定错误码的失败。
 *
 * ## 写入顺序与失败语义
 *
 * ```
 * ① 闸门 evaluateWrite          失败 → 返回决定，不落盘
 * ② 分配 id / version / hash
 * ③ 写 markdown（原子）         失败 → 整体失败（这是真相，必须成功）
 * ④ 写索引                     失败 → 降级（索引可重建，不算失败）
 * ⑤ 写 Git 事件                失败 → 降级（历史缺失，不算失败）
 * ⑥ 写审计                     失败 → 降级
 * ```
 *
 * **只有 ③ 是硬失败**。理由：内容层是唯一真相（K1），它成功了记忆就存在了；
 * 索引与日志都是可再生的派生层，它们坏了应当降级而不是让用户丢记忆。
 *
 * 这条顺序是刻意的：先落真相，再落派生。
 *
 * @module service
 */

import { createHash } from 'node:crypto'

import { ERR, EXTRACTION_CODES, MemoryError } from './contract/errors.js'
import { normalizeFacets, normalizeWriteRequest } from './contract/types.js'
import { MemoryStore } from './content/store.js'
import { evaluateWrite, gateAuditRecord } from './gate/write.js'
import { compileInjectionPlan } from './inject/compiler.js'
import { MemoryIndex, candidateIdFor } from './index/sqlite.js'
import { SessionLogManager } from './log/git-log.js'

/**
 * 应用服务。
 *
 * 这是两个前端唯一的入口。构造时不做 IO，`open()` 才真正连库。
 */
export class MemoryService {
  /**
   * @param {object} options
   * @param {string} options.home 数据根（`$MEMORY_HOME`）。
   * @param {MemoryStore} [options.store] 注入自定义内容层（测试用）。
   * @param {MemoryIndex} [options.index] 注入自定义索引（测试用）。
   * @param {SessionLogManager} [options.logs] 注入自定义日志（测试用）。
   * @param {(level: string, message: string, detail?: unknown) => void} [options.log]
   * @param {() => string} [options.now] 时钟（测试可注入固定时间）。
   */
  constructor(options) {
    /** @type {string} */
    this.home = options.home
    /** @type {MemoryStore} */
    this.store = options.store ?? new MemoryStore({ root: `${options.home}/memories` })
    /** @type {MemoryIndex} */
    this.index = options.index ?? new MemoryIndex({ path: `${options.home}/index.sqlite` })
    /** @type {SessionLogManager} */
    this.logs = options.logs ?? new SessionLogManager({ root: `${options.home}/log/sessions` })
    /** @type {(level: string, message: string, detail?: unknown) => void} */
    this.log = options.log ?? (() => {})
    /** @type {() => string} */
    this.now = options.now ?? (() => new Date().toISOString())

    /** @type {boolean} 是否已打开。 */
    this.opened = false
    /** @type {string[]} 降级说明（索引/日志不可用时会积累）。 */
    this.degradations = []
    /** @type {{ action: string, code: string }[]} 闸门四态计数。 */
    this.gateCounts = { accept: 0, merge: 0, defer: 0, drop: 0 }
    /** @type {Record<string, unknown> | undefined} 最近一次抽取结果。 */
    this.lastExtraction = undefined
    /** @type {number} 连续多少轮没有落库。 */
    this.turnsSinceWrite = 0
  }

  /**
   * 打开存储（幂等）。
   * @returns {this}
   */
  open() {
    if (this.opened) return this
    this.index.open()
    this.opened = true
    return this
  }

  /** 关闭。 */
  close() {
    this.index.close()
    this.opened = false
  }

  /**
   * 写一条记忆。
   *
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {object} [context]
   * @param {number} [context.turn] 当前轮次。
   * @param {string} [context.session] 会话 id（`scope_key` 缺省时用）。
   * @returns {{ decision: import('./contract/types.js').WriteDecision, memory_id: string | undefined, version: number | undefined, record: Record<string, unknown> | undefined }}
   */
  write(request, context = {}) {
    this.open()

    // ── ① 形状校验 ──
    const normalized = normalizeWriteRequest({
      ...request,
      scope: request.scope ?? 'session',
      scope_key: request.scope_key ?? context.session ?? '',
    })

    // ── ② 判重（供闸门决定 MERGE）与观察期查询 ──
    const contentHash = hashContent(normalized)
    const existing = this.#findByContentHash(contentHash, normalized)
    // 观察期查询用的 id 必须与 `upsertCandidate` 内部**同一个派生函数**，
    // 否则 DEFER 永远查不到、永远转不了正（观察期变成只进不出的漏斗）。
    const candidateId = candidateIdFor(normalized.body, normalized.kind)
    const candidate = this.index.getCandidate(candidateId)

    // ── ③ 闸门 ──
    const decision = evaluateWrite({
      body: normalized.body,
      kind: normalized.kind,
      confidence: normalized.confidence,
      exists: existing !== undefined,
      sightings: candidate === undefined ? undefined : Number(candidate.sightings),
      bypassGate: request.bypassGate,
    })
    this.gateCounts[decision.action] = (this.gateCounts[decision.action] ?? 0) + 1

    const turn = context.turn ?? 0

    // ── ④ 按决定分流 ──
    if (decision.action === 'drop') {
      this.#audit(gateAuditRecord(decision, { kind: normalized.kind, turn }))
      this.turnsSinceWrite += 1
      return { decision, memory_id: undefined, version: undefined, record: undefined }
    }

    if (decision.action === 'defer') {
      // 进观察期：不落 markdown，只记候选。复现时闸门会转正。
      const deferred = this.index.upsertCandidate({
        body: normalized.body,
        kind: normalized.kind,
        confidence: normalized.confidence ?? 0,
        turn,
        ttlTurns: decision.ttlTurns ?? 30,
      })
      this.#audit(gateAuditRecord({ ...decision, code: decision.code }, { kind: normalized.kind, turn }))
      this.turnsSinceWrite += 1
      return { decision: { ...decision, mergeInto: deferred.memory_id }, memory_id: undefined, version: undefined, record: undefined }
    }

    if (decision.action === 'merge' && existing !== undefined) {
      // 强化既有行：reinforce_count +1、权重回升。**不新建版本**——
      // 内容没变，只是被重复确认。
      const updated = {
        ...existing,
        reinforce_count: Number(existing.reinforce_count ?? 0) + 1,
        weight: Math.min(1, Number(existing.weight ?? 1) + 0.1),
        updated_at: this.now(),
      }
      this.#persist(updated, { turn, session: context.session, eventType: 'memory.update' })
      this.#audit(gateAuditRecord({ ...decision, mergeInto: String(updated.memory_id) }, { memoryId: String(updated.memory_id), kind: normalized.kind, turn }))
      this.turnsSinceWrite = 0
      return {
        decision: { ...decision, mergeInto: String(updated.memory_id) },
        memory_id: String(updated.memory_id),
        version: Number(updated.version),
        record: updated,
      }
    }

    // accept：建新行（或对既有内容升版本）
    const record = existing === undefined
      ? this.#newRecord(normalized, contentHash, turn)
      : this.#nextVersion(existing, normalized, contentHash, turn)

    this.#persist(record, {
      turn,
      session: context.session,
      eventType: existing === undefined ? 'memory.write' : 'memory.update',
      ...(existing === undefined ? {} : { supersedeId: String(existing.memory_id) }),
    })
    this.#audit(gateAuditRecord(decision, { memoryId: String(record.memory_id), kind: normalized.kind, turn }))

    // 转正的候选要清掉，避免同一个观察项反复被转正。
    if (candidate !== undefined) {
      try {
        this.index.purgeExpiredCandidates(Number.MAX_SAFE_INTEGER)
      } catch {
        // 清理失败不影响写入结果。
      }
    }

    if (record.stored === false) this.turnsSinceWrite += 1
    else this.turnsSinceWrite = 0

    return {
      decision,
      memory_id: String(record.memory_id),
      version: Number(record.version),
      record,
    }
  }

  /**
   * 召回（四通道骨架；P0 只实现 exact / lexical / fca，vector 留接口）。
   *
   * @param {object} request
   * @param {string} [request.query]
   * @param {string[]} [request.conceptIds]
   * @param {number} [request.k]
   * @param {{ scope: string, scope_key: string }[]} [request.scopes]
   * @param {boolean} [request.includeSensitive]
   * @returns {import('./contract/types.js').SearchResult}
   */
  recall(request = {}) {
    this.open()
    const started = Date.now()
    const k = Math.max(1, Math.min(50, request.k ?? 8))
    const includeSensitive = request.includeSensitive === true

    /** @type {Map<string, { memory_id: string, ranks: Record<string, number> }>} */
    const hits = new Map()

    /** 记一次命中。 */
    const record = (memoryId, channel, rank) => {
      const existing = hits.get(memoryId) ?? { memory_id: memoryId, ranks: {} }
      existing.ranks[channel] = rank
      hits.set(memoryId, existing)
    }

    /** @type {string[]} */
    const channels = []

    if (typeof request.query === 'string' && request.query.trim().length > 0) {
      const lexical = this.index.searchLexical(request.query, {
        limit: k * 4,
        ...(request.scopes === undefined ? {} : { scopes: request.scopes }),
        includeSensitive,
      })
      if (lexical.length > 0) channels.push('lexical')
      for (const hit of lexical) record(hit.memory_id, 'lexical', hit.rank)
    }

    if (Array.isArray(request.conceptIds) && request.conceptIds.length > 0) {
      const fca = this.index.searchConcepts(request.conceptIds, {
        limit: k * 4,
        ...(request.scopes === undefined ? {} : { scopes: request.scopes }),
        includeSensitive,
      })
      if (fca.length > 0) channels.push('fca')
      for (const hit of fca) record(hit.memory_id, 'fca', hit.rank)
    }

    // 融合：RRF 口径（名次可比，分数不可比）。
    const candidates = [...hits.values()]
      .map((hit) => {
        const row = this.index.get(hit.memory_id)
        const score = fuse(hit.ranks)
        return {
          memory_id: hit.memory_id,
          version: Number(row?.version ?? 1),
          body: this.store.read(hit.memory_id)?.body ?? '',
          kind: String(row?.kind ?? 'fact'),
          status: String(row?.status ?? 'active'),
          score,
          channels: Object.keys(hit.ranks),
          ranks: hit.ranks,
          tokens: Number(row?.tokens ?? 0),
          pin: row?.pin === true,
        }
      })
      .filter((candidate) => candidate.body.length > 0)
      .sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : a.memory_id < b.memory_id ? -1 : 1))
      .slice(0, k)

    return {
      candidates,
      strategy_version: '1.0.0',
      channels,
      classified: channels.includes('fca'),
      concept_ids: request.conceptIds ?? [],
      took_ms: Date.now() - started,
    }
  }

  /**
   * 编译注入计划。
   *
   * @param {object} request
   * @param {string} [request.query]
   * @param {string[]} [request.conceptIds]
   * @param {number} request.budget
   * @param {import('./contract/types.js').CapacityBits} request.capacity
   * @param {{ scope: string, scope_key: string }[]} [request.scopes]
   * @param {string} [request.injectionId]
   * @returns {import('./contract/types.js').InjectionPlan}
   */
  compile(request) {
    this.open()
    const recalled = this.recall({
      ...(request.query === undefined ? {} : { query: request.query }),
      ...(request.conceptIds === undefined ? {} : { conceptIds: request.conceptIds }),
      ...(request.scopes === undefined ? {} : { scopes: request.scopes }),
      k: request.k ?? 12,
    })

    const plan = compileInjectionPlan({
      candidates: recalled.candidates.map((candidate) => ({
        memory_id: candidate.memory_id,
        candidate,
        transient: false,
      })),
      budget: request.budget,
      capacity: request.capacity,
      ...(request.injectionId === undefined ? {} : { injectionId: request.injectionId }),
      ...(request.preambleText === undefined ? {} : { preambleText: request.preambleText }),
    })

    // 审计：记下这一轮模型看到了哪些记忆（只存引用，不存正文）。
    try {
      this.index.recordInjection({
        injection_id: plan.injection_id,
        turn: request.turn ?? 0,
        session: request.session ?? '',
        tokens: plan.tokens,
        refs: plan.segments.flatMap((segment) => segment.items),
      })
    } catch (error) {
      this.#degrade('injection-audit', error)
    }

    return plan
  }

  /**
   * 从内容层全量重建索引。
   *
   * 这是 K1 的兑现：**删掉索引文件，记忆一条不少地回来**。
   *
   * @returns {{ rebuilt: number, errors: { path: string, message: string }[], scanned: number }}
   */
  rebuild() {
    this.open()
    const scanned = this.store.scan()
    this.index.clear()
    for (const record of scanned.records) {
      try {
        this.index.upsert(record, 0)
      } catch (error) {
        scanned.errors.push({
          path: String(record.memory_id),
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { rebuilt: scanned.records.length - scanned.errors.length, errors: scanned.errors, scanned: scanned.scanned }
  }

  /**
   * 统计（给 `memory_stats` 用）。
   * @returns {Record<string, unknown>}
   */
  stats() {
    this.open()
    const indexStats = this.index.stats()
    return {
      storage: { state: this.opened ? 'ok' : 'unavailable', home: this.home, index: indexStats },
      gate: { ...this.gateCounts },
      extraction: this.lastExtraction ?? { code: EXTRACTION_CODES.NO_NEW_CONTENT },
      turnsSinceWrite: this.turnsSinceWrite,
      degradations: [...this.degradations],
    }
  }

  /**
   * 读一条记忆（含正文）。
   *
   * @param {string} memoryId
   * @returns {{ memory_id: string, version: number, body: string, kind: string, status: string, facets: string[] } | undefined}
   */
  get(memoryId) {
    this.open()
    const loaded = this.store.read(memoryId)
    if (loaded === undefined) return undefined
    return {
      memory_id: String(loaded.frontmatter.memory_id),
      version: Number(loaded.frontmatter.version),
      body: loaded.body,
      kind: String(loaded.frontmatter.kind),
      status: String(loaded.frontmatter.status),
      facets: /** @type {string[]} */ (loaded.frontmatter.facets ?? []),
    }
  }

  // ══════════════════════════════════════════════════════════════
  // 内部
  // ══════════════════════════════════════════════════════════════

  /**
   * 按内容哈希找既有记录。
   *
   * 只在**同一作用域**内比较：不同会话里的同样内容应当各记各的。
   *
   * @param {string} contentHash
   * @param {import('./contract/types.js').WriteRequest} request
   * @returns {Record<string, unknown> | undefined}
   */
  #findByContentHash(contentHash, request) {
    // 索引里没有按 content_hash 的查询接口时，退化为按 id 查（内容寻址的 id 也是派生的）。
    const id = memoryIdFromContent(contentHash)
    const row = this.index.get(id)
    if (row === undefined) return undefined
    if (String(row.scope) !== request.scope) return undefined
    if (String(row.scope_key) !== request.scope_key) return undefined
    if (String(row.content_hash) !== contentHash) return undefined
    const loaded = this.store.read(id)
    if (loaded === undefined) return undefined
    return { ...loaded.frontmatter, body: loaded.body, ...row }
  }

  /**
   * 造一条新记录。
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {string} contentHash
   * @param {number} turn
   * @returns {Record<string, unknown>}
   */
  #newRecord(request, contentHash, turn) {
    const facets = normalizeFacets(request.facets)
    return {
      memory_id: memoryIdFromContent(contentHash),
      version: 1,
      content_hash: contentHash,
      kind: request.kind,
      status: 'active',
      facets,
      gaze: facets.length > 0 ? 'up' : 'none',
      ...(facets.length > 0 ? { concept_id: `c_${hashShort(facets.join('\u0000'))}` } : {}),
      ...(request.label === undefined ? {} : { label: request.label }),
      scope: request.scope ?? 'session',
      scope_key: request.scope_key ?? '',
      weight: 1,
      reinforce_count: 0,
      pin: request.pin === true,
      sensitive: request.sensitive === true,
      tags: normalizeFacets(request.tags),
      related: [],
      ...(request.source_session === undefined ? {} : { source_session: request.source_session }),
      created_turn: turn,
      created_at: this.now(),
      updated_at: this.now(),
      body: request.body,
    }
  }

  /**
   * 造既有记录的下一个版本。
   *
   * @param {Record<string, unknown>} existing
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {string} contentHash
   * @param {number} turn
   * @returns {Record<string, unknown>}
   */
  #nextVersion(existing, request, contentHash, turn) {
    const facets = normalizeFacets(request.facets ?? /** @type {string[]} */ (existing.facets ?? []))
    return {
      ...existing,
      version: Number(existing.version ?? 1) + 1,
      content_hash: contentHash,
      facets,
      gaze: facets.length > 0 ? 'up' : 'none',
      concept_id: facets.length > 0 ? `c_${hashShort(facets.join('\u0000'))}` : undefined,
      created_turn: turn,
      updated_at: this.now(),
      body: request.body,
    }
  }

  /**
   * 落盘：内容 → 索引 → 日志。
   *
   * **只有内容层失败是硬失败**，理由见模块头。
   *
   * @param {Record<string, unknown>} record
   * @param {object} context
   * @param {number} context.turn
   * @param {string | undefined} context.session
   * @param {string} context.eventType
   * @param {string} [context.supersedeId]
   */
  #persist(record, context) {
    const memoryId = String(record.memory_id)

    // ③ 内容层：硬失败。
    try {
      this.store.write(record)
    } catch (error) {
      throw new MemoryError(
        ERR.STORAGE_UNAVAILABLE,
        `cannot write memory ${memoryId}: ${error instanceof Error ? error.message : String(error)}`,
        { memory_id: memoryId },
      )
    }

    // ④ 索引：降级。
    try {
      this.index.upsert(record, 0)
      // 新版本时把旧版本标成 superseded，避免两条并存被同时召回。
      if (context.supersedeId !== undefined && Number(record.version) > 1) {
        const previous = this.index.get(context.supersedeId)
        if (previous !== undefined) {
          this.index.upsert({ ...previous, status: 'superseded' }, 0)
        }
      }
    } catch (error) {
      this.#degrade('index-upsert', error)
    }

    // ⑤ 事件日志：降级。
    if (typeof context.session === 'string' && context.session.length > 0) {
      try {
        const log = this.logs.forSession(context.session)
        log.append({
          seq: log.count() + 1,
          type: context.eventType,
          timestamp: this.now(),
          actor: 'memory-core',
          session: context.session,
          branch_ref: 'refs/heads/main',
          parent_seq: null,
          payload: {
            memory_id: memoryId,
            version: Number(record.version),
            kind: String(record.kind),
            content_hash: String(record.content_hash),
          },
        })
      } catch (error) {
        this.#degrade('log-append', error)
      }
    }
  }

  /**
   * 记一次降级（**不静默**：I6）。
   * @param {string} phase
   * @param {unknown} error
   */
  #degrade(phase, error) {
    const message = `${phase}: ${error instanceof Error ? error.message : String(error)}`
    this.degradations.push(message)
    // 只保留最近 50 条，避免长时间运行后无限增长。
    if (this.degradations.length > 50) this.degradations.shift()
    this.log('warn', `memory-core degraded (${message})`)
  }

  /**
   * 审计落点。
   *
   * P0 先写进服务内的环形缓冲；P1 接入哈希链。
   *
   * @param {Record<string, unknown>} record
   */
  #audit(record) {
    if (!Array.isArray(this.auditBuffer)) {
      /** @type {Record<string, unknown>[]} */
      this.auditBuffer = []
    }
    this.auditBuffer.push(record)
    if (this.auditBuffer.length > 500) this.auditBuffer.shift()
  }

  /**
   * 读审计缓冲（P0 的最小出口；P1 换成哈希链文件）。
   * @returns {Record<string, unknown>[]}
   */
  auditTail() {
    return Array.isArray(this.auditBuffer) ? [...this.auditBuffer] : []
  }
}

/**
 * 内容哈希 —— 身份的一部分。
 *
 * 参与：正文、kind、facets（排序后）、scope、scope_key。
 * 不参与：concept_id（派生）、gaze（只是目光）、weight、status、时间戳。
 *
 * @param {import('./contract/types.js').WriteRequest} request
 * @returns {string}
 */
export function hashContent(request) {
  const payload = [
    request.kind,
    normalizeFacets(request.facets).join('\u0000'),
    request.scope ?? 'session',
    request.scope_key ?? '',
    request.body.trim(),
  ].join('\u0001')
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

/**
 * 内容哈希 → 记忆 id。
 *
 * 用**内容寻址**而不是随机 id：同样的内容在同一作用域里必然落到同一个 id，
 * 于是"重复写入"天然是更新而不是新增，不需要额外的去重索引。
 *
 * @param {string} contentHash
 * @returns {string}
 */
export function memoryIdFromContent(contentHash) {
  return `mem_${contentHash.slice(0, 26)}`
}

/**
 * 短哈希（给概念 id 用）。
 * @param {string} text
 * @returns {string}
 */
function hashShort(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * RRF 融合（服务层的本地实现，避免与编译器耦合）。
 *
 * @param {Record<string, number>} ranks
 * @param {number} [k]
 * @param {number} [channelCount]
 * @returns {number}
 */
function fuse(ranks, k = 60, channelCount = 4) {
  let score = 0
  for (const rank of Object.values(ranks)) {
    if (!Number.isFinite(rank) || rank < 1) continue
    score += 1 / (k + rank)
  }
  const upperBound = Math.max(1, channelCount) / (k + 1)
  return Math.min(1, Math.max(0, score / upperBound))
}
