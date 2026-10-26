/**
 * `decay` —— 记忆权重衰减。
 *
 * ## 语义边界（用户明确裁定：有衰减机制，但不自动删除）
 *
 * 衰减**只调 `weight`，不改 `status`**：
 *
 *   - `weight` 低 → 入选优先级低 → 自然滑出注入槽
 *   - 但它仍然 `active`，`recall` 仍然**查得到**
 *   - 只有尾部淘汰或槽批断才让它从 prompt 里消失
 *
 * 为什么这样设计：harness 的原则 11 要求「会话历史与记忆长期保留」。自动
 * 删除会让"我们曾经知道什么"变成不可追溯的事，而这个系统最有价值的恰恰
 * 是它的可追溯性。
 *
 * ## 衰减函数
 *
 * 用**按轮次的指数半衰期**，不是按挂钟时间：
 *
 * ```
 * weight = 0.5 ^ (ageTurns / halfLifeTurns)
 * ```
 *
 * 为什么按轮次而不是时间：
 *   1. 确定性（§4.6 禁止时钟进入决策）；
 *   2. 轮次更贴近"上下文相关性"的真实衰减——对话是按轮次组织的，模型看到
 *      的也是轮次，不是秒。
 *
 * 半衰期取 `KIND_POLICY[kind].halfLifeTurns`；`null` 表示永不衰减（事实、
 * 偏好、坑）。配置里的规则可以覆盖单类的半衰期。
 *
 * ## 权重写回是幂等的
 *
 * 计算用的是**绝对**公式 `0.5^(age/halfLife)`，只依赖 age，不是"在上一轮
 * 权重上再乘一次"。这让运算是幂等的：进程崩溃后重跑调度不会让权重被衰减
 * 两次。这条性质很重要——衰减不可逆，重复应用会静默地把记忆压到地板。
 *
 * @module
 */

import { KIND_POLICY, MEMORY_KINDS, unavailableFromError } from '../../contracts/index.js'
import { isMemoryKind } from '../../contracts/index.js'
import { clamp01 } from '../../core/order.js'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'decay'

/**
 * 一条衰减规则的解析结果。
 *
 * @typedef {object} DecayRule
 * @property {string} kind 记忆类型；`'*'` 表示应用于全部类型。
 * @property {number | null} halfLifeTurns 半衰期；`null` 表示不衰减此类。
 * @property {number} floor 权重下限（低于它时钳住，不继续趋零）。
 */

/**
 * 解析配置里的规则列表。
 *
 * 设计取舍：**坏规则只跳过它自己，不影响其他规则**。理由与 fail-open 一致：
 * 用户写错一行规则不该让整个衰减功能失效。被跳过的规则会出现在 `degraded`
 * 的原因里，让用户知道要去修。
 *
 * @param {unknown} raw `config.features.decay.rules`
 * @returns {{ rules: DecayRule[], skipped: string[] }}
 */
export function parseRules(raw) {
  /** @type {DecayRule[]} */
  const rules = []
  /** @type {string[]} */
  const skipped = []
  if (!Array.isArray(raw)) return { rules, skipped }

  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object') {
      skipped.push(`rule[${index}]: not an object`)
      continue
    }
    const record = /** @type {Record<string, unknown>} */ (item)
    const kindRaw = record.kind ?? '*'
    if (kindRaw !== '*' && !isMemoryKind(kindRaw)) {
      skipped.push(`rule[${index}]: unknown kind ${JSON.stringify(kindRaw)}`)
      continue
    }
    const halfLife = record.halfLifeTurns
    if (halfLife !== null && (typeof halfLife !== 'number' || !Number.isFinite(halfLife) || halfLife <= 0)) {
      skipped.push(`rule[${index}]: halfLifeTurns must be a positive number, got ${JSON.stringify(halfLife)}`)
      continue
    }
    const floor = record.floor
    if (floor !== undefined && (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1)) {
      skipped.push(`rule[${index}]: floor must be within [0, 1], got ${JSON.stringify(floor)}`)
      continue
    }
    rules.push({
      kind: /** @type {any} */ (kindRaw),
      halfLifeTurns: /** @type {any} */ (halfLife),
      floor: typeof floor === 'number' ? floor : 0,
    })
  }
  return { rules, skipped }
}

/**
 * 为每一类解析出最终生效的半衰期。
 *
 * 优先级：**通配规则 < 具体规则 < 都不存在时用 `KIND_POLICY` 的默认值**。
 * 注意这里"具体规则覆盖通配规则"的顺序是刻意的：用户写
 * `[{kind:'*', halfLifeTurns: 100}, {kind:'preference', halfLifeTurns: null}]`
 * 表达的是"默认 100 轮衰减，但偏好永不衰减"。
 *
 * @param {readonly DecayRule[]} rules
 * @returns {Record<string, number | null>}
 */
export function resolveHalfLives(rules) {
  /** @type {Record<string, number | null>} */
  const out = {}
  for (const kind of MEMORY_KINDS) {
    out[kind] = KIND_POLICY[kind].halfLifeTurns
  }
  const wildcard = rules.filter((rule) => rule.kind === '*')
  const specific = rules.filter((rule) => rule.kind !== '*')
  for (const rule of wildcard) {
    for (const kind of MEMORY_KINDS) out[kind] = rule.halfLifeTurns
  }
  for (const rule of specific) {
    out[rule.kind] = rule.halfLifeTurns
  }
  return out
}

/**
 * 为一类解析出权重下限。
 * @param {readonly DecayRule[]} rules
 * @param {string} kind
 * @returns {number}
 */
export function resolveFloor(rules, kind) {
  let floor = 0
  for (const rule of rules) {
    if (rule.kind === '*' || rule.kind === kind) floor = rule.floor
  }
  return floor
}

/**
 * 计算单个条目的新权重。
 *
 * @param {object} input
 * @param {number} input.currentTurn 当前轮次。
 * @param {number} input.createdTurn 条目创建时的轮次。
 * @param {number | null} input.halfLifeTurns 半衰期；`null` 表示不衰减。
 * @param {number} [input.floor] 权重下限。
 * @returns {number} 新权重，恒在 [floor, 1]。
 */
export function decayWeight(input) {
  const age = Math.max(0, input.currentTurn - input.createdTurn)
  const floor = clamp01(input.floor ?? 0)
  if (input.halfLifeTurns === null || !Number.isFinite(input.halfLifeTurns) || input.halfLifeTurns <= 0) {
    return 1
  }
  if (age === 0) return Math.max(floor, 1)
  const absolute = Math.pow(0.5, age / input.halfLifeTurns)
  return Math.max(floor, clamp01(absolute))
}

/**
 * decay 的运行时状态。
 */
export class DecayScheduler {
  /**
   * @param {object} options
   * @param {import('../../contracts/index.js').FeatureContext} options.ctx
   * @param {{ enabled?: boolean, rules?: unknown[] }} options.cfg
   */
  constructor(options) {
    /** @type {import('../../contracts/index.js').FeatureContext} */
    this.ctx = options.ctx
    /** @type {DecayRule[]} */
    this.rules = []
    /** @type {string[]} */
    this.skipped = []
    /** @type {Record<string, number | null>} */
    this.halfLives = {}
    /** @type {boolean} */
    this.active = false
    /** @type {number} 上次执行的轮次（避免同一轮重复扫描）。 */
    this.lastAppliedTurn = -1
    /** @type {number} 累计被调整的条目数（诊断用）。 */
    this.adjustedTotal = 0

    const parsed = parseRules(options.cfg?.rules)
    this.rules = parsed.rules
    this.skipped = parsed.skipped
    this.halfLives = resolveHalfLives(this.rules)
  }

  /**
   * 计算一批条目应得的新权重。
   *
   * **纯函数**：不写库、不读时钟。调用方拿到结果后自己决定何时写回。
   * 这样测试与回放都不需要真实数据库。
   *
   * @param {readonly { addr: string, kind: string, createdTurn: number, weight: number }[]} entries
   * @param {number} currentTurn
   * @returns {{ addr: string, weight: number, changed: boolean }[]}
   */
  plan(entries, currentTurn) {
    /** @type {{ addr: string, weight: number, changed: boolean }[]} */
    const out = []
    for (const entry of entries) {
      if (!isMemoryKind(entry.kind)) continue
      const halfLife = this.halfLives[entry.kind] ?? null
      const next = decayWeight({
        currentTurn,
        createdTurn: entry.createdTurn,
        halfLifeTurns: halfLife,
        floor: resolveFloor(this.rules, entry.kind),
      })
      // 用 1e-6 的容差判"是否变化"：浮点严格相等会让几乎所有条目每轮都被
      // 判为"变化"，导致无意义的写回。
      const changed = Math.abs(next - entry.weight) > 1e-6
      out.push({ addr: entry.addr, weight: next, changed })
    }
    return out
  }

  /**
   * 描述当前配置的生效情况（供 `memory_stats` 展示）。
   * @returns {Record<string, unknown>}
   */
  describe() {
    return {
      active: this.active,
      rules: this.rules.length,
      skipped: [...this.skipped],
      halfLives: { ...this.halfLives },
      lastAppliedTurn: this.lastAppliedTurn,
      adjustedTotal: this.adjustedTotal,
      note: 'decay lowers injection priority only; it never removes records',
    }
  }
}

/**
 * 当前激活的调度器（供门面在每轮结束时驱动）。
 *
 * 用模块级变量而不是从注册表里取：注册表持有的是**状态快照**（用于报告），
 * 而门面需要的是**行为入口**。两者职责不同，不合并。
 *
 * @type {DecayScheduler | null}
 */
let activeScheduler = null

/**
 * 取当前生效的调度器。
 * @returns {DecayScheduler | null}
 */
export function getScheduler() {
  return activeScheduler
}

/**
 * 激活。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, rules?: unknown[] } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const scheduler = new DecayScheduler({ ctx, cfg })
    if (scheduler.rules.length === 0 && scheduler.skipped.length === 0) {
      // 开关打开但没给规则：**如实报告**它什么也没做。
      // 报 ok 会让用户以为衰减在工作，而实际上权重恒为 1。
      return {
        state: 'degraded',
        reason:
          'decay.enabled is true but `rules` is empty, so no weight is decayed (records are never dropped automatically)',
      }
    }
    if (scheduler.rules.length === 0) {
      return { state: 'degraded', reason: `decay rules were all rejected: ${scheduler.skipped.join('; ')}` }
    }
    scheduler.active = true
    activeScheduler = scheduler
    if (scheduler.skipped.length > 0) {
      return {
        state: 'degraded',
        reason: `${scheduler.skipped.length} decay rule(s) rejected and skipped: ${scheduler.skipped.join('; ')}`,
      }
    }
    return { state: 'ok' }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {
  if (activeScheduler !== null) activeScheduler.active = false
  activeScheduler = null
}
