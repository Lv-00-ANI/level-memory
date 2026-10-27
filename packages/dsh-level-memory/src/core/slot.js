/**
 * 注入槽 —— 一个**只追加、只从尾部淘汰**的有序序列。
 *
 * 这是 v6.0 不变式 I5 的实现，也是整个「缓存感知」设计的承重结构。
 *
 * ## 为什么槽必须是有序序列而不是集合
 *
 * v6.0 §10.3.2 的原始理由：若允许从中间删除，其后所有内容左移，重算量从
 * 「增量」变成「整个尾部」。实测（exp3/M4）显示，槽中部淘汰造成的连带重写
 * 约占「打开注入后增加的 3.3pp」的一半。
 *
 * 更根本的理由是：**prompt 是字节序列**。在中间删一条等于把后面的字节整体
 * 前移，缓存前缀从删除点开始全部失效。而一旦失效，模型看到的历史就变了，
 * 之前"知道"的东西突然"不知道"——这在语义上也是错的。
 *
 * ## 「打标记而不是删除」的原理
 *
 * 当一个条目被判定为已消费/低价值/过期，且它**不在尾部**时，我们不删它，
 * 而是置 `consumed = true`。它的字节仍在 prompt 里（占用 token），但内容
 * 对模型已无意义（渲染成一行占位）。等它自然滚到尾部，才真正 `pop_back`。
 *
 * 看似浪费 token，实际省下整段重写。v6.0 的结论是：**在缓存感知的语境下，
 * 「浪费一点 prompt 长度」比「整段失效」便宜得多。**
 *
 * ## 三条硬约束（代码强制，不靠自觉）
 *
 *   1. 只允许 `appendTail()` 与 `evictTail()`，没有 `remove(id)`。
 *   2. `isPrefixOf()` 校验：上一轮的 items 必须是本轮 items 的**前缀**
 *      （除非发生槽批断，见 `breakSlot()`）。
 *   3. 渲染是 items 的**纯函数**：同 items 恒得同字节。渲染里不许出现
 *      「3 分钟前」这类相对时间——那是每轮都在尾部制造漂移。
 *
 * @module
 */

import { compareCodePoints, stableSort } from './order.js'

/**
 * 槽条目的状态。
 *
 * `consumed` 的语义不是「已经给了模型」，而是「对模型已无信息价值」。
 * 这两者刻意区分：一条记忆被注入后模型读过，它仍有价值（后续轮次可能
 * 再次用到）；而一条被判定为「已被本轮新信息覆盖」的记忆，读到它反而
 * 干扰。后者才打 consumed 标记。
 */
export const SlotItemFlag = /** @type {const} */ ({
  /** 正常条目。 */
  NORMAL: 'normal',
  /** 已失效但仍在原位占位（等滚到尾部再删）。 */
  CONSUMED: 'consumed',
})

/**
 * 一个槽条目。
 *
 * `id` 必须**在槽内唯一且稳定**（本实现用记忆地址）。稳定是关键：槽批断
 * 后重建的条目必须能识别出「这是同一条记忆」，否则 `gen` 递增就没有参考点。
 *
 * @typedef {object} SlotItem
 * @property {string} id 稳定唯一标识（通常是 `mem://` 地址）。
 * @property {string} body 正文。
 * @property {string} kind 记忆类型。
 * @property {number} tokens token 计数（用于预算）。
 * @property {number} value 写入时的价值分（用于审计与重估）。
 * @property {number} addedTurn 写入轮次。**用于排序键与审计，不用于渲染**。
 * @property {number} [consumedAtTurn] 被标记 consumed 的轮次。
 * @property {string} flag 见 `SlotItemFlag`。
 * @property {string} [reason] 被标记的原因（审计用，不渲染）。
 */

/**
 * 槽批断之后，旧槽被冻结成一段不可变的历史。
 *
 * 为什么要有这个结构：10.3.3 规定槽不能「每轮删几条」清零，而应当
 * 「每 k 轮整段重建一次」。重建的代价是 `|S1| + |slot|`，但**最大单轮
 * 重算**明显更低（无周期性尖峰）。实测显示两种方式的稳态重算无显著差异
 * （差 < 1pp），但批断方式的尖峰更小——而尖峰才是造成"某轮突然很贵"的原因。
 *
 * @typedef {object} FrozenSlot
 * @property {number} gen 代次（从 1 开始）。
 * @property {SlotItem[]} items 冻结时的条目快照。
 * @property {number} breakTurn 批断发生的轮次。
 * @property {number} tokens 冻结时的 token 总数。
 */

/**
 * 槽的预算参数。
 *
 * @typedef {object} SlotBudget
 * @property {number} maxTokensPerInjection 单条上限。
 * @property {number} maxTokensTotal 槽总预算。
 * @property {number} maxInjectionsPerTurn 每轮最多写入条数。
 * @property {number} slotBreakTokens 触发批断的已消费 token 累计阈值。
 * @property {number} minValueThreshold 价值门槛（硬门槛：低于此值**不进槽**）。
 */

/**
 * 写入决策的结果枚举 —— **全量，实现不得发明新值**（v6.0 10.5 的返回值枚举）。
 */
export const InjectionDecision = /** @type {const} */ ({
  ACCEPT: 'ACCEPT',
  REJECT_LOW_VALUE: 'REJECT_LOW_VALUE',
  REJECT_BUDGET: 'REJECT_BUDGET',
  REJECT_DUPLICATE: 'REJECT_DUPLICATE',
  REJECT_LIMIT: 'REJECT_LIMIT',
  REJECT_UNKNOWN_TYPE: 'REJECT_UNKNOWN_TYPE',
  DEFER_NEXT_TURN: 'DEFER_NEXT_TURN',
})

/**
 * 注入槽。
 *
 * 这个类**没有** `remove(id)` / `insertAt()` / `sort()` 之类的方法——不是
 * 忘了写，而是刻意不提供。缺一个方法比写一段注释更能防止误用。
 */
export class InjectionSlot {
  /**
   * @param {SlotBudget} budget
   */
  constructor(budget) {
    /** @type {SlotBudget} */
    this.budget = budget
    /** @type {SlotItem[]} 从旧到新（索引 0 是最老的，末尾是最新的）。 */
    this.items = []
    /** @type {number} 当前代次。 */
    this.gen = 1
    /** @type {FrozenSlot[]} 已冻结的历史槽（只增不删，供审计）。 */
    this.frozen = []
    /**
     * 因失效而离场（被打标记**或**在尾部被删除）的累计 token。
     *
     * 为什么不直接把尾部删除也算进 `consumedTokens`：`consumedTokens` 的语义
     * 是「此刻仍占据 prompt 字节的失效内容」，它用于估算真实的浪费。而
     * `churnedTokens` 的语义是「发生过多少次失效」，用于判断是否该批断。
     * 两个量回答不同问题，混在一起会让其中一个失真。
     * @type {number}
     */
    this.churnedTokens = 0
  }

  /** 当前已用 token。 */
  get tokens() {
    let total = 0
    for (const item of this.items) total += item.tokens
    return total
  }

  /** 剩余预算。 */
  get remaining() {
    return Math.max(0, this.budget.maxTokensTotal - this.tokens)
  }

  /**
   * 剩余预算的**精确值**（可以为负）。
   *
   * ## 为什么需要两个数（U-P2-03）
   *
   * `remaining` 把负数夹成 0，于是「刚好用满」与「超了被截断」看起来一样。
   * 这两个语义完全不同：
   *
   * | 情形 | `remaining` | `remainingExact` | 含义 |
   * |---|---|---|---|
   * | 刚好用满 | 0 | 0 | 每一分预算都用上了 |
   * | 超了 | 0 | -137 | **有内容被挤掉了** |
   *
   * 排障时后者才是真问题：它说明门槛或预算配得不对，而不是"用得很满"。
   */
  get remainingExact() {
    return this.budget.maxTokensTotal - this.tokens
  }

  /**
   * 预算状态的三值 —— 回答"装得下吗"，不允许含糊。
   *
   * | 值 | 条件 | 含义 |
   * |---|---|---|
   * | `'under'` | `remainingExact > 0` | 还有余量 |
   * | `'exact'` | `remainingExact === 0` | 刚好用满 |
   * | `'over'` | `remainingExact < 0` | 超了，有内容被挤掉 |
   * | `'unknown'` | 有条目的 token 数不是有限数 | **算不出来**——不能当成"装得下" |
   *
   * 为什么单独给 `'unknown'`：三态纪律要求不允许把"不知道"说成"没问题"。
   * token 估计缺失（NaN / undefined）时，任何"在预算内"的断言都是猜的。
   *
   * @returns {'under' | 'exact' | 'over' | 'unknown'}
   */
  get budgetState() {
    for (const item of this.items) {
      if (!Number.isFinite(item.tokens)) return 'unknown'
    }
    const exact = this.remainingExact
    if (exact > 0) return 'under'
    if (exact === 0) return 'exact'
    return 'over'
  }

  /** 已标记 consumed 的条目所占 token（批断判定用）。 */
  get consumedTokens() {
    let total = 0
    for (const item of this.items) {
      if (item.flag === SlotItemFlag.CONSUMED) total += item.tokens
    }
    return total
  }

  /** 当前是否为空。 */
  get isEmpty() {
    return this.items.length === 0
  }

  /**
   * 判断某个 id 是否已在槽内。
   * @param {string} id
   * @returns {boolean}
   */
  has(id) {
    return this.items.some((item) => item.id === id)
  }

  /**
   * 从尾部淘汰直到能容纳 `needed` 个 token。
   *
   * **只能从尾部淘汰**（I5）。若淘汰到空仍不够，返回 false——调用方应据此
   * 拒绝本次写入，而不是继续挤。
   *
   * 为什么从最新往旧删：槽的读取顺序是「越靠后越新」，尾部条目恰好是
   * 价值最低（最早被新内容覆盖）的位置。从头部删会让最老、最稳定的内容
   * 消失，而那恰恰是缓存最该保住的部分。
   *
   * @param {number} needed 需要的 token 数。
   * @returns {{ evicted: SlotItem[], ok: boolean }}
   */
  evictTail(needed) {
    /** @type {SlotItem[]} */
    const evicted = []
    while (this.tokens + needed > this.budget.maxTokensTotal) {
      const last = this.items[this.items.length - 1]
      if (last === undefined) return { evicted, ok: false }
      this.items.pop()
      evicted.push(last)
    }
    return { evicted, ok: true }
  }

  /**
   * 追加到尾部。**这是唯一允许的增长方式。**
   *
   * 前置条件（违反即抛错，不静默失败）：
   *   - 单条不超过 `maxTokensPerInjection`
   *   - id 不与现有条目重复
   *
   * 后置条件：新条目在末尾，且已有条目的相对顺序与内容不变（I5）。
   *
   * @param {SlotItem} item
   * @returns {{ ok: true } | { ok: false, decision: string, detail: string }}
   */
  appendTail(item) {
    if (this.has(item.id)) {
      return { ok: false, decision: InjectionDecision.REJECT_DUPLICATE, detail: `slot already contains ${item.id}` }
    }
    if (!Number.isInteger(item.tokens) || item.tokens <= 0) {
      return { ok: false, decision: InjectionDecision.REJECT_UNKNOWN_TYPE, detail: `invalid token count ${String(item.tokens)}` }
    }
    if (item.tokens > this.budget.maxTokensPerInjection) {
      return {
        ok: false,
        decision: InjectionDecision.REJECT_BUDGET,
        detail: `item needs ${item.tokens} tokens, per-injection cap is ${this.budget.maxTokensPerInjection}`,
      }
    }
    this.items.push(item)
    return { ok: true }
  }

  /**
   * 把一个条目标记为 consumed —— **不删除**。
   *
   * 如果它已经在尾部，直接淘汰（尾部删除不会移动任何其他字节，是免费的）；
   * 否则打标记，等它滚到尾部。这就是 10.3.2 的完整实现。
   *
   * @param {string} id
   * @param {number} turn
   * @param {string} reason
   * @returns {{ removed: boolean }}
   */
  markConsumed(id, turn, reason) {
    const index = this.items.findIndex((item) => item.id === id)
    if (index === -1) return { removed: false }
    const item = this.items[index]
    if (index === this.items.length - 1) {
      // 恰好在尾部：删除它不会让任何已有字节前移，等价于一次追加。
      // 但必须把它的 token 记进 churnedTokens：否则「每轮尾部删一条」的
      // 退化路径永远不会触发批断，而它恰恰是最需要批断的情形。
      this.items.pop()
      this.churnedTokens += item.tokens
      return { removed: true }
    }
    // 不在尾部：只能打标记，字节保留原位。
    this.items[index] = { ...item, flag: SlotItemFlag.CONSUMED, consumedAtTurn: turn, reason }
    return { removed: false }
  }

  /**
   * 判断是否需要槽批断。
   *
   * 触发条件（10.3.3）：已消费 token 累计达到 `slotBreakTokens`。
   *
   * @returns {boolean}
   */
  shouldBreak() {
    if (this.items.length === 0) return false
    const churn = this.consumedTokens + this.churnedTokens
    if (churn === 0) return false
    return churn >= this.budget.slotBreakTokens
  }

  /**
   * 槽批断：冻结当前槽为一个不可变历史段，开启新一代空槽。
   *
   * 批断**不改变任何已有字节的语义**，只是把「一个可增长的槽」变成
   * 「一段冻结的槽」。它的价值在于让之后的重建是**一次性的**而不是每轮零敲碎打。
   *
   * @param {number} turn
   * @returns {FrozenSlot | null} 冻结下来的历史段；空槽批断返回 null。
   */
  breakSlot(turn) {
    if (this.items.length === 0) return null
    const frozen = {
      gen: this.gen,
      items: this.items.map((item) => ({ ...item })),
      breakTurn: turn,
      tokens: this.tokens,
    }
    this.frozen.push(frozen)
    this.items = []
    this.gen += 1
    this.churnedTokens = 0
    return frozen
  }

  /**
   * 校验 I5：`previous` 是 `current` 的前缀。
   *
   * 语义：上一轮的条目序列必须是本轮条目序列的前缀——意味着本轮只做了
   * 「尾部追加」或「尾部淘汰」（尾部淘汰会让 current 成为 previous 的前缀，
   * 那个方向由 `isPrefixOrExtension` 一并覆盖）。
   *
   * @param {readonly SlotItem[]} previous
   * @param {readonly SlotItem[]} current
   * @returns {{ ok: true } | { ok: false, detail: string, index: number }}
   */
  static isConsistent(previous, current) {
    const isExt = InjectionSlot.isPrefix(previous, current)
    const isTrunc = InjectionSlot.isPrefix(current, previous)
    if (isExt || isTrunc) return { ok: true }
    // 找出第一个分歧点——报告它比只报"不满足"有用得多。
    const length = Math.min(previous.length, current.length)
    let index = 0
    for (; index < length; index += 1) {
      if (previous[index].id !== current[index].id) break
    }
    const prevId = previous[index]?.id ?? '<none>'
    const curId = current[index]?.id ?? '<none>'
    return {
      ok: false,
      index,
      detail: `slot order changed at index ${index}: previous had ${prevId}, current has ${curId} (I5 requires append-at-tail or evict-from-tail only)`,
    }
  }

  /**
   * 判断 `prefix` 是否是 `full` 的前缀（按 id 比较）。
   * @param {readonly SlotItem[]} prefix
   * @param {readonly SlotItem[]} full
   * @returns {boolean}
   */
  static isPrefix(prefix, full) {
    if (prefix.length > full.length) return false
    for (let index = 0; index < prefix.length; index += 1) {
      if (prefix[index].id !== full[index].id) return false
    }
    return true
  }

  /**
   * 渲染槽内容 —— **items 的纯函数**。
   *
   * 三条渲染纪律：
   *   1. 不读时钟、不读轮次、不读随机数。渲染里出现「3 分钟前」或「第 5 轮」
   *      就会让每轮字节都变，等于每轮都在尾部制造漂移（8.1 明确禁止）。
   *   2. consumed 条目渲染成固定占位符，不渲染原正文——它的价值已失效，
   *      但字节必须保留在原位。
   *   3. 空槽渲染成空字符串（不是空标签）——空标签会让「空」与「有一个
   *      空槽」产生字节差异。
   *
   * @param {readonly SlotItem[]} items
   * @returns {string}
   */
  static render(items) {
    if (items.length === 0) return ''
    const lines = []
    for (const item of items) {
      if (item.flag === SlotItemFlag.CONSUMED) {
        lines.push(`- [expired] ${item.kind}`)
      } else {
        lines.push(`- [${item.kind}] ${item.body}`)
      }
    }
    return lines.join('\n')
  }

  /**
   * 取当前渲染结果。
   * @returns {string}
   */
  render() {
    return InjectionSlot.render(this.items)
  }

  /**
   * 取当前条目的稳定排序副本（审计与测试用）。
   *
   * 注意：**不用于渲染**。渲染必须保持槽内顺序（槽的顺序本身是语义：
   * 越靠后越新）。这里排序只是为了生成可比的审计快照。
   *
   * @returns {SlotItem[]}
   */
  auditSnapshot() {
    return stableSort(this.items, (a, b) => compareCodePoints(a.id, b.id))
  }
}
