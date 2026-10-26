/**
 * Z4 —— 溢出管理。
 *
 * ## 它解决什么
 *
 * R 段（会话历史）会一直增长，直到撑爆上下文。v6.0 的 Z4 规定：预算耗尽时
 * 执行**转移**——把 R 窗口外最旧的那部分转成 S0 摘要，让 R 回到预算内。
 *
 * ## 为什么不能只看"上下文快满了"
 *
 * 宿主的 `compaction-basic` 已经有一个基于上下文压力的策略（默认在 0.8×W
 * 触发）。如果我们再按"快满了"判断，两者会互相抢：一方刚压完，另一方
 * 立刻再压一次，而每次压缩都是一次整段失效。
 *
 * 所以本模块的判据是**R 窗口自己的预算**，而不是模型上下文窗口。两者是
 * 不同的概念：
 *
 *   - 上下文窗口是硬限制（超了请求直接失败）
 *   - R 预算是一个**成本选择**（R 越大，每轮重算越贵）
 *
 * 用户可以把 R 预算设得远小于上下文窗口——那时 Z4 会比宿主压缩更早动手，
 * 这是刻意的：**在还能优雅转移时转移，而不是等到被迫压缩**。
 *
 * ## 三条克制规则
 *
 * ### 1. 冷却期
 *
 * 一次转移后至少等 `cooldownTurns` 轮。压缩的收益要几轮才体现出来，立刻
 * 再压等于白花一次失效代价。
 *
 * ### 2. 让位于宿主压缩
 *
 * 最近 `hostCompactionCooldownTurns` 轮内发生过 compaction checkpoint，就
 * 不自己动手——它已经做了同样的事，而且它的摘要质量通常更好。
 *
 * ### 3. 只在有开放轮次时动手
 *
 * `compactRegion` 要求事件被包在一个 turn 内（宿主的硬约束）。在
 * `turn-stopping` 之后动手会直接失败。
 *
 * ## 转移之后 S0 会免费更新
 *
 * `compactRegion` 完成后会写一条 `compact-checkpoint` 消息，里面就是新的
 * 摘要。`digest` 模块会复用它——所以一次转移同时完成了"缩小 R"和"更新 S0"
 * 两件事，不需要额外的模型调用。
 *
 * @module
 */

/** 默认的 R 窗口预算（token）。0 表示"不设自己的预算，交给宿主压缩"。 */
export const DEFAULT_WINDOW_BUDGET = 0

/** 默认触发比例：R 超过预算的这个比例就转移。 */
export const DEFAULT_TRIGGER_RATIO = 0.85

/** 默认冷却期（轮）。 */
export const DEFAULT_COOLDOWN_TURNS = 5

/** 默认的"让位于宿主压缩"窗口（轮）。 */
export const DEFAULT_HOST_COOLDOWN_TURNS = 3

/**
 * 估算 R 段当前的 token 数。
 *
 * `promptTokens` 是本轮实际发出的 prompt 总量（来自 usage），我们自己各段
 * 的长度已知，相减即得 R。**减去 outputReserve**：输出预留不算 R。
 *
 * 估不出来时返回 `null`——**不猜**。猜错会让 Z4 在不该动手时动手。
 *
 * @param {object} input
 * @param {number} input.promptTokens 本轮 prompt 总量。
 * @param {number} [input.outputReserve] 输出预留（token）。
 * @param {Record<string, number>} [input.layout] 我们自己各段的 token 数。
 * @returns {number | null}
 */
export function estimateWindowTokens(input) {
  if (!Number.isFinite(input.promptTokens) || input.promptTokens <= 0) return null
  const layout = input.layout ?? {}
  let own = 0
  for (const value of Object.values(layout)) {
    if (Number.isFinite(value)) own += value
  }
  const reserve = Number.isFinite(input.outputReserve) ? Number(input.outputReserve) : 0
  const window = input.promptTokens - own - reserve
  return window > 0 ? window : 0
}

/**
 * 判断是否该执行一次转移。
 *
 * @param {object} input
 * @param {number} input.windowTokens 当前 R 段 token 数。
 * @param {number} input.budgetTokens R 预算；`<= 0` 表示不设预算。
 * @param {number} input.currentTurn
 * @param {number} input.lastTransferTurn 上次转移的轮次（没转过传 -1）。
 * @param {number} input.lastHostCompactionTurn 上次宿主压缩的轮次（没见过传 -1）。
 * @param {boolean} input.canCompact 宿主是否提供了 compactRegion。
 * @param {boolean} input.inOpenTurn 当前是否在开放轮次内。
 * @param {number} [input.triggerRatio]
 * @param {number} [input.cooldownTurns]
 * @param {number} [input.hostCooldownTurns]
 * @returns {{ transfer: boolean, reason: string }}
 */
export function shouldTransfer(input) {
  if (!Number.isFinite(input.budgetTokens) || input.budgetTokens <= 0) {
    return { transfer: false, reason: 'no window budget is configured; host compaction owns overflow handling' }
  }
  if (!input.canCompact) {
    return { transfer: false, reason: 'the host does not expose ctx.compaction.compactRegion' }
  }
  if (!input.inOpenTurn) {
    return { transfer: false, reason: 'compaction requires an open turn; deferring to the next turn' }
  }

  const ratio = Number.isFinite(input.triggerRatio) ? Number(input.triggerRatio) : DEFAULT_TRIGGER_RATIO
  const cooldown = Number.isFinite(input.cooldownTurns) ? Number(input.cooldownTurns) : DEFAULT_COOLDOWN_TURNS
  const hostCooldown = Number.isFinite(input.hostCooldownTurns)
    ? Number(input.hostCooldownTurns)
    : DEFAULT_HOST_COOLDOWN_TURNS

  // 让位于宿主压缩：它刚做过同样的事，而且做得更好。
  if (input.lastHostCompactionTurn >= 0 && input.currentTurn - input.lastHostCompactionTurn < hostCooldown) {
    return {
      transfer: false,
      reason: `host compaction ran ${input.currentTurn - input.lastHostCompactionTurn} turn(s) ago; standing down`,
    }
  }
  if (input.lastTransferTurn >= 0 && input.currentTurn - input.lastTransferTurn < cooldown) {
    return {
      transfer: false,
      reason: `last transfer was ${input.currentTurn - input.lastTransferTurn} turn(s) ago; cooldown is ${cooldown}`,
    }
  }
  if (!Number.isFinite(input.windowTokens)) {
    return { transfer: false, reason: 'the R window size could not be estimated from this turn' }
  }

  const threshold = input.budgetTokens * ratio
  if (input.windowTokens < threshold) {
    return {
      transfer: false,
      reason: `R window holds ${Math.round(input.windowTokens)} tokens, below the ${Math.round(threshold)} trigger`,
    }
  }
  return {
    transfer: true,
    reason: `R window holds ${Math.round(input.windowTokens)} tokens, above the ${Math.round(threshold)} trigger`,
  }
}

/**
 * 从 surface 节点里选出可以安全压缩的最旧区间。
 *
 * 约束来自宿主：切割点必须是**工具配对平衡**的边界，否则 `compactRegion`
 * 会直接拒绝。
 *
 * 策略：取最旧的一批节点，但要保证：
 *   - 不包含最后 `keepRecent` 个节点（那些是当前工作上下文）
 *   - 结束于一个平衡边界
 *
 * @param {readonly { seq: number, type: string, toolCalls?: number }[]} nodes
 * @param {object} [options]
 * @param {number} [options.keepRecent] 尾部保留多少个节点不做压缩。
 * @param {number} [options.minNodes] 少于这么多节点就不值得压。
 * @returns {{ startSeq: number, endSeq: number, count: number } | null}
 */
export function planTransfer(nodes, options = {}) {
  const keepRecent = Number.isFinite(options.keepRecent) ? Number(options.keepRecent) : 6
  const minNodes = Number.isFinite(options.minNodes) ? Number(options.minNodes) : 4
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  const usable = nodes.length - keepRecent
  if (usable < minNodes) return null

  // 从 0 向后找**最后一个**平衡边界（在 usable 范围内）。
  // 取较长的区间：一次压缩得越多，回收得越多，冷却期也越有性价比。
  let pending = 0
  let bestEnd = -1
  for (let index = 0; index < usable; index += 1) {
    const node = nodes[index]
    if (node.type === 'assistant/message') {
      pending += typeof node.toolCalls === 'number' && node.toolCalls > 0 ? node.toolCalls : 0
      continue
    }
    if (node.type === 'tool/result') {
      if (pending > 0) pending -= 1
      if (pending === 0) bestEnd = index
      continue
    }
    if (pending === 0) bestEnd = index
  }
  if (bestEnd < minNodes - 1) return null

  return {
    startSeq: nodes[0].seq,
    endSeq: nodes[bestEnd].seq,
    count: bestEnd + 1,
  }
}

/**
 * 执行一次转移。
 *
 * **永不抛错**：失败只返回原因。压缩失败的原因很多（不平衡的边界、另一个
 * 压缩正在进行、会话已结束），每一种都是常规情况而不是缺陷。
 *
 * @param {object} input
 * @param {any} input.compactRegion 宿主的 `compactRegion` 绑定。
 * @param {any} input.agent 当前 agent。
 * @param {number} input.startSeq
 * @param {number} input.endSeq
 * @returns {Promise<{ ok: boolean, detail?: string }>}
 */
export async function performTransfer(input) {
  try {
    await input.compactRegion(input.startSeq, input.endSeq, input.agent)
    return { ok: true }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, detail }
  }
}

/**
 * Z4 的运行时状态。
 */
export class OverflowState {
  constructor() {
    /** @type {number} 上次转移的轮次。 */
    this.lastTransferTurn = -1
    /** @type {number} 上次看到宿主压缩的轮次。 */
    this.lastHostCompactionTurn = -1
    /** @type {number} 转移次数。 */
    this.transfers = 0
    /** @type {number} 失败次数。 */
    this.failures = 0
    /** @type {number} 因冷却/让位而跳过的次数。 */
    this.skips = 0
    /** @type {string | null} 最近一次决定的原因。 */
    this.lastReason = null
    /** @type {number | null} 最近一次估算出的 R 窗口大小。 */
    this.lastWindowTokens = null
  }

  /**
   * 记录一次宿主压缩。
   * @param {number} turn
   */
  noteHostCompaction(turn) {
    this.lastHostCompactionTurn = turn
  }

  /**
   * 记录一次转移结果。
   * @param {object} input
   * @param {boolean} input.ok
   * @param {number} input.turn
   * @param {string} [input.detail]
   */
  noteTransfer(input) {
    if (input.ok) {
      this.lastTransferTurn = input.turn
      this.transfers += 1
      this.lastReason = 'transferred'
    } else {
      this.failures += 1
      this.lastReason = input.detail ?? 'transfer failed'
    }
  }

  /** 诊断信息。 */
  describe() {
    return {
      transfers: this.transfers,
      failures: this.failures,
      skips: this.skips,
      lastTransferTurn: this.lastTransferTurn,
      lastHostCompactionTurn: this.lastHostCompactionTurn,
      lastWindowTokens: this.lastWindowTokens === null ? null : Math.round(this.lastWindowTokens),
      lastReason: this.lastReason,
      note: 'Z4 transfers only when an R budget is configured, and stands down while host compaction is active',
    }
  }
}
