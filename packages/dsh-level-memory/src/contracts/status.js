/**
 * 记忆状态与作用域 —— 状态是闭集，作用域是三层隔离。
 *
 * ## 状态闭集
 *
 *   active      可被召回
 *   superseded  被更新的记忆取代（保留链，见 `supersededBy`）
 *   tombstoned  已「遗忘」，召回不再返回（**不物理删除**）
 *   expired     生命周期到期（仅在 `decay` 显式启用到期规则时出现）
 *
 * ### 迁移规则（确定性，无例外）
 *
 *   active -> superseded   仅当新记忆 kind 相同且 `KIND_POLICY[kind].supersedable`
 *   active -> tombstoned   仅当显式 `forget()`
 *   active -> expired      仅当 `decay` 显式启用到期规则
 *
 * 上述三条的**反向迁移一律禁止**：一个被遗忘或被取代的记忆不会自己复活。
 * 要重新获得它，只能重新 `store` 一条新记忆——这保证「曾经忘了什么」这件事
 * 永远可从日志里读出来（原则 11：会话历史与记忆长期保留）。
 *
 * ## 作用域三层
 *
 *   session   只当前会话可见（`scopeKey` = sessionId）
 *   workspace 当前工作区所有会话可见（`scopeKey` = 工作区路径）
 *   global    跨工作区可见（`scopeKey` = 空串）
 *
 * 召回时按「由内向外」检索：session -> workspace -> global。方向是刻意的：
 * 越具体的记忆越先被看到，越通用的越后。反过来会导致「全局偏好压过本会话
 * 的具体进展」。
 *
 * @module
 */

/**
 * 记忆状态闭集。
 *
 * 状态名是**持久化格式的一部分**（写进 sqlite 的 `status` 列）。
 * 改名即是破坏性变更，需要迁移脚本。
 */
export const MemoryStatus = /** @type {const} */ ({
  ACTIVE: 'active',
  SUPERSEDED: 'superseded',
  TOMBSTONED: 'tombstoned',
  EXPIRED: 'expired',
})

/** 全部状态的稳定枚举（顺序即召回排序的优先级，见 `STATUS_RANK`）。 */
export const MEMORY_STATUSES = /** @type {const} */ ([
  MemoryStatus.ACTIVE,
  MemoryStatus.SUPERSEDED,
  MemoryStatus.TOMBSTONED,
  MemoryStatus.EXPIRED,
])

/**
 * 状态在召回排序中的优先级（**数值越小越优先**）。
 *
 * 它是确定性排序的显式定序键之一。注意 `tombstoned` 与 `expired` 根本不会
 * 进入候选集（见 `RECALLABLE_STATUSES`），保留本表是为了让 debug 输出与
 * 排序键在任何状态组合下都完整可读，而不是 undefined。
 *
 * @type {Readonly<Record<string, number>>}
 */
export const STATUS_RANK = Object.freeze({
  [MemoryStatus.ACTIVE]: 0,
  [MemoryStatus.SUPERSEDED]: 1,
  [MemoryStatus.EXPIRED]: 2,
  [MemoryStatus.TOMBSTONED]: 3,
})

/**
 * 允许被召回的状态集合。
 *
 * `superseded` **可召回**是刻意的：被取代的决定仍有历史价值（「我们曾经
 * 决定过 X，后来改成 Y」），而排序会把 `active` 排在它前面。只有显式遗忘
 * （`tombstoned`）与到期（`expired`）才不可见——这对应 B7 的「遗忘 =
 * 检索不到」。
 */
export const RECALLABLE_STATUSES = /** @type {const} */ ([
  MemoryStatus.ACTIVE,
  MemoryStatus.SUPERSEDED,
])

/** 记忆作用域 —— 三层隔离。 */
export const MemoryScope = /** @type {const} */ ({
  /** 只在当前会话可见。`scopeKey` = sessionId。 */
  SESSION: 'session',
  /** 当前工作区所有会话可见。`scopeKey` = 工作区路径。 */
  WORKSPACE: 'workspace',
  /** 跨工作区可见。`scopeKey` = ''（空串，恒为常量）。 */
  GLOBAL: 'global',
})

/** 全部作用域的稳定枚举。 */
export const MEMORY_SCOPES = /** @type {const} */ ([
  MemoryScope.SESSION,
  MemoryScope.WORKSPACE,
  MemoryScope.GLOBAL,
])

/**
 * 召回时的作用域展开顺序：由内向外。
 *
 * 返回 `[{ scope, scopeKey }, ...]`，供查询构造 `IN` 条件使用。
 * 顺序固定，因此同一份数据跨实现得到同一份候选多重集。
 *
 * ## `includeGlobal` 与 `includeWorkspace`
 *
 * 这两个开关服务于**会话隔离**：默认配置下记忆只在本会话可见，所以召回应
 * 当只查 `session` 作用域。把 global 硬编码进结果会让"隔离"变成一句空话
 * ——库里所有全局记忆照样能被任何会话读到。
 *
 * 默认都是 `true`，保持"由内向外"的完整语义；只有调用方显式要求隔离时
 * 才关掉。
 *
 * @param {{
 *   scope: typeof MEMORY_SCOPES[number],
 *   scopeKey: string,
 *   sessionKey?: string,
 *   workspaceKey?: string,
 *   includeWorkspace?: boolean,
 *   includeGlobal?: boolean,
 * }} context
 *   调用方上下文。`sessionKey` / `workspaceKey` 缺省时用 `scopeKey` 兜底。
 * @returns {Array<{ scope: typeof MEMORY_SCOPES[number], scopeKey: string }>}
 */
export function expandScopes(context) {
  const sessionKey = context.sessionKey ?? (context.scope === MemoryScope.SESSION ? context.scopeKey : '')
  const workspaceKey = context.workspaceKey ?? (context.scope === MemoryScope.WORKSPACE ? context.scopeKey : '')
  const includeWorkspace = context.includeWorkspace !== false
  const includeGlobal = context.includeGlobal !== false
  /** @type {Array<{ scope: typeof MEMORY_SCOPES[number], scopeKey: string }>} */
  const out = []
  if (sessionKey) out.push({ scope: MemoryScope.SESSION, scopeKey: sessionKey })
  if (workspaceKey && includeWorkspace) out.push({ scope: MemoryScope.WORKSPACE, scopeKey: workspaceKey })
  if (includeGlobal) out.push({ scope: MemoryScope.GLOBAL, scopeKey: '' })
  return out
}

/**
 * 判断一个值是否是合法作用域。
 * @param {unknown} value
 * @returns {value is typeof MEMORY_SCOPES[number]}
 */
export function isMemoryScope(value) {
  return typeof value === 'string' && /** @type {readonly string[]} */ (MEMORY_SCOPES).includes(value)
}

/**
 * 判断一个值是否是合法状态。
 * @param {unknown} value
 * @returns {value is typeof MEMORY_STATUSES[number]}
 */
export function isMemoryStatus(value) {
  return typeof value === 'string' && /** @type {readonly string[]} */ (MEMORY_STATUSES).includes(value)
}

/**
 * 判断一个状态是否可召回。
 * @param {string} status
 * @returns {boolean}
 */
export function isRecallable(status) {
  return /** @type {readonly string[]} */ (RECALLABLE_STATUSES).includes(status)
}

/**
 * 抽取结果的**状态码**（`memory_stats.extraction.last.code`）。
 *
 * ## 为什么这里有一份，core 里也有一份
 *
 * 插件的 legacy 后端（`host/facade.js`）**不依赖** `@level0000x/memory-core`——
 * core 对本插件是**可选**的（只有 `backend/bridge.js` 用动态 import 接它）。
 * 所以 legacy 路径需要自己的声明。
 *
 * ## 两份必须一致
 *
 * core 的 `EXTRACTION_CODES` 与这张表是同一语义的两个载体。
 * `test/contracts/extraction-codes.spec.js` 有一条断言逐值比对，
 * **任何一边改了而另一边没跟上，测试会红**。
 *
 * 这是"允许复制但必须钉住"的标准处理（见缺陷记录里"同一语义两处实现"
 * 那一条）。替代方案是让 legacy 路径也依赖 core——那会破坏"core 可选"，
 * 代价更大。
 *
 * ## 值的形状
 *
 * 每个值都**独特到一眼能认出它来自抽取状态**（带连字符的英文短语），
 * 不用 `'error'` 这种通用词——否则机械检查无法把它和日志级别区分开。
 */
export const ExtractionCode = /** @type {const} */ ({
  /** 真的写入了。 */
  WRITTEN: 'written',
  /** 模型跑过，认为没有值得记的。 */
  MODEL_FOUND_NOTHING: 'model-found-nothing',
  /** 模型给出了条目，但全被闸门拒/延后。 */
  GATE_REJECTED: 'gate-rejected',
  /** 免费闸门判定本轮没有可记信号（常态）。 */
  NO_SIGNAL: 'no-signal',
  /** 自上次抽取以来没有新内容。 */
  NO_NEW_CONTENT: 'no-new-content',
  /** 抽取能力未激活（关掉了 / 无可用模型）。 */
  EXTRACTOR_INACTIVE: 'extractor-inactive',
  /** 抽取过程抛错。 */
  ERROR: 'extraction-error',
})

/** 全部抽取状态码的稳定枚举。 */
export const EXTRACTION_CODES = /** @type {const} */ ([
  ExtractionCode.WRITTEN,
  ExtractionCode.MODEL_FOUND_NOTHING,
  ExtractionCode.GATE_REJECTED,
  ExtractionCode.NO_SIGNAL,
  ExtractionCode.NO_NEW_CONTENT,
  ExtractionCode.EXTRACTOR_INACTIVE,
  ExtractionCode.ERROR,
])

