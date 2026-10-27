/**
 * `@level0000x/memory-core` —— 统一后端。
 *
 * 一个后端，两个前端：
 * - `@level0000x/dsh-level-memory`（DSH 原生插件，T3）**进程内 import** 本包；
 * - `@level0000x/memory-mcp`（MCP 服务，T2/T1）也只 import 本包，对外暴露 MCP 协议。
 *
 * 分层（依赖方向单向，见 `test/architecture.spec.js`）：
 *
 * ```
 * contract   纯类型 / 常量 / 纯函数（不 import 任何东西）
 *    ▲
 * content    文本真相：markdown + frontmatter + 原子写
 * index      派生索引：node:sqlite（可丢弃重建）
 * log        事件层：每会话 Git DAG
 * classify   FCA 分类
 * retrieve   四通道 + RRF
 * gate       写入四态闸门
 * inject     段装配 + 预算 + 降级 + 审计
 * ```
 *
 * 当前 P0 已实现：`contract` / `content` / `gate` / `inject`。
 * `index` / `log` / `classify` / `retrieve` 在 P1–P2 补齐。
 *
 * @module memory-core
 */

export const VERSION = '0.1.0'

/** 数据结构版本 —— 升版本时需要迁移。 */
export const SCHEMA_VERSION = 1

// ── 契约 ──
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
  ERR,
  GATE_CODES,
  EXTRACTION_CODES,
  MemoryError,
  memoryError,
  isMemoryError,
  toErrorEnvelope,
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
} from './contract/index.js'

// ── 内容层 ──
export {
  DEFAULT_FIELD_ORDER,
  FRONTMATTER_FENCE,
  normalizeFrontmatter,
  parseMemoryFile,
  serializeMemoryFile,
} from './content/frontmatter.js'
export { MemoryStore } from './content/store.js'

// ── 写入闸门 ──
export {
  DEFAULT_DEFER_TTL_TURNS,
  DEFER_BELOW_CONFIDENCE,
  MIN_BODY_CHARS,
  evaluateWrite,
  gateAuditRecord,
  isBoilerplate,
  isPureCredential,
  isQuestion,
} from './gate/write.js'

// ── 注入编译器 ──
export {
  DEFAULT_PREAMBLE,
  SEGMENT_ORDER,
  STRATEGY_VERSION as INJECTION_STRATEGY_VERSION,
  compileInjectionPlan,
  diffPlans,
  estimateTokens,
  fillSegment,
  fuseRanks,
  hashSegment,
  planDegradation,
  renderCandidateLine,
  sortForInjection,
} from './inject/compiler.js'

// ── 派生索引 ──
export { INDEX_SCHEMA_VERSION, MemoryIndex, buildMatchExpression, candidateIdFor, tokenize } from './index/sqlite.js'

// ── 事件日志 ──
export { LOG_EVENT_TYPES, SessionLog, SessionLogManager, decodeEvent, encodeEvent } from './log/git-log.js'

// ── FCA 分类 ──
export {
  DEFAULT_ALIASES,
  DEFAULT_NAMESPACES,
  MAX_ATOM_LENGTH,
  atomsMentionedIn,
  expandAliases,
  isStrictSubset,
  isSubset,
  mentionsValue,
  namespaceOf,
  normalizeAtom,
  parseAtom,
  valueOf,
} from './classify/atoms.js'
export { FormalContext, conceptIdOf } from './classify/context.js'
export { ClassificationEngine } from './classify/engine.js'

// ── 服务层（两个前端唯一的入口）──
export { CHANNEL_WEIGHTS, RRF_K, STRATEGY_VERSION as RETRIEVAL_STRATEGY_VERSION, MemoryService, hashContent, memoryIdFromContent } from './service.js'

// ── 迁移（旧库 → 统一模型）──
export {
  LEGACY_SCHEMA_VERSION,
  MIGRATION_REPORT_VERSION,
  mapLegacyRecord,
  migrateLegacyDatabase,
  readLegacyDatabase,
  reconcileMigration,
} from './migrate.js'
