/**
 * `rTakeover` —— R 段批对齐重排。
 *
 * ## 为什么这是六项里最需要谨慎的一项
 *
 * DSH 的 R 段（会话历史）由框架逐条 append。我们不改它，默认只能**观测**
 * I3 违规（"窗口没有按整批前进"）。开启本项意味着用
 * `surfaceOp: { op: 'replace', startSeq, endSeq }` 主动重写历史的分段点。
 *
 * 而 DSH 的 KV cache 语义明确写着：**replace 会从第一个被遮蔽的消息起失效**。
 * 也就是说，重排**本身**就付一次整段失效的代价。
 *
 * 因此本 feature 的核心设计约束是：
 *
 * > **绝不主动制造一次失效去换取未来的收益。只在本来就必然变异的轮次顺手做。**
 *
 * 那笔账才算得平：如果本轮已经因为上下文溢出 / 用户请求压缩而必须付一次
 * 变异代价，那么在同一轮里顺手把 R 排成批对齐形式，边际成本接近零，而之后
 * 若干轮都能享受整批滑出的好处。
 *
 * ## 批的定义
 *
 * v6.0 §8.3.1 给出三个条件取首个可达者：
 *   ① 一次工具调用往返完成（`tool/call` + `tool/result` 配对闭合）
 *   ② 一个语义阶段结束（需要外部信号）
 *   ③ 固定 K 轮 / K token（兜底）
 *
 * 本实现取 ① 与 ③。② 需要"阶段"这个概念，DSH 里没有对应的可靠信号——
 * 用猜测代替会制造不稳定的批边界，比没有更糟。
 *
 * ## 回收期计量
 *
 * 每次重排记录：代价（本次重排使多少 token 失效）、预计回收（每轮省下多少
 * 重算 token）、回收期（代价 / 每轮收益）。若连续若干次重排的回收期都长于
 * 会话剩余寿命，说明这个 feature 在亏钱，应当报 `degraded` 而不是继续做。
 *
 * @module
 */

import { unavailableFromError } from '../../contracts/index.js'
import { reasonOf } from '../shared/math.js'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'rTakeover'

/** 一次重排最多处理多少个 surface 节点（防止在长会话上做昂贵扫描）。 */
export const MAX_SCAN_NODES = 400

/**
 * 一个 surface 节点的最小描述。
 *
 * @typedef {object} SurfaceNode
 * @property {number} seq
 * @property {string} type
 */

/**
 * 一个"批"的候选区间。
 *
 * @typedef {object} BatchSpan
 * @property {number} startSeq 批的起始 seq（含）。
 * @property {number} endSeq 批的结束 seq（含）。
 * @property {number} startIndex 在 surface 里的位置。
 * @property {number} endIndex 在 surface 里的位置。
 */

/**
 * 按"工具调用往返"切分批。
 *
 * ## 平衡性判定为什么要看 `toolCalls`
 *
 * `assistant/message` 节点**不一定**包含工具调用（普通回答也是这一类型）。
 * 如果按类型一刀切地把每个 assistant 消息都算作"待闭合"，那么任何一次
 * 普通回答都会留下一个永远无法闭合的 pending，从而让**尾批被静默丢弃**——
 * 而尾批恰恰是 R 窗口里最新的那段，最该被正确计量的部分。
 *
 * 所以这里要求节点**显式给出** `toolCalls` 数量。取不到时按 0 处理
 * （宁可把边界判得宽松一点，也不要因一个未闭合的假象丢掉整段尾部）。
 * 真正的平衡性最终由宿主的 `compactRegion` 校验兜底——它会在非法切割点上
 * 直接抛错，我们这边判错只会导致一次失败尝试，不会产生非法 surface。
 *
 * @param {readonly SurfaceNode[]} nodes
 * @returns {BatchSpan[]}
 */
/**
 * 按工具往返把节点切成 span。
 *
 * @unimplemented(U-FIX-01) 批切分从 node 0 起算（`startIndex = 0`），
 * 于是首个 span 的 `startSeq` 就是 node 0，会触发宿主
 * `assertSystemHeadRewrite` 抛错。该 feature **默认关闭**故未触发，
 * 一启用即中招。修法：显式跳过 node 0，或断言 `startSeq !== nodes[0].seq`。
 *
 * @unimplemented(U-FIX-02) 无同轮触发哨兵：同一 turn 内会反复尝试
 * 必然失败的操作，写一堆 detail 把真实原因埋掉。修法：加 turn 号哨兵，
 * 同一 turn 只尝试一次。
 *
 * 两条都记在 docs/未完成清单.md §六。
 */
export function splitByToolRoundTrip(nodes) {
  /** @type {BatchSpan[]} */
  const spans = []
  let pending = 0
  let startIndex = 0

  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (node.type === 'assistant/message') {
      const calls = typeof node.toolCalls === 'number' && node.toolCalls > 0 ? node.toolCalls : 0
      pending += calls
      // 一次不含工具调用的 assistant 消息若闭合了待处理项之外的序列，
      // 它本身就是"一个语义阶段"的天然结尾。但此时不能立即切——后面可能
      // 还有同轮的工具结果。留给下一次边界判断收束。
      continue
    }
    if (node.type === 'tool/result') {
      if (pending > 0) pending -= 1
      if (pending === 0) {
        spans.push({
          startSeq: nodes[startIndex].seq,
          endSeq: node.seq,
          startIndex,
          endIndex: index,
        })
        startIndex = index + 1
      }
      continue
    }
    if (node.type === 'user/message' || node.type === 'system/message' || node.type === 'developer/message') {
      // 用户/系统消息是天然边界（前提是没有未闭合的工具调用）。
      //
      // 两个动作：先把 `startIndex..index-1` 收束成一个批，然后在**当前这条
      // 消息**上开新批。不切在 `index + 1`：用户消息是下一轮任务的起点，
      // 留在上一个批里会让批跨越轮次边界，整批淘汰就会连带丢掉新任务上下文。
      if (pending === 0) {
        if (index > startIndex) {
          spans.push({
            startSeq: nodes[startIndex].seq,
            endSeq: nodes[index - 1].seq,
            startIndex,
            endIndex: index - 1,
          })
        }
        startIndex = index
      }
    }
  }

  // 尾批：从 startIndex 到末尾。
  //
  // 这一段之前漏掉是个真实缺陷：末尾的 user + 普通回答不产生任何工具往返，
  // 也走不到下一次边界判断，于是整段被静默丢弃——「最新的那一批」永远不
  // 进入切分，而它恰恰最该被正确计量。
  if (startIndex < nodes.length && pending === 0) {
    spans.push({
      startSeq: nodes[startIndex].seq,
      endSeq: nodes[nodes.length - 1].seq,
      startIndex,
      endIndex: nodes.length - 1,
    })
  }
  return spans
}

/**
 * 选择应该丢弃的最旧批 —— 用于让 R 窗口回到预算内。
 *
 * 策略：**整批**丢弃，且只丢到刚好进入预算为止（不做多余丢弃）。
 * 从最旧开始：越旧的内容价值越低（记忆的 recency 衰减）。
 *
 * @param {readonly BatchSpan[]} spans
 * @param {readonly number[]} tokensPerSpan 每个批的 token 数（与 spans 同序）。
 * @param {number} budget 目标预算。
 * @returns {{ dropCount: number, remainingTokens: number }}
 */
export function planBatchEviction(spans, tokensPerSpan, budget) {
  let total = 0
  for (const tokens of tokensPerSpan) total += tokens
  let dropCount = 0
  while (total > budget && dropCount < spans.length) {
    total -= tokensPerSpan[dropCount]
    dropCount += 1
  }
  return { dropCount, remainingTokens: total }
}

/**
 * 判断"是否值得在本轮顺手重排"。
 *
 * @param {object} input
 * @param {boolean} input.mutationHappening 本轮是否本来就要发生一次 surface 变异。
 * @param {number} input.i3Violations 最近观测到的 I3 违规计数。
 * @param {number} input.streakThreshold 连续违规阈值（`trigger: 'streak'` 时使用）。
 * @param {'on-mutation'|'streak'} input.trigger 触发策略。
 * @param {number} input.estimatedCost 预计重排代价（token）。
 * @param {number} input.expectedGain 预计每轮收益（token）。
 * @param {number} input.estimatedRemainingTurns 预计剩余轮数。
 * @returns {{ proceed: boolean, reason: string }}
 */
export function shouldRebalance(input) {
  if (input.trigger === 'streak') {
    if (input.i3Violations < input.streakThreshold) {
      return {
        proceed: false,
        reason: `only ${input.i3Violations} I3 violation(s); streak trigger needs ${input.streakThreshold}`,
      }
    }
  } else if (!input.mutationHappening) {
    // 默认策略：搭便车。没有正在发生的变异，就不制造一次新的失效。
    return {
      proceed: false,
      reason: 'no surface mutation is happening this turn; rTakeover never creates a failure on its own (trigger: on-mutation)',
    }
  }

  // 即便触发了，也要做成本收益判定：回收期必须短于预计剩余寿命。
  if (input.expectedGain <= 0) {
    return { proceed: false, reason: 'expected per-turn gain is zero; rebalancing would never pay back' }
  }
  const paybackTurns = input.estimatedCost / input.expectedGain
  if (paybackTurns > input.estimatedRemainingTurns) {
    return {
      proceed: false,
      reason:
        `payback period ${paybackTurns.toFixed(1)} turns exceeds the estimated remaining ${input.estimatedRemainingTurns} turns; ` +
        'rebalancing now would cost more than it saves',
    }
  }
  return { proceed: true, reason: `payback period ${paybackTurns.toFixed(1)} turns is within the remaining session` }
}

/**
 * rTakeover 的运行时状态。
 */
export class TakeoverState {
  constructor() {
    /** @type {number} 累计重排次数。 */
    this.attempts = 0
    /** @type {number} 成功次数。 */
    this.succeeded = 0
    /** @type {number} 失败次数。 */
    this.failed = 0
    /** @type {number} 累计代价（token）。 */
    this.totalCost = 0
    /** @type {number} 累计收益（token）。 */
    this.totalGain = 0
    /** @type {number} 观测到的 I3 违规计数。 */
    this.i3Violations = 0
    /** @type {string[]} 最近的决定理由（最多 10 条）。 */
    this.history = []
    /** @type {number} 连续回收期过长的次数（用于自我降级）。 */
    this.unprofitableStreak = 0
  }

  /** 记录一次观测到的 I3 违规。 */
  noteI3Violation() {
    this.i3Violations += 1
  }

  /**
   * 记录一次决定。
   * @param {string} reason
   * @param {boolean} proceeded
   */
  noteDecision(reason, proceeded) {
    this.attempts += proceeded ? 1 : 0
    this.history.push(`${proceeded ? 'GO' : 'SKIP'}: ${reason}`)
    if (this.history.length > 10) this.history.shift()
  }

  /**
   * 记录一次执行结果。
   * @param {object} input
   * @param {boolean} input.ok
   * @param {number} [input.cost]
   * @param {number} [input.gain]
   * @param {string} [input.detail]
   */
  noteResult(input) {
    if (input.ok) {
      this.succeeded += 1
      this.unprofitableStreak = 0
    } else {
      this.failed += 1
      // 执行失败本身也是"亏"：它付了代价却没换来对齐。
      this.unprofitableStreak += 1
    }
    if (typeof input.cost === 'number') this.totalCost += input.cost
    if (typeof input.gain === 'number') this.totalGain += input.gain
    if (input.detail !== undefined) this.history.push(`RESULT: ${input.detail}`)
  }

  /** 描述（供 memory_stats）。 */
  describe() {
    const net = this.totalGain - this.totalCost
    return {
      attempts: this.attempts,
      succeeded: this.succeeded,
      failed: this.failed,
      i3ViolationsObserved: this.i3Violations,
      totalCostTokens: this.totalCost,
      totalGainTokens: this.totalGain,
      netTokens: net,
      unprofitableStreak: this.unprofitableStreak,
      history: [...this.history],
      note:
        'rTakeover only rebalances on turns that already mutate the surface; a replace invalidates the prefix from the first shadowed message, so it never manufactures a failure on its own',
    }
  }
}

/** @type {TakeoverState | null} */
let active = null

/**
 * 取当前激活的 takeover 状态。
 * @returns {TakeoverState | null}
 */
export function getActive() {
  return active
}

/**
 * 执行一次重排。
 *
 * 通过 `ctx.compactRegion`（若宿主提供）完成实际的 surface 操作。本函数
 * **不自己调用 `session.append`**：`compactRegion` 已经处理了工具配对平衡、
 * 压缩锁、边界校验，自己拼 `surfaceOp` 要重复实现这些且有遗漏风险。
 *
 * @param {any} ctx
 * @param {object} request
 * @param {number} request.startSeq
 * @param {number} request.endSeq
 * @param {any} request.agent
 * @returns {Promise<{ ok: boolean, detail?: string }>}
 */
async function performRebalance(ctx, request) {
  const compactRegion = ctx.compactRegion
  if (typeof compactRegion !== 'function') {
    return { ok: false, detail: 'the host does not expose ctx.compactRegion; surface rewrite is unavailable' }
  }
  try {
    await compactRegion(request.startSeq, request.endSeq, request.agent)
    return { ok: true }
  } catch (error) {
    return { ok: false, detail: reasonOf(error) }
  }
}

/**
 * 激活。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, trigger?: 'on-mutation'|'streak', streakThreshold?: number, thetaBreakRatio?: number } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const state = new TakeoverState()
    active = state

    const host = /** @type {any} */ (ctx)
    if (typeof host.compactRegion !== 'function') {
      return {
        state: 'degraded',
        reason:
          'rTakeover is monitoring I3 violations only: this composition does not expose ctx.compactRegion, ' +
          'so the surface cannot be rewritten. Violations are still recorded in the audit log.',
      }
    }
    if (typeof host.surfaceNodes !== 'function') {
      return {
        state: 'degraded',
        reason:
          'rTakeover cannot read the session surface (ctx.surfaceNodes is unavailable); ' +
          'it can only record that I3 reconciliation is wanted, not perform it',
      }
    }
    return { state: 'ok' }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {
  active = null
}

/**
 * 供门面调用的入口：尝试在本轮做一次重排。
 *
 * 把"决策"与"执行"分开，是因为决策是纯函数（可测），而执行需要宿主能力。
 *
 * @param {object} input
 * @param {any} input.ctx 宿主上下文（需提供 compactRegion / surfaceNodes / agent）。
 * @param {boolean} input.mutationHappening
 * @param {number} input.windowBudget R 窗口预算（token）。
 * @param {number} input.estimatedRemainingTurns
 * @param {number} input.tokenPerNode 每个节点的平均 token 估计。
 * @returns {Promise<{ proceeded: boolean, reason: string }>}
 */
export async function tryRebalance(input) {
  const state = active
  if (state === null || state.unconsumable === true) return { proceeded: false, reason: 'rTakeover is not active' }
  if (state.unprofitableStreak >= 3) {
    return { proceeded: false, reason: 'stopped after 3 unprofitable attempts; see the audit log' }
  }

  const nodes = input.ctx.surfaceNodes()
  const spans = splitByToolRoundTrip(nodes.slice(-MAX_SCAN_NODES))
  if (spans.length < 2) {
    return { proceeded: false, reason: `only ${spans.length} batch(es) on the surface; nothing to align` }
  }

  const tokensPerSpan = spans.map((span) => (span.endIndex - span.startIndex + 1) * input.tokenPerNode)
  const totalTokens = tokensPerSpan.reduce((sum, tokens) => sum + tokens, 0)
  if (totalTokens <= input.windowBudget) {
    return { proceeded: false, reason: `R window holds ${totalTokens} tokens, within the ${input.windowBudget} budget` }
  }

  const plan = planBatchEviction(spans, tokensPerSpan, input.windowBudget)
  if (plan.dropCount === 0) {
    return { proceeded: false, reason: 'no whole batch can be dropped to fit the budget' }
  }

  // 代价 = 被重写的区间长度（那些 token 会全部失效）。
  const dropEnd = spans[plan.dropCount - 1]
  const dropStart = spans[0]
  const estimatedCost = tokensPerSpan.slice(0, plan.dropCount).reduce((sum, tokens) => sum + tokens, 0)
  // 收益 = 之后每轮不再需要逐条滑出的量（近似为摊薄的批大小）。
  const expectedGain = Math.max(0, Math.round(estimatedCost / Math.max(1, plan.dropCount)))

  const verdict = shouldRebalance({
    mutationHappening: input.mutationHappening,
    i3Violations: state.i3Violations,
    streakThreshold: 3,
    trigger: 'on-mutation',
    estimatedCost,
    expectedGain,
    estimatedRemainingTurns: input.estimatedRemainingTurns,
  })
  state.noteDecision(verdict.reason, verdict.proceed)
  if (!verdict.proceed) return { proceeded: false, reason: verdict.reason }

  const result = await performRebalance(input.ctx, {
    startSeq: dropStart.startSeq,
    endSeq: dropEnd.endSeq,
    agent: input.ctx.agent,
  })
  state.noteResult({ ok: result.ok, cost: result.ok ? estimatedCost : 0, gain: result.ok ? expectedGain : 0, detail: result.detail })
  return { proceeded: result.ok, reason: result.ok ? `dropped ${plan.dropCount} whole batch(es)` : (result.detail ?? 'rebalance failed') }
}
