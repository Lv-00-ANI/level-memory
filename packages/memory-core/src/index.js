/**
 * `@lv-00-ani/memory-core` —— 统一后端。
 *
 * 一个后端，两个前端：
 * - `@lv-00-ani/dsh-level-memory`（DSH 原生插件）**进程内 import** 本包；
 * - `@lv-00-ani/memory-mcp`（MCP 服务）同样只 import 本包，对外暴露 MCP 协议。
 *
 * 分层（依赖方向单向，见 `test/architecture.spec.js`）：
 *
 * ```
 * contract   纯类型 / 常量 / 纯函数（不 import 任何东西）
 *    ▲
 * content    文本真相：markdown + frontmatter + 原子写
 * index      派生索引：node:sqlite（可丢弃重建）
 * log        事件层：每会话 Git DAG
 * shape      内容形态档 + LLM 写入修正
 * classify   FCA 分类 + 别名记忆 + 词汇归并
 * retrieve   通道 + RRF + 特征哈希向量（默认不接入）
 * docs       文档层：结构化正文 + 锚点 + 三种封闭操作
 * gate       写入四态闸门
 * inject     段装配 + 预算 + 降级 + 审计
 *    ▲
 * service    唯一编排层（两个前端只认它）
 * ```
 *
 * @module memory-core
 */

export const VERSION = '0.2.0'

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
  VOLATILE_TIME_PATTERNS,
  checkNoVolatileTime,
  byteLength,
  describeWindow,
  sliceUtf8,
  truncateUtf8,
  SCOPE_ALIAS_PREFIX,
  createScopeKeyAliaser,
  isScopeKeyAlias,
  sameScopeAlias,
  scopeKeyAlias,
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
  truncateForBudget,
} from './inject/compiler.js'

// ── 派生索引 ──
export { INDEX_SCHEMA_VERSION, MemoryIndex, buildMatchExpression, candidateIdFor, tokenize } from './index/sqlite.js'

// ── 事件日志 ──
export { LOG_EVENT_TYPES, SessionLog, SessionLogManager, decodeEvent, encodeEvent } from './log/git-log.js'

// ── 内容形态档 ──
export {
  LENGTH_BOUNDS,
  LENGTH_TIERS,
  STRUCTURE_TIERS,
  classifyShape,
  lengthTierOf,
  structureTierOf,
  suggestedBudget,
  validateShape,
} from './shape/classify.js'
export {
  DEFAULT_REVISE_TIMEOUT_MS,
  REVISE_GATE_CODE,
  buildRevisePrompt,
  parseReviseResult,
  reviseForWrite,
  shapeFields,
} from './shape/revise.js'

// ── FCA 分类 ──
export {
  DEFAULT_ALIASES,
  partitionFacets,
  DEFAULT_NAMESPACES,
  MAX_ATOM_LENGTH,
  atomsMentionedIn,
  expandAliases,
  intentToText,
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

// ── 别名记忆（由 LLM 维护的别名表）──
export {
  ALIAS_FACET,
  aliasesFromRecords,
  mergeAliases,
  parseAliasBody,
  renderAliasBody,
  toPhraseIndex,
} from './classify/aliases.js'

// ── 词汇归并（让词表收敛而不是膨胀）──
export {
  FREQUENT_THRESHOLD,
  MERGE_FACET,
  applyMerges,
  buildMergePrompt,
  countAtoms,
  longTailAtoms,
  mergesFromRecords,
  parseMergeBody,
  parseMergeSuggestions,
  renderMergeBody,
} from './classify/vocabulary.js'

// ── 向量通道（特征哈希，默认不接入召回）──
export {
  DEFAULT_DIM,
  HashEmbedder,
  cosine,
  encodeSparse,
  norm,
  scoreFromCosine,
} from './retrieve/vector.js'

// ── 向量通道的真实模型适配（R-VEC-01）──
export { createDenseEmbedder, denseToSparse } from './retrieve/dense.js'

// ── 文档层 ──
export {
  ANCHOR_STATES,
  createAnchor,
  hashPassage,
  resolveAnchor,
  splitPassages,
  validateAnchor,
} from './docs/anchor.js'
export {
  DOC_OPERATIONS,
  DocStore,
  annotateSection,
  appendToSection,
  docIdFromTitle,
  findPassageIn,
  normalizeRef,
  parseDocText,
  renderDocText,
  retractSection,
  supersedeSection,
} from './docs/store.js'

// ── 每轮摘要与时间线 ──
export {
  DIGEST_FACET,
  DIGEST_MAX_TOKENS,
  TIMELINE_TITLE,
  buildDigestPrompt,
  parseDigest,
  renderTimelineEntry,
  summarizeTurn,
} from './digest/summary.js'

// ── 级联注入（第 ③ 段：片段取舍）──
export {
  MAX_PASSAGES,
  buildPassagePrompt,
  collectPassages,
  parsePassageSelection,
  selectPassages,
} from './inject/passages.js'

// ── 跨语言等价类 ──
export { buildSynonymIndex, formsOf, mentionsAnyForm } from './classify/synonyms.js'
// ── 服务层（两个前端唯一的入口）──
export {
  CHANNEL_WEIGHTS,
  RRF_K,
  STRATEGY_VERSION as RETRIEVAL_STRATEGY_VERSION,
  MemoryService,
  formatAnchor,
  hashContent,
  memoryIdFromContent,
  parseAnchor,
} from './service.js'

// ── 迁移（旧库 → 统一模型）──
export {
  LEGACY_SCHEMA_VERSION,
  MIGRATION_REPORT_VERSION,
  mapLegacyRecord,
  migrateLegacyDatabase,
  readLegacyDatabase,
  reconcileMigration,
} from './migrate.js'
