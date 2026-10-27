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
import {
  estimateConservative,
  estimateTokens as estimateTokensCurrent,
} from './token-meter.js'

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
 * Token 估计 —— **委托给 `core/token-meter.js` 的三档口径**。
 *
 * ## 这里原来是什么（以及为什么改了）
 *
 * 原来是硬编码的 `ceil(UTF-8 字节 / 3)`，理由写得很清楚：「上界估计，
 * 绝不低估，避免超窗；高估只会浪费一点预算」。
 *
 * 但那句话的**后半段是错的**：高估不是"浪费一点"，而是**浪费 2.6 倍**。
 * 实测中文场景下本口径是宿主的 2.60×，于是 `maxTokensTotal: 2048`
 * 实际只用了设计意图的 38%（名义"占 32k 上下文的 6%"，真实 2.3%）。
 *
 * 根因是把两件事混成一件：
 *
 * | 用途 | 高估的后果 | 该用什么 |
 * |---|---|---|
 * | 超窗检查 | **安全**（保守是对的） | 上界 |
 * | 分配注入预算 | **浪费**（少注入 2.6 倍） | 与宿主同密度 |
 *
 * 本项目的 token 数几乎全部用于**分配预算**（超窗由宿主在拼 prompt 时自己算），
 * 所以默认走宿主密度。
 *
 * ## 三档在哪
 *
 * `createTokenEstimator()` 决定当前档位：
 * - 宿主 `ctx.tokenMeter` 可用 → 用它（唯一权威）
 * - 不可用 → 默认 `host` 密度（`ceil(字符/4)`，与宿主数字可比）
 * - 需要上界时显式用 `estimateTokensUpperBound()`
 *
 * `facade.js` 在装配时调用 `setTokenEstimator()`，所以这里的函数会自动
 * 跟着当前档位走——调用点不用改。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  return estimateTokensCurrent(text)
}

/**
 * **上界**估计：不管当前档位，一律用保守密度。
 *
 * 只在"低估会导致硬失败"的地方用。普通预算分配用 `estimateTokens()`。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokensUpperBound(text) {
  return estimateConservative(text)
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
