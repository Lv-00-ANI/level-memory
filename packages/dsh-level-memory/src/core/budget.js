/**
 * 预算冲突处理 —— 10.3.1 的八步，逐条落成代码。
 *
 * ## 为什么顺序不能调
 *
 * 每一步都在缩小候选集，顺序决定「先被淘汰的是什么」：
 *
 * ```
 * 1. 价值过滤      剔除 value < theta
 * 2. 价值排序      降序，同值按 (sourcePriority, id) 稳定排序
 * 3. 每轮次数限制  保留前 maxInjectionsPerTurn 条
 * 4. 单次上限截断  单条超长则截断
 * 5. 总预算写入    按价值降序写直到达到 maxTokensTotal
 * 6. 尾部淘汰      仅在必要时，且只从尾部
 * 7. 淘汰审计
 * 8. 触发 Z4 判定
 * ```
 *
 * 若把「次数限制」放在「价值排序」之前，就会变成「按到达顺序取前 N 条」——
 * 到达顺序取决于异步完成顺序，直接违反确定性契约。
 *
 * ## 硬门槛的语义（用户裁定 A）
 *
 * `minValueThreshold` 是**硬门槛**，但硬在**「拒绝新候选」**上，不硬在
 * 「清空槽」上：
 *
 *   - `value < theta` 的候选**绝不进槽**；
 *   - 但已在槽里的条目**不会因为门槛而消失**——它只会按尾部淘汰或槽批断退出。
 *
 * 这个区分至关重要。如果门槛硬在槽内容上（每轮槽 = 本轮通过门槛的候选），
 * 那么某轮所有候选都低分时槽会变空，而「槽从有到无」正是尾部字节的一次
 * 突变——恰好制造了缓存感知要避免的失效。**门槛与缓存感知在这里必须同时
 * 成立，唯一的办法就是让门槛只管入口。**
 *
 * @module
 */

import { InjectionDecision } from './slot.js'
import { byNumberFieldDesc, byStringField, lexicographic, stableSort } from './order.js'

/**
 * 一条注入候选。
 *
 * `sourcePriority` 是「同分时的稳定排序键」：来源不同，优先级不同。
 * 约定数值**越小越优先**（0 = 用户显式要求，1 = 会话内抽取，2 = 跨会话召回）。
 * 必须有这一层是因为「同分」在实际中大量存在（很多候选都刚好过门槛）。
 *
 * @typedef {object} InjectionCandidate
 * @property {string} id 稳定标识（通常是 `mem://` 地址）。
 * @property {string} kind 记忆类型。
 * @property {string} body 正文。
 * @property {number} tokens token 计数。
 * @property {number} value 价值分（已由 `core/value.js` 算好）。
 * @property {number} sourcePriority 来源优先级（越小越优先）。
 * @property {number} [ageTurns] 距今轮数。
 */

/**
 * 预算参数。
 *
 * @typedef {object} BudgetConfig
 * @property {number} maxTokensPerInjection 单条上限。
 * @property {number} maxTokensTotal 槽总预算。
 * @property {number} maxInjectionsPerTurn 每轮最多写入条数。
 * @property {number} minValueThreshold 价值硬门槛。
 */

/**
 * 单条候选的决策记录 —— **每条都要记录，无论接受还是拒绝**（I8）。
 *
 * @typedef {object} CandidateDecision
 * @property {string} id 候选标识。
 * @property {string} decision 见 `InjectionDecision`。
 * @property {number} value 价值分。
 * @property {number} tokens 原始 token 数。
 * @property {number} [acceptedTokens] 实际写入的 token 数（截断后）。
 * @property {string} [detail] 拒绝或截断的具体原因。
 */

/**
 * 一轮预算处理的结果。
 *
 * @typedef {object} BudgetOutcome
 * @property {InjectionCandidate[]} accepted 按最终顺序排列的待写入候选。
 * @property {CandidateDecision[]} decisions 全部候选的决策记录（含被拒绝的）。
 * @property {number} acceptedTokens 合计 token。
 * @property {boolean} deferred 是否有候选被延后到下一轮。
 */

/**
 * 确定性排序比较器 —— 与 4.6 的排序键一一对应。
 *
 * 顺序：`value desc` → `sourcePriority asc` → `id asc`。
 * `id` 收尾保证全序（id 在库内唯一），因此比较器永不返回 0 给两个不同元素。
 *
 * @returns {(a: InjectionCandidate, b: InjectionCandidate) => number}
 */
export function candidateComparator() {
  return lexicographic([
    byNumberFieldDesc((/** @type {InjectionCandidate} */ c) => c.value),
    byStringField((/** @type {InjectionCandidate} */ c) => String(c.sourcePriority).padStart(4, '0')),
    byStringField((/** @type {InjectionCandidate} */ c) => c.id),
  ])
}

/**
 * 用 UTF-8 字节数做**保守** token 估计。
 *
 * 为什么不精确分词：本插件默认零依赖，不引入 tokenizer。而**低估 token 数
 * 会导致超出上下文**，这是硬失败；**高估只会浪费一点预算**，是可接受的。
 * 因此取保守上界：
 *   - 纯 ASCII：约 4 字符/token，取 `ceil(bytes/4)` 会低估，故用 `ceil(bytes/3)`
 *   - CJK：约 1–1.5 字符/token，UTF-8 下每字符 3 字节，`bytes/3` 恰好≈字数
 *
 * 综合取 `ceil(bytes / 3)` 并对结果至少为 1。这是**上界估计**，会略微高估
 * ASCII 文本，但绝不低估。
 *
 * 当 DSH 的 `ctx.tokenMeter` 可用时，调用方应传入实测值覆盖本函数。
 *
 * @unimplemented(U-PROM-01) 这句是**承诺但没兑现**：全仓库搜 `tokenMeter`
 * 只命中这一行注释，从未真正接过。见 `docs/未完成清单.md`。
 *
 * 另注：本函数的密度（`ceil(字节/3)`）与宿主 `dsh-token-meter`（`ceil(字符/4)`）
 * 是**不同口径**。实测中文偏差 **2.60×**——2048 名义预算在中文场景只相当于
 * 宿主 785 token（38%）。裁决是**分三档**：有 tokenMeter 就用它；超窗检查
 * 保留保守口径（低估会超窗，是硬失败）；分配预算可对齐宿主（这里一致比
 * 绝对准确重要）。详见 `docs/未完成清单.md` §四。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 1
  const bytes = Buffer.byteLength(text, 'utf8')
  return Math.max(1, Math.ceil(bytes / 3))
}

/**
 * 执行预算冲突处理（10.3.1 的 1–5 步）。
 *
 * 第 6（尾部淘汰）、7（审计）、8（Z4 判定）步由调用方在真正写入时执行，
 * 因为那三步需要槽的当前状态，而本函数刻意做成**纯函数**——同样的输入
 * 恒得同样的输出，便于测试与重放。
 *
 * @param {readonly InjectionCandidate[]} candidates 候选（顺序任意）。
 * @param {BudgetConfig} budget 预算参数。
 * @param {number} availableTokens 槽当前可用 token（`maxTokensTotal - 已用`）。
 * @returns {BudgetOutcome}
 */
export function resolveBudget(candidates, budget, availableTokens) {
  /** @type {CandidateDecision[]} */
  const decisions = []
  /** @type {InjectionCandidate[]} */
  const passing = []

  // ── 步骤 1：价值过滤（硬门槛）──────────────────────────────────
  for (const candidate of candidates) {
    if (!Number.isFinite(candidate.value) || candidate.value < budget.minValueThreshold) {
      decisions.push({
        id: candidate.id,
        decision: InjectionDecision.REJECT_LOW_VALUE,
        value: candidate.value,
        tokens: candidate.tokens,
        detail: `value ${fmt(candidate.value)} below hard threshold ${fmt(budget.minValueThreshold)}`,
      })
      continue
    }
    passing.push(candidate)
  }

  // ── 步骤 2：价值排序（确定性）──────────────────────────────────
  const ordered = stableSort(passing, candidateComparator())

  // ── 步骤 3：每轮次数限制 ───────────────────────────────────────
  /** @type {InjectionCandidate[]} */
  const withinLimit = []
  let deferred = false
  for (const candidate of ordered) {
    if (withinLimit.length >= budget.maxInjectionsPerTurn) {
      deferred = true
      decisions.push({
        id: candidate.id,
        decision: InjectionDecision.DEFER_NEXT_TURN,
        value: candidate.value,
        tokens: candidate.tokens,
        detail: `per-turn injection cap ${budget.maxInjectionsPerTurn} reached; queued for the next turn`,
      })
      continue
    }
    withinLimit.push(candidate)
  }

  // ── 步骤 4 与 5：单条截断 + 总预算写入 ─────────────────────────
  /** @type {InjectionCandidate[]} */
  const accepted = []
  let used = 0
  for (const candidate of withinLimit) {
    // 步骤 4：单条上限截断。截断而不是拒绝——因为截断后仍是有效信息，
    // 而拒绝会丢掉整条。截断后必须重算 tokens。
    let tokens = candidate.tokens
    let body = candidate.body
    let truncated = false
    if (tokens > budget.maxTokensPerInjection) {
      body = truncateToTokens(body, budget.maxTokensPerInjection)
      tokens = estimateTokens(body)
      truncated = true
    }

    // 步骤 5：总预算限制。
    const remainingTotal = budget.maxTokensTotal - (availableTokens < 0 ? 0 : 0) - used
    if (tokens > remainingTotal) {
      decisions.push({
        id: candidate.id,
        decision: InjectionDecision.REJECT_BUDGET,
        value: candidate.value,
        tokens: candidate.tokens,
        detail: `needs ${tokens} tokens but only ${Math.max(0, remainingTotal)} remain in the slot budget`,
      })
      continue
    }

    accepted.push({ ...candidate, body, tokens })
    used += tokens
    decisions.push({
      id: candidate.id,
      decision: InjectionDecision.ACCEPT,
      value: candidate.value,
      tokens: candidate.tokens,
      acceptedTokens: tokens,
      ...(truncated ? { detail: `truncated from ${candidate.tokens} to ${tokens} tokens (per-injection cap)` } : {}),
    })
  }

  return { accepted, decisions, acceptedTokens: used, deferred }
}

/**
 * 把正文截断到不超过指定 token 数。
 *
 * 在**字符边界**截断而不是字节边界：按字节截断会把一个多字节字符切成两半，
 * 产生非法 UTF-8。用 `for...of` 按码点累积，保证不撕裂字符。
 *
 * 截断后追加 `…` 提示被截断——这是给模型看的信号，避免它以为记忆内容
 * 到此为止。
 *
 * @param {string} text
 * @param {number} maxTokens
 * @returns {string}
 */
export function truncateToTokens(text, maxTokens) {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return ''
  let bytes = 0
  let out = ''
  const limit = maxTokens * 3
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    if (bytes + charBytes > limit) break
    bytes += charBytes
    out += char
  }
  if (out.length === text.length) return text
  return `${out}…`
}

/**
 * 格式化数值用于日志（保留两位小数，去掉多余的 0）。
 * @param {number} value
 * @returns {string}
 */
function fmt(value) {
  if (!Number.isFinite(value)) return String(value)
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}
