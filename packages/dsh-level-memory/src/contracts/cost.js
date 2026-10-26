/**
 * 成本口径 —— 两个口径必须分开记账，禁止混用。
 *
 * v6.0 第 13 章的核心修复（缺陷 D-2）：v5.0 把「请求规模」与「边际成本」
 * 混在一个式子里，导致「每次 S0 更新都要花整个尾窗」的错误结论，进而把
 * S0 更新判成「永远不划算」，最终让价值模型的上界不可达（缺陷 D-3）。
 *
 * v6.0 定下四条记账纪律（13.1.4），本文件把它们落成**可检查的类型与断言**：
 *
 *   规则 1  审计里必须**同时**记录两个口径，字段名 `recomputeRequest` 与
 *           `recomputeMarginal`。
 *   规则 2  所有成本模型公式默认为**边际口径**，函数名带 `marg`。
 *   规则 3  **禁止**用 `Cost_marginal` 的累加值当「总成本」——总成本只能是
 *           `Cost_request` 的累加。
 *   规则 4  **禁止**用 `Cost_request` 判断「这个注入值不值」——那必须用
 *           `Cost_marginal`。
 *
 * ## 规则 3、4 怎么做到「结构性不可能违反」
 *
 * 靠两条：
 *   1. `isWorthInjecting()` **不接受** `recomputeRequest` 参数——误用无法通过
 *      参数检查，而不是靠注释提醒；
 *   2. `totalCost()` **只接受** `RequestMagnitude[]`，不接受边际数组。想把边际
 *      累加成总成本，必须显式改写类型，那会让 code review 看见。
 *
 * @module
 */

/**
 * 一轮请求的计费口径成本。
 *
 * ```
 * Cost_request(t) = prompt_tokens(t) - cached_tokens(t)      (F-R1)
 * ```
 *
 * 性质：可直接由服务商返回字段计算，无需估计；**不可用于决策**。
 *
 * @typedef {object} RequestMagnitude
 * @property {number} promptTokens 本轮 prompt 总 token。
 * @property {number} cachedTokens 命中 token（已按 12.3.2 归一化）。
 * @property {number} recomputeRequest `promptTokens - cachedTokens`（本口径）。
 */

/**
 * 一次决策的边际口径成本。
 *
 * ```
 * Cost_marginal(t, decision) = Cost_request(t) - Cost_request(t | decision=identity)   (F-R2)
 * ```
 *
 * 性质：需要反事实推断；**用于决策**。
 *
 * @typedef {object} MarginalCost
 * @property {number} recomputeMarginal 本次决策造成的增量重算 token。
 * @property {string} counterfactual 反事实说明（「不做这个决策时本轮会少重算多少」）。
 */

/**
 * 计算请求规模口径（F-R1）。
 *
 * `cachedTokens` 越界（大于 `promptTokens`，或为负）时**抛错而不是钳制**：
 * 越界意味着服务商字段语义与假设不符——12.3.2 要求这种情况标记异常进
 * ANOMALY。钳制会把这个信号吃掉，让一个真实的适配错误变成一个静默的偏差。
 *
 * @param {number} promptTokens
 * @param {number} cachedTokens
 * @returns {number} 未命中 token 数。
 * @throws {RangeError} 任一参数非有限非负数，或 `cachedTokens > promptTokens`。
 */
export function requestMagnitude(promptTokens, cachedTokens) {
  if (typeof promptTokens !== 'number' || !Number.isFinite(promptTokens) || promptTokens < 0) {
    throw new RangeError(`promptTokens must be a non-negative finite number, got ${String(promptTokens)}`)
  }
  if (typeof cachedTokens !== 'number' || !Number.isFinite(cachedTokens) || cachedTokens < 0) {
    throw new RangeError(`cachedTokens must be a non-negative finite number, got ${String(cachedTokens)}`)
  }
  if (cachedTokens > promptTokens) {
    throw new RangeError(
      `cachedTokens ${cachedTokens} exceeds promptTokens ${promptTokens}: ` +
        'normalized cache reading out of range (spec 12.3.2 requires ANOMALY, not clamping)',
    )
  }
  return promptTokens - cachedTokens
}

/**
 * 构造一份请求规模口径记录。
 * @param {number} promptTokens
 * @param {number} cachedTokens
 * @returns {RequestMagnitude}
 */
export function makeRequestMagnitude(promptTokens, cachedTokens) {
  return { promptTokens, cachedTokens, recomputeRequest: requestMagnitude(promptTokens, cachedTokens) }
}

/**
 * 判定一次召回是否「值不值」（规则 4 的落法）。
 *
 * 只用边际口径。**故意不接受 `recomputeRequest` 参数**——让误用无法通过
 * 参数检查，而不是靠注释提醒。
 *
 * @param {number} recomputeMarginal 本次注入的边际重算量。
 * @param {number} value 候选价值分（0..1）。
 * @param {number} theta 该类型的价值门槛。
 * @returns {boolean}
 */
export function isWorthInjecting(recomputeMarginal, value, theta) {
  if (typeof recomputeMarginal !== 'number' || !Number.isFinite(recomputeMarginal) || recomputeMarginal < 0) {
    return false
  }
  if (typeof value !== 'number' || Number.isNaN(value)) return false
  if (typeof theta !== 'number' || Number.isNaN(theta)) return false
  return value >= theta
}

/**
 * 区间总成本（规则 3 的落法）—— **只接受请求规模口径**。
 *
 * 函数签名刻意只接受 `RequestMagnitude[]`。想把边际值累加成总成本，必须
 * 显式构造假对象，那会在 code review 里暴露。
 *
 * @param {readonly RequestMagnitude[]} records
 * @returns {number}
 */
export function totalCost(records) {
  let total = 0
  for (const record of records) {
    if (record === null || typeof record !== 'object' || typeof record.recomputeRequest !== 'number') {
      throw new TypeError('totalCost() accepts only RequestMagnitude records (rule 3: marginal costs must never be summed as total cost)')
    }
    total += record.recomputeRequest
  }
  return total
}

/**
 * canonical JSON —— 键按字典序排列，用于计算 digest。
 *
 * 这是「确定性」的技术基础：同一对象无论属性插入顺序如何，canonical JSON
 * 都逐字节相同，因此 digest 相同。没有它，`recall` 的可复跑性只是口号。
 *
 * 三条实现细节都是有原因的：
 *   - 键名用 `JSON.stringify` 转义，避免键里含引号时产出非法 JSON；
 *   - `undefined` 值的键**被跳过**（与 `JSON.stringify` 对对象的行为一致），
 *     而不是写成 `null`——「没有这个字段」与「字段是 null」是两件事；
 *   - 数组保持顺序（数组顺序本身是语义的一部分）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'number') {
    // NaN / Infinity 在 JSON 里无法表示；写成 null 会与真正的 null 混淆，
    // 所以折成带引号的字符串，保证 digest 对它们是确定的。
    if (!Number.isFinite(/** @type {number} */ (value))) return JSON.stringify(String(value))
    return JSON.stringify(value)
  }
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'bigint') return JSON.stringify(`${String(value)}n`)
  if (type !== 'object') return 'null'
  if (Array.isArray(value)) {
    const parts = []
    for (const item of value) parts.push(canonicalJson(item))
    return `[${parts.join(',')}]`
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  const keys = Object.keys(record).sort()
  const parts = []
  for (const key of keys) {
    const child = record[key]
    if (child === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(child)}`)
  }
  return `{${parts.join(',')}}`
}
