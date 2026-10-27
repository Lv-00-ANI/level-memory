/**
 * 核心算法层聚合导出。
 *
 * 本层**只依赖 `contracts/` 与 Node 内置模块**，不 import 任何
 * `@deepseek-ai/*` 运行时包。这条规则由 `test/architecture.spec.js` 强制。
 *
 * 拆成这一层的原因是可测性：全部决策逻辑（排序、Z2 状态机、价值、预算、
 * 不变式检查）都是**纯函数或纯状态机**——不依赖宿主、不依赖 I/O、不依赖
 * 时钟（唯一例外是 Z2 的 TTL 判定，且该值不进入 prompt 字节）。因此它们
 * 可以用 `node --test` 直接覆盖，不需要起一个 DSH 实例。
 *
 * @module
 */

export { InjectionSlot, SlotItemFlag, InjectionDecision } from './slot.js'
export {
  Z2Observer,
  Z2State,
  Z2_STATES,
  DEFAULT_Z2_CONFIG,
  normalizeCacheReading,
  estimateBlockSize,
} from './z2.js'
export {
  computeValue,
  normalizeCost,
  recency,
  meetsThreshold,
  VALUE_THRESHOLDS,
  VALUE_EVIDENCE,
  DEFAULT_VALUE_CONFIG,
} from './value.js'
export { resolveBudget, candidateComparator, estimateTokens, estimateTokensUpperBound, truncateToTokens } from './budget.js'
export {
  TOKEN_ESTIMATE_MODES,
  HOST_CHARS_PER_TOKEN,
  createTokenEstimator,
  estimateConservative,
  estimateHostContent,
  estimateWithMeter,
  getTokenEstimator,
  setTokenEstimator,
} from './token-meter.js'
export {
  WriteDecision,
  MIN_BODY_CHARS,
  DEFER_BELOW_CONFIDENCE,
  SELF_CONTAINED_CHARS,
  DEFAULT_DEFER_TTL_TURNS,
  evaluateWrite,
  forgettingRecord,
} from './write-gate.js'
export {
  compareCodePoints,
  compareNumbers,
  compareStringArrays,
  lexicographic,
  stableSort,
  byStringField,
  byNumberField,
  byNumberFieldDesc,
  byBooleanField,
  sumInOrder,
  clamp01,
} from './order.js'
export { checkI1, checkI2, checkI3, checkI4, checkI5, checkI6, checkI7, checkI8 } from './invariants.js'
