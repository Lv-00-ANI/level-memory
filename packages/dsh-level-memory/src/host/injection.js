/**
 * 注入管线 —— 把召回结果变成槽里的条目。
 *
 * ## 这个文件补的是最大的一个缺口
 *
 * 在它之前，`core/budget.js` 的 `resolveBudget()` 与 `core/slot.js` 的
 * `appendTail()` 都写好了、都测过，但**没有任何代码调用它们**。结果是：
 * 装完插件之后槽永远是空的，模型什么记忆都看不到。
 *
 * 一个"函数都对、但没接线"的系统，在测试里是全绿的，在运行中是死的。
 *
 * ## 为什么放在 `agent/pre-step`
 *
 * 槽的内容通过 prompt 贡献的 `text()` 函数在组装时读取。所以只要在**组装
 * 之前**把槽更新好就行。`agent/pre-step` 是每步模型请求之前必然经过的
 * 位置（waterfall、串行），正好在组装之前。
 *
 * 不放在 `session/event`：那是**事后**通知（assistant/message 已经发生），
 * 那时本轮的 prompt 早就发出去了，改槽只会影响下一轮——语义混乱。
 *
 * ## 截止是「建议性」的（这里必须诚实）
 *
 * 召回可能走向量档（一次 HTTP 请求）。前台不能等它。用 `recall.timeoutMs`
 * 做截止：超时就跳过本轮注入，而不是让整个 step 卡住。
 * 宁可这一轮不注入，也不能让用户等。
 *
 * **但它拦不住查询本身。** 底层 `node:sqlite` 的查询是同步的，一旦开始
 * 就无法中断——`withDeadline` 只能让**等待方**放弃，不能让**查询**停下。
 *
 * 所以这里区分两种情形，并都记下来（P1-2）：
 *
 * | 情形 | 含义 | 上报 |
 * |---|---|---|
 * | `waited-out` | 等到截止，主动放弃 | 正常路径 |
 * | `overran` | 查询在截止**之后**才返回 | **截止失效**，`memory_stats` 报 `degraded` |
 *
 * 早先两者都不记，于是读数永远正常，而库一大、查询一慢截止就形同虚设——
 * 那是本项目最怕的**静默失效**。
 *
 * ## 记账纪律
 *
 * 每一条候选——接受还是拒绝——都写审计（I8）。同时记两个成本口径
 * （13.1.4 规则 1）：`recomputeRequest` 与 `recomputeMarginal`。
 *
 * @module
 */

import { estimateTokens, resolveBudget } from '../core/budget.js'
import { InjectionSlot, SlotItemFlag } from '../core/slot.js'
import { computeValue, DEFAULT_VALUE_CONFIG } from '../core/value.js'
import { withDeadline } from '../features/shared/math.js'

/**
 * 各类记忆的"约束强度"。
 *
 * 喂给价值模型的 `crit` 分量。含义：这条记忆是否携带**约束**——
 * 用户偏好是约束（"别这么做"），事实只是信息。
 *
 * 为什么偏好最高：一条被忽略的偏好会让用户反复纠正，代价远高于一条被
 * 忽略的事实。
 */
export const KIND_CRITICALITY = Object.freeze({
  preference: 1.0,
  decision: 0.8,
  pitfall: 0.6,
  fact: 0.5,
  task_state: 0.4,
})

/**
 * 由召回排名推相关度。
 *
 * 为什么用排名而不是分数：两档检索的分数不可比——FTS 的 bm25 是负的无界值，
 * 向量档的混合分在 [0,1]。用分数会让同一套价值阈值在不同档位下含义不同。
 *
 * 排名则天然可比：它已经包含了当前档位自己的判断。
 *
 * @param {number} rank 0 起。
 * @returns {number} (0, 1]
 */
export function rankRelevance(rank) {
  if (!Number.isFinite(rank) || rank < 0) return 0
  return 1 / (1 + rank * 0.5)
}

/**
 * 把一条召回命中转成注入候选。
 *
 * @param {object} input
 * @param {Record<string, any>} input.hit 召回结果。
 * @param {number} input.rank 排名（0 起）。
 * @param {number} input.currentTurn 当前轮次。
 * @param {typeof DEFAULT_VALUE_CONFIG} [input.valueConfig]
 * @returns {{ id: string, kind: string, body: string, tokens: number, value: number, sourcePriority: number }}
 */
export function toCandidate(input) {
  const hit = input.hit
  const body = String(hit.body ?? '')
  const tokens = estimateTokens(body)
  const kind = String(hit.kind ?? 'fact')

  // 记忆的年龄：优先用 source.turn（写入时记录的轮次），否则当作本轮。
  const sourceTurn = typeof hit.source === 'object' && hit.source !== null && Number.isFinite(hit.source.turn)
    ? Number(hit.source.turn)
    : input.currentTurn
  const ageTurns = Math.max(0, input.currentTurn - sourceTurn)

  // 来源优先级：同分时的稳定排序键。数值越小越优先。
  //   0 = 用户显式写入（source.kind === 'user'）
  //   1 = 会话内抽取
  //   2 = 其他
  const sourceKind = typeof hit.source === 'object' && hit.source !== null ? hit.source.kind : undefined
  const sourcePriority = sourceKind === 'user' ? 0 : sourceKind === 'extractor' ? 1 : 2

  const { value } = computeValue(
    {
      rel: rankRelevance(input.rank),
      crit: KIND_CRITICALITY[kind] ?? 0.5,
      ageTurns,
      // 边际成本 = 这条自己占的 token（F7：写入增量）。
      costMarginal: tokens,
    },
    input.valueConfig ?? DEFAULT_VALUE_CONFIG,
  )

  return { id: String(hit.addr), kind, body, tokens, value, sourcePriority }
}

/**
 * 执行一轮注入。
 *
 * @param {object} input
 * @param {any} input.memory MemoryService。
 * @param {InjectionSlot} input.slot 注入槽（会被就地修改）。
 * @param {object} input.budget 槽预算参数。
 * @param {object} input.query 召回参数（query / scope / scopeKey / k / timeoutMs）。
 * @param {number} input.turn 当前轮次。
 * @param {string} input.snapshotId 本轮快照标识（I7）。
 * @param {(kind: string, detail?: unknown) => void} [input.audit]
 * @param {typeof DEFAULT_VALUE_CONFIG} [input.valueConfig]
 * @returns {Promise<{
 *   recalled: number,
 *   accepted: number,
 *   skipped: string,
 *   decisions: Array<{ id: string, decision: string, value: number, tokens: number }>,
 * }>}
 */
export async function runInjection(input) {
  const { memory, slot, budget, query, turn, snapshotId, audit } = input

  /**
   * 召回。硬截止必须在**调用之前**建好——`recall()` 自己只在返回后检查
   * 耗时，不能中断一个卡住的调用。
   */
  let result
  const recallStartedAt = Date.now()
  const deadlineMs = query.timeoutMs ?? 3000
  try {
    result = await withDeadline(
      memory.recall({
        query: query.query,
        scope: query.scope,
        scopeKey: query.scopeKey,
        sessionKey: query.sessionKey,
        workspaceKey: query.workspaceKey,
        k: query.k ?? 8,
      }),
      deadlineMs,
      () => new Error(`recall exceeded ${deadlineMs}ms`),
    )
  } catch (error) {
    audit?.('injection-skipped', {
      turn,
      snapshotId,
      reason: error instanceof Error ? error.message : String(error),
      // 超时不是"召回失败"，是"我们不等了"。这个区别要记进审计，
      // 否则事后看审计会以为查询真的失败了。
      enforcement: 'advisory',
    })
    return {
      recalled: 0,
      accepted: 0,
      skipped: 'recall-timeout',
      decisions: [],
      timeout: { ms: deadlineMs, enforcement: 'advisory', outcome: 'waited-out' },
    }
  }

  // ── 超时是**建议性**的，越界要如实记下来（P1-2）──
  //
  // `withDeadline` 只能"停止等待"，**不能中断**已经在跑的同步 sqlite 查询。
  // 所以会出现"超过了 deadline 却没有触发超时"的情况——查询在截止之后才返回。
  // 那不是超时机制的功劳，而是它的失效。
  //
  // 早先这里什么都不记，于是 `memory_stats.recall` 永远显示正常，
  // 而实际上库一大、查询一慢，截止就形同虚设——**静默失效**。
  const recallElapsedMs = Date.now() - recallStartedAt
  const overran = recallElapsedMs > deadlineMs
  /** 这一轮的超时观测；没有越界就不带这个字段（保持返回形状稳定）。 */
  const timeoutObservation = overran
    ? { ms: deadlineMs, enforcement: 'advisory', outcome: 'overran', elapsedMs: recallElapsedMs }
    : undefined
  if (overran) {
    audit?.('recall-overrun', {
      turn,
      snapshotId,
      elapsedMs: recallElapsedMs,
      deadlineMs,
      enforcement: 'advisory',
      note: 'synchronous sqlite cannot be interrupted; the query completed after the deadline',
    })
  }

  const hits = Array.isArray(result?.hits) ? result.hits : []
  if (hits.length === 0) {
    return {
      recalled: 0,
      accepted: 0,
      skipped: 'no-candidates',
      decisions: [],
      ...(timeoutObservation === undefined ? {} : { timeout: timeoutObservation }),
    }
  }

  // 已在槽里的不再重复注入（内容寻址让地址天然是去重键）。
  const alreadyInSlot = new Set(slot.items.map((item) => item.id))

  /** @type {ReturnType<typeof toCandidate>[]} */
  const candidates = []
  for (const [rank, hit] of hits.entries()) {
    if (alreadyInSlot.has(String(hit.addr))) continue
    if (String(hit.status) !== 'active' && String(hit.status) !== 'superseded') continue
    candidates.push(
      toCandidate({
        hit,
        rank,
        currentTurn: turn,
        valueConfig: input.valueConfig,
      }),
    )
  }

  if (candidates.length === 0) {
    return {
      recalled: hits.length,
      accepted: 0,
      skipped: 'all-already-present',
      decisions: [],
      ...(timeoutObservation === undefined ? {} : { timeout: timeoutObservation }),
    }
  }

  // 预算冲突处理（10.3.1 的 1–5 步）。availability 传槽当前剩余量。
  const outcome = resolveBudget(candidates, budget, slot.remaining)

  // 逐条写入。每次写之前按需从**尾部**淘汰（I5：只能尾部）。
  let accepted = 0
  for (const candidate of outcome.accepted) {
    const need = candidate.tokens
    if (slot.tokens + need > budget.maxTokensTotal) {
      const { ok } = slot.evictTail(need)
      if (!ok) {
        audit?.('injection', {
          turn,
          snapshotId,
          addr: candidate.id,
          decision: 'REJECT_BUDGET',
          detail: 'cannot free enough room by tail eviction alone',
        })
        continue
      }
    }
    const appended = slot.appendTail({
      id: candidate.id,
      body: candidate.body,
      kind: candidate.kind,
      tokens: candidate.tokens,
      value: candidate.value,
      addedTurn: turn,
      flag: SlotItemFlag.NORMAL,
    })
    if (appended.ok) {
      accepted += 1
      audit?.('injection', {
        turn,
        snapshotId,
        addr: candidate.id,
        decision: 'ACCEPT',
        value: candidate.value,
        tokens: candidate.tokens,
        // 13.1.4 规则 1：两个口径同时记。
        // 边际成本 = 本条自己占的 token（尾部追加不移动任何已有字节）。
        recomputeMarginal: candidate.tokens,
        // 请求规模口径 = 本轮 prompt 未命中量；注入发生在组装前，此时未知，
        // 记为 0 并由观测阶段回填。**不用边际值冒充它。**
        recomputeRequest: 0,
      })
    } else {
      audit?.('injection', {
        turn,
        snapshotId,
        addr: candidate.id,
        decision: appended.decision,
        detail: appended.detail,
      })
    }
  }

  // 被拒绝的候选也逐条记账（I8：每条决策都要留痕）。
  for (const decision of outcome.decisions) {
    if (decision.decision === 'ACCEPT') continue
    audit?.('injection', {
      turn,
      snapshotId,
      addr: decision.id,
      decision: decision.decision,
      value: decision.value,
      tokens: decision.tokens,
      detail: decision.detail,
    })
  }

  // 槽批断判定（10.3.3）。放在注入之后：先让它有机会被填，再判断是否该翻新。
  if (slot.shouldBreak()) {
    const frozen = slot.breakSlot(turn)
    if (frozen !== null) {
      audit?.('slot-break', {
        turn,
        gen: frozen.gen,
        items: frozen.items.length,
        tokens: frozen.tokens,
      })
    }
  }

  return {
    recalled: hits.length,
    accepted,
    skipped: accepted === 0 ? 'rejected-by-budget-or-value' : '',
    decisions: outcome.decisions.map((decision) => ({
      id: decision.id,
      decision: decision.decision,
      value: decision.value,
      tokens: decision.tokens,
    })),
    // 越界观测（P1-2）：只有真的越过 deadline 时才带这个字段。
    ...(timeoutObservation === undefined ? {} : { timeout: timeoutObservation }),
  }
}

/**
 * 计算当前槽的内容摘要（供 `memory_stats`）。
 *
 * @param {InjectionSlot} slot
 * @returns {Record<string, unknown>}
 */
export function slotSummary(slot) {
  /** @type {Record<string, number>} */
  const kinds = {}
  for (const item of slot.items) kinds[item.kind] = (kinds[item.kind] ?? 0) + 1
  return {
    gen: slot.gen,
    items: slot.items.length,
    tokens: slot.tokens,
    remaining: slot.remaining,
    /**
     * 剩余的精确值（可为负）与三值状态（U-P2-03）。
     *
     * `remaining` 已把负数夹成 0，于是「刚好用满」与「超了被截断」看起来
     * 一样。排障时后者才是真问题 —— 它说明门槛或预算配得不对。
     *
     * `budgetState` 另外给出 `'unknown'`（token 数不可用）：
     * 不允许把"不知道"说成"装得下"。
     */
    remainingExact: slot.remainingExact,
    budgetState: slot.budgetState,
    consumedTokens: slot.consumedTokens,
    churnedTokens: slot.churnedTokens,
    kinds,
  }
}
