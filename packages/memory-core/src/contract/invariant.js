/**
 * 不变式 —— I 设计的 I1–I8，落成可执行的断言。
 *
 * ## 为什么不变式要写成代码
 *
 * 缓存感知的行为几乎全是"**别做什么**"：别改前缀、别让段超长、别在槽里乱序、
 * 别悄悄降级。这类约束写在文档里会腐烂，写成断言才能在每次改动时被检查。
 *
 * ## 与设计 §9 的关系
 *
 * 源设计 I 设计假设 T3（原生插件）能"原地替换"段，于是 I1 表述为
 * "前缀单调（只替换末尾段）"。**DSH 上不成立**：`SystemPromptProjection` 与
 * `RuntimeContextProjection` 在内容变化时都是**追加**（设计 §9／F1）。
 *
 * 所以本模块把 I1 重述为**更强的、与通道无关的形式**：
 *
 * > 一段的文本如果变了，缓存必然失效；因此判据是"**段文本是否逐字节不变**"，
 * > 而不是"是否只替换了末尾"。
 *
 * 这个重述有个好处：它对"能替换"和"只能追加"两种通道都成立，所以
 * 原生前端与 MCP 前端可以共用同一套检查。
 *
 * @module contract/invariant
 */

import { MemoryError } from './errors.js'
import { ERR } from './errors.js'

/**
 * 不变式编号与含义。
 *
 * 编号沿用源设计，便于对照；**含义**按设计 §9 的修正重述过的地方都写清楚。
 */
export const INVARIANTS = Object.freeze({
  /** I1 前缀单调：已发出的段文本不得被改写（与通道是否支持替换无关）。 */
  I1: 'prefix-monotonic',
  /** I2 段长有界：每段与总量都不超预算。 */
  I2: 'segment-bounded',
  /** I3 批边界：`R` 段归 harness，记忆永不写它。 */
  I3: 'harness-owns-recent-history',
  /** I4 P 段零漂移：P 段内容在会话内恒定。 */
  I4: 'pinned-prefix-stable',
  /** I5 槽内顺序稳定：同一集合的排序结果确定。 */
  I5: 'slot-order-stable',
  /** I6 不静默降级：任何降级都要留痕。 */
  I6: 'no-silent-degradation',
  /** I7 归因完整：每条注入项都能追到 `memory_id@version`。 */
  I7: 'attribution-complete',
  /** I8 审计可验证：审计能重建"模型当时看到了什么"。 */
  I8: 'audit-replayable',
})

/**
 * 一条不变式被违反时抛的错误。
 *
 * 单独一个类是为了让调用方能区分"业务失败"与"系统自我检查失败"：
 * 后者说明是我们的 bug，不是调用的错。
 */
export class InvariantError extends MemoryError {
  /**
   * @param {keyof typeof INVARIANTS} id 不变式编号。
   * @param {string} message 人读的说明。
   * @param {Record<string, unknown>} [details]
   */
  constructor(id, message, details) {
    super(id === 'I2' ? ERR.BUDGET_EXCEEDED : ERR.PREFIX_VIOLATION, `invariant ${id} (${INVARIANTS[id]}) violated: ${message}`, details)
    this.name = 'InvariantError'
    /** @type {keyof typeof INVARIANTS} */
    this.invariant = id
  }
}

/**
 * I1：前缀单调。
 *
 * 判断方法：把一个段的**上一次文本**与**这一次文本**比较。
 *
 * - 相同 → 通过（缓存仍有效，这就是理想情况）；
 * - 不同 → 通过但**必须计入"漂移"**（缓存会失效，前端要么接受、要么延后提交）；
 * - `previous` 为空（首次） → 通过。
 *
 * 注意它**不**断言"不能变"——变了是合法行为（内容确实更新了）。
 * 它断言的是：**变了这件事必须被知道**，不能假装没发生。
 *
 * @param {string | undefined} previous 上一次发出的文本（`undefined` 表示首次）。
 * @param {string} next 这一次的文本。
 * @returns {{ ok: true, drifted: boolean }} 永远成功；`drifted` 表示缓存会失效。
 */
export function checkPrefixMonotonic(previous, next) {
  if (previous === undefined) return { ok: true, drifted: false }
  return { ok: true, drifted: previous !== next }
}

/**
 * I3：`R` 段（近期历史）归 harness 所有，记忆永不写它。
 *
 * 这条在 DSH 上恒成立（我们根本没有改写历史的通道），但还是要检查：
 * 将来若某个前端声称支持 `RETROACTIVE_INSERT`，这里会立刻拦住。
 *
 * @param {readonly { id: string, owner: string }[]} segments
 * @throws {InvariantError}
 */
export function checkHarnessOwnership(segments) {
  for (const segment of segments) {
    if (segment.id === 'R' && segment.owner !== 'harness') {
      throw new InvariantError('I3', `segment R must be owned by the harness, got "${segment.owner}"`, {
        owner: segment.owner,
      })
    }
  }
}

/**
 * I4：P 段零漂移。
 *
 * P 段是"记忆引用约定"那段说明文字。它在会话内必须**逐字节不变**，
 * 否则每次会话开头都会让整条缓存前缀失效。
 *
 * @param {string | undefined} previous
 * @param {string} next
 * @throws {InvariantError}
 */
export function checkPinnedPrefixStable(previous, next) {
  if (previous === undefined) return
  if (previous !== next) {
    throw new InvariantError('I4', 'the P segment text changed after it was first emitted', {
      previousHash: shortHash(previous),
      nextHash: shortHash(next),
    })
  }
}

/**
 * I2：段长有界。
 *
 * @param {readonly { id: string, tokens: number }[]} segments
 * @param {number} totalBudget 所有段之和的上限。
 * @param {Record<string, number>} [perSegmentBudget] 单段上限（可选）。
 * @throws {InvariantError}
 */
export function checkSegmentBounds(segments, totalBudget, perSegmentBudget) {
  let total = 0
  for (const segment of segments) {
    const limit = perSegmentBudget?.[segment.id]
    if (limit !== undefined && segment.tokens > limit) {
      throw new InvariantError('I2', `segment ${segment.id} uses ${segment.tokens} tokens, over its budget of ${limit}`, {
        segment: segment.id,
        tokens: segment.tokens,
        limit,
      })
    }
    total += segment.tokens
  }
  if (total > totalBudget) {
    throw new InvariantError('I2', `segments use ${total} tokens in total, over the budget of ${totalBudget}`, {
      total,
      budget: totalBudget,
    })
  }
}

/**
 * I5：槽内顺序稳定。
 *
 * 判断方法：同一个候选集合，用同一套排序规则，两次排序结果必须完全相同。
 * 这条依赖排序规则是**全序**（没有并存的相等项）——排序实现要保证最后
 * 一级比较是唯一键（如 `memory_id`）。
 *
 * @template T
 * @param {(items: readonly T[]) => T[]} sort 排序函数。
 * @param {readonly T[]} items
 * @returns {boolean} 两次排序结果是否一致。
 */
export function checkSortStable(sort, items) {
  const a = sort(items)
  const b = sort([...items].reverse())
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * I6：不静默降级。
 *
 * 任何降级记录都必须有"请求了什么、实际做了什么、为什么"。
 * 缺一项就算违反——因为缺项让人无法判断影响面。
 *
 * @param {readonly { requested?: unknown, applied?: unknown, reason?: unknown }[]} degradations
 * @throws {InvariantError}
 */
export function checkNoSilentDegradation(degradations) {
  for (const [index, item] of degradations.entries()) {
    const missing = []
    if (typeof item.requested !== 'string' || item.requested.length === 0) missing.push('requested')
    if (typeof item.applied !== 'string' || item.applied.length === 0) missing.push('applied')
    if (typeof item.reason !== 'string' || item.reason.length === 0) missing.push('reason')
    if (missing.length > 0) {
      throw new InvariantError('I6', `degradation #${index} is missing ${missing.join(', ')}`, {
        index,
        missing,
      })
    }
  }
}

/**
 * I7：归因完整。
 *
 * 每个非空段里的每一项都必须能追到 `memory_id@version`。
 * 这条的前提是 `Segment.items` 与实际渲染内容**同步产生**——
 * 不允许"先渲染再补引用"。
 *
 * @param {readonly { id: string, content: string, items: readonly { memory_id: string, version: number }[] }[]} segments
 * @throws {InvariantError}
 */
export function checkAttribution(segments) {
  for (const segment of segments) {
    if (segment.content.trim().length === 0) continue
    // P 段是常量约定文字，不含记忆项，允许 items 为空。
    if (segment.id === 'P') continue
    if (segment.items.length === 0) {
      throw new InvariantError('I7', `segment ${segment.id} has content but no item references`, {
        segment: segment.id,
      })
    }
    for (const item of segment.items) {
      if (typeof item.memory_id !== 'string' || item.memory_id.length === 0) {
        throw new InvariantError('I7', `segment ${segment.id} has an item without memory_id`, { segment: segment.id })
      }
      if (!Number.isInteger(item.version) || item.version < 1) {
        throw new InvariantError('I7', `segment ${segment.id} has an item with an invalid version`, {
          segment: segment.id,
          memory_id: item.memory_id,
          version: item.version,
        })
      }
    }
  }
}

/**
 * 跑一遍全部可离线检查的不变式。
 *
 * **不是所有不变式都能在这里跑**：
 * - I3 / I2 / I6 / I7 只依赖计划本身，可以；
 * - I1 / I4 需要"上一次的文本"，由前端在运行时比；
 * - I5 需要排序函数；
 * - I8 需要审计存储，属 host 层。
 *
 * @param {object} plan
 * @param {readonly any[]} plan.segments
 * @param {readonly any[]} plan.degraded
 * @param {number} plan.budget
 * @param {number} [plan.tokens]
 * @returns {{ ok: boolean, checked: string[] }}
 */
export function checkPlan(plan) {
  checkSegmentBounds(plan.segments, plan.budget)
  checkHarnessOwnership(plan.segments)
  checkNoSilentDegradation(plan.degraded)
  checkAttribution(plan.segments)
  if (typeof plan.tokens === 'number' && plan.tokens > plan.budget) {
    throw new InvariantError('I2', `plan tokens ${plan.tokens} exceed budget ${plan.budget}`)
  }
  return { ok: true, checked: ['I2', 'I3', 'I6', 'I7'] }
}

/**
 * 短哈希，只用于错误消息里指认"哪两个文本不同"。
 *
 * 用一个极简的 32 位滚动哈希就够了：这里不需要抗碰撞，只需要可区分的短标签，
 * 而且契约层不允许引 `node:crypto` 之外的重依赖——索性自己算。
 *
 * @param {string} text
 * @returns {string}
 */
function shortHash(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
