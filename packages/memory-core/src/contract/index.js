/**
 * 契约层入口 —— 纯类型、纯常量、纯函数。
 *
 * 依赖规则（由 `test/architecture.spec.js` 守护）：
 *
 * ```
 * contract  ──✗──►  同层的 content / index / classify / retrieve / inject / gate
 * contract  ──✗──►  任何前端（dsh-level-memory / memory-mcp）
 * contract  ──✓──►  node:*（本模块目前一个都不用）
 * ```
 *
 * 换句话说：这一层可以被任何东西安全 import，它**不 import 任何东西**。
 *
 * @module contract
 */

export {
  MEMORY_KINDS,
  MEMORY_STATUSES,
  MEMORY_SCOPES,
  GAZES,
  CHANNELS,
  SEGMENT_IDS,
  INJECTION_OPS,
  normalizeFacets,
  normalizeScopeKey,
  normalizeWriteRequest,
  isElement,
  clamp01,
} from './types.js'

export {
  ERR,
  GATE_CODES,
  EXTRACTION_CODES,
  MemoryError,
  memoryError,
  isMemoryError,
  toErrorEnvelope,
} from './errors.js'

export {
  INVARIANTS,
  InvariantError,
  checkPrefixMonotonic,
  checkHarnessOwnership,
  checkPinnedPrefixStable,
  checkSegmentBounds,
  checkSortStable,
  checkNoSilentDegradation,
  checkAttribution,
  checkPlan,
  VOLATILE_TIME_PATTERNS,
  checkNoVolatileTime,
} from './invariant.js'

export { byteLength, describeWindow, sliceUtf8, truncateUtf8 } from './bytes.js'

export {
  SCOPE_ALIAS_PREFIX,
  createScopeKeyAliaser,
  isScopeKeyAlias,
  sameScopeAlias,
  scopeKeyAlias,
} from './scope-key.js'
