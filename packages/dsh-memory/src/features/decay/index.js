/**
 * `decay` —— 记忆权重衰减。
 *
 * ## 语义边界（用户已明确裁定）
 *
 * **有衰减机制，但不自动删除。**
 *
 * 具体落法：
 *   - 衰减只调 `weight`，**不改 `status`**；
 *   - `weight` 低 → 入选优先级低 → 自然滑出注入槽；
 *   - 但它仍然 `active`，`recall` 仍然**查得到**；
 *   - 只有尾部淘汰或槽批断才让它从 prompt 里消失。
 *
 * 为什么这样设计：harness 的原则 11 要求「会话历史与记忆长期保留」。自动
 * 删除会让"我们曾经知道什么"变成不可追溯的事，而这个系统最有价值的恰恰是
 * 可追溯性。
 *
 * `rules: []`（默认空）意味着**完全不衰减**——这是"不自动遗忘"的直接表达。
 *
 * ## 当前状态
 *
 * 骨架就位。衰减计算本身是纯函数（`core/value.js` 的 `recency`），
 * 按类型应用不同半衰期的部分在 Phase 3 接入。
 */

import { unavailableFromError } from '../../contracts/index.js'

/** @type {import('../contracts/index.js').FeatureName} */
export const name = 'decay'

/**
 * @param {import('../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, rules?: unknown[] } | undefined} cfg
 * @returns {Promise<import('../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const rules = Array.isArray(cfg.rules) ? cfg.rules : []
    if (rules.length === 0) {
      return {
        state: 'degraded',
        reason: 'decay.enabled is true but `rules` is empty, so no weight is actually decayed (memories are never dropped automatically)',
      }
    }
    return {
      state: 'unavailable',
      reason: 'decay rules are declared but the scheduler is not implemented in this build (Phase 3)',
    }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {}
