/**
 * 价值模型 —— 决定「一条候选记忆值不值得写进槽」。
 *
 * ## 公式的来源与一次关键修订
 *
 * ```
 * value(c) = (w1*rel + w2*crit + w3*time) * (1 - lambda * normCost(c))   (F10)
 * normCost(c) = log(1 + c/cRef) / log(1 + cMax/cRef)                    (F-C)
 * c = Cost_marginal(c)                                                  (F-R2)
 * ```
 *
 * v5.0 把成本项写成**减法**（`w1*rel + w2*crit + w3*time - w4*cost`），结果
 * 在高成本场景下 value 最优上界只有 0.72–0.78，而门槛设在 0.8/0.9——**门槛
 * 数学上不可达**（v6.0 缺陷 D-3）。一个永远达不到的门槛会让所有决策退化成
 * 「什么都拒绝」，而系统看起来"正确地保守"。
 *
 * v6.0 改成**乘性惩罚**：成本只能把分数往下压，压不到负数，且 `normCost`
 * 用对数归一化保证分母不会让惩罚爆掉。这使 value 的上界回到 0.80，门槛
 * 重新可达。
 *
 * ## 三个分量各自在回答什么
 *
 *   rel   与当前 query 的相关度（0..1）——「这条和现在做的事有关吗」
 *   crit  是否被约束显式要求（0..1）——「用户/规则明确要求过它吗」
 *   time  新近度（0..1）——「它有多新」
 *
 * `time` 刻意用**轮次差**而不是挂钟时间：挂钟会让同一轨迹重放得到不同的
 * 价值分，破坏 §4.6 的确定性契约。
 *
 * @module
 */

import { clamp01 } from '../core/order.js'

/**
 * 价值模型参数。
 *
 * 全部是**初始值**（v6.0 标注为 D 级，须在阶段四标定）。`evidence` 字段
 * 显式记录证据等级，`memory_stats` 会展示它——**用户有权知道自己依赖的
 * 阈值有多可靠**。
 *
 * @typedef {object} ValueConfig
 * @property {number} w1 rel 的权重。
 * @property {number} w2 crit 的权重。
 * @property {number} w3 time 的权重。
 * @property {number} lambda 成本惩罚强度（0 = 完全不惩罚成本）。
 * @property {number} cRef 成本归一化的参考点。
 * @property {number} cMax 成本归一化的上限。
 * @property {number} timeHalfLifeTurns time 分量衰减到一半所需的轮数。
 */

/**
 * 默认价值配置。
 *
 * 权重之和为 1.0，这是刻意的：它让「无成本惩罚时的上界」恰好是 1.0，
 * 从而 `lambda` 成为唯一影响上界的参数，便于标定。
 *
 * @type {ValueConfig}
 */
export const DEFAULT_VALUE_CONFIG = Object.freeze({
  w1: 0.5,
  w2: 0.3,
  w3: 0.2,
  lambda: 0.5,
  cRef: 256,
  cMax: 16384,
  timeHalfLifeTurns: 50,
})

/**
 * 价值分量的证据等级表 —— **诚实地标注哪些是猜的**。
 *
 * v6.0 §1.9 的证据等级定义：
 *   A 已在可复现仿真中验证，且结论对参数不敏感
 *   B 有文档或仿真支持，缺实测
 *   C 工程可保证或依赖外部治理
 *   D 纯经验判断，无证据
 *
 * @type {Readonly<Record<string, 'A'|'B'|'C'|'D'>>}
 */
export const VALUE_EVIDENCE = Object.freeze({
  w1: 'B',
  w2: 'B',
  w3: 'B',
  lambda: 'B',
  cRef: 'D',
  cMax: 'D',
  timeHalfLifeTurns: 'D',
})

/**
 * 成本归一化（F-C）。
 *
 * 用对数而不是线性，原因：成本分布的尾巴很长（一次回顾性注入可以是几千
 * token，而一次尾部追加可能只有几十）。线性归一化会让长尾场景下惩罚项直接
 * 饱和到 1，于是 value 恒为 0，模型无法区分「有点贵」和「非常贵」。
 * 对数让惩罚在低区间敏感、高区间钝化，与实际决策需求一致。
 *
 * 边界处理：
 *   - `cost <= 0`  → 0（无成本即无惩罚）
 *   - `cRef <= 0`  → 退化为线性归一化（防御非法配置）
 *   - `cMax <= cRef` → 退化为 1（避免除零与负数）
 *
 * @param {number} cost 边际成本（token）。
 * @param {number} cRef 参考点。
 * @param {number} cMax 上限。
 * @returns {number} 归一化到 [0, 1]。
 */
export function normalizeCost(cost, cRef, cMax) {
  if (!Number.isFinite(cost) || cost <= 0) return 0
  if (!Number.isFinite(cRef) || cRef <= 0 || !Number.isFinite(cMax) || cMax <= cRef) {
    return clamp01(cost / Math.max(1, cMax))
  }
  const numerator = Math.log1p(cost / cRef)
  const denominator = Math.log1p(cMax / cRef)
  if (denominator <= 0) return 1
  return clamp01(numerator / denominator)
}

/**
 * 新近度分量（0..1）。
 *
 * 指数衰减，半衰期可配。用**轮次差**而非时间差：
 *   1. 确定性（§4.6 禁止时钟进入决策）；
 *   2. 轮次更贴近"上下文相关性"的实际衰减——模型看到的上下文是按轮次
 *      组织的，而不是按秒。
 *
 * @param {number} ageTurns 距今多少轮（0 = 本轮）。
 * @param {number} halfLifeTurns 半衰期；`<= 0` 时退化为「只有本轮才算新」。
 * @returns {number}
 */
export function recency(ageTurns, halfLifeTurns) {
  if (!Number.isFinite(ageTurns) || ageTurns <= 0) return 1
  if (!Number.isFinite(halfLifeTurns) || halfLifeTurns <= 0) return 0
  return clamp01(Math.pow(0.5, ageTurns / halfLifeTurns))
}

/**
 * 计算价值分（F10）。
 *
 * 三个分量的来源必须由调用方给出，本函数不做任何推断——**推断相关度需要
 * 语义理解，那是 `llmExtraction` 或召回排名的职责，不是价值模型的职责。**
 * 价值模型只负责把它们加权、施加成本惩罚、钳到 [0,1]。
 *
 * @param {object} input
 * @param {number} input.rel 相关度（0..1）。
 * @param {number} input.crit 是否被约束要求（0..1）。
 * @param {number} input.ageTurns 距今轮数。
 * @param {number} input.costMarginal 边际成本（token）。
 * @param {ValueConfig} [config]
 * @returns {{ value: number, parts: { rel: number, crit: number, time: number, normCost: number, penalty: number } }}
 */
export function computeValue(input, config = DEFAULT_VALUE_CONFIG) {
  const rel = clamp01(input.rel)
  const crit = clamp01(input.crit)
  const time = recency(input.ageTurns, config.timeHalfLifeTurns)
  const normCost = normalizeCost(input.costMarginal, config.cRef, config.cMax)
  const penalty = clamp01(config.lambda) * normCost
  const base = config.w1 * rel + config.w2 * crit + config.w3 * time
  const value = clamp01(base * (1 - penalty))
  return { value, parts: { rel, crit, time, normCost, penalty } }
}

/**
 * 价值门槛表 —— 按候选类型分级。
 *
 * 这些是**初始值**，全部 D 级。`min_value_threshold` 在配置里是硬门槛
 * （低于它的候选绝不进槽），但门槛数值本身待标定。
 *
 * 设计意图：回顾性注入（如果未来实现）门槛最高，因为它要付整条前缀失效
 * 的代价；尾部追加最低，因为边际成本只有自身长度。
 *
 * @type {Readonly<Record<string, number>>}
 */
export const VALUE_THRESHOLDS = Object.freeze({
  /** 尾部追加（本插件唯一的默认注入路径）。 */
  TAIL: 0.45,
  /** S1 段更新（高频状态）。 */
  S1: 0.6,
  /** S0 段更新（低频摘要）。 */
  S0: 0.6,
  /** 回顾性注入（**本插件不实现**，仅保留门槛定义以标注设计意图）。 */
  RETROACTIVE: 0.75,
})

/**
 * 判断一个 value 是否达到某个类型的门槛。
 *
 * @param {number} value
 * @param {keyof typeof VALUE_THRESHOLDS | number} threshold 门槛名或数值。
 * @returns {boolean}
 */
export function meetsThreshold(value, threshold) {
  const theta = typeof threshold === 'number' ? threshold : VALUE_THRESHOLDS[threshold]
  if (typeof theta !== 'number' || Number.isNaN(theta)) return false
  if (typeof value !== 'number' || Number.isNaN(value)) return false
  return value >= theta
}
