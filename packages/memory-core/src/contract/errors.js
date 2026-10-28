/**
 * 错误码 —— 全栈唯一的失败语义表。
 *
 * ## 为什么要有稳定的错误码
 *
 * 两个前端（原生插件 / MCP）会把同一批失败翻译成各自协议的形态：
 * MCP 要把"业务错误"与"协议错误"分开（前者回给模型看，后者可能断连接），
 * 原生前端要决定"降级"还是"报错"。如果每层各自编字符串，翻译就不可靠。
 *
 * 所以：**码是契约，消息不是**。码一旦发布就不改语义；消息随时可以改措辞。
 *
 * ## 三类码，处置方式不同
 *
 * | 前缀 | 类别 | 调用方该怎么做 |
 * |---|---|---|
 * | `E_` | 可预期失败（参数/预算/不存在…） | 可以把 `message` 直接给模型看 |
 * | `E_GATE_` | 写入闸门拒绝（正常流程，不是异常） | **不要**当错误上报，这是设计行为 |
 * | `E_FATAL_` | 环境性失败（磁盘/版本/依赖…） | 应当降级并落审计，不该静默 |
 *
 * @module contract/errors
 */

/**
 * 错误码常量表。
 *
 * 值就是码本身，方便 `code === ERR.NOT_FOUND` 与日志里搜字符串两用。
 */
export const ERR = Object.freeze({
  // ── 输入与形状 ──────────────────────────────────────────────
  /** 请求形状不合法（缺字段、类型不对）。 */
  INVALID_REQUEST: 'E_INVALID_REQUEST',
  /** 未知的枚举值（kind / scope / status / channel）。 */
  INVALID_ENUM: 'E_INVALID_ENUM',
  /**
   * 属性原子不合法（语法错误、超长）。
   *
   * 已落地（U-ERR-01）：`parseAtom` 抛这个码；写入路径则**宽容**处理 ——
   * 坏 facet 被丢弃并计入 `stats().invalidFacets`，不丢整条记忆。
   * 严格校验在 `MemoryService.validateFacets(..., { strict: true })`。
   */
  INVALID_ATOM: 'E_INVALID_ATOM',

  // ── 存在性 ──────────────────────────────────────────────────
  /** 指定的记忆不存在（或已墓碑化）。 */
  NOT_FOUND: 'E_NOT_FOUND',
  /**
   * 指定的概念不存在。
   *
   * 由 `MemoryService.getConcept()` 抛（U-ERR-02 落地）。
   * 与"检索没命中"不同：那是空结果，不是错误 —— 调用方明确点名了一个
   * 概念却查不到，才该报错。
   */
  CONCEPT_NOT_FOUND: 'E_CONCEPT_NOT_FOUND',
  // SESSION_UNRESOLVED 已删除（U-ERR-03）。
  //
  // 原因不是"没实现"，是**设计上不该抛**：MCP 工具在没有会话时会刻意
  // 退到 `scope: global`（见 tools.js 的 memory_write/memory_update），
  // 理由写在代码注释里 —— 未绑定会话时仍要能写全局记忆。
  // 抛这个码会把这个刻意的回退变成错误，那是回归。

  // ── 预算与容量 ──────────────────────────────────────────────
  /** 注入超出预算且无法降级。 */
  BUDGET_EXCEEDED: 'E_BUDGET',
  /** 段前缀被破坏（会让缓存整体失效）。 */
  PREFIX_VIOLATION: 'E_PREFIX',
  // CAPACITY_EXCEEDED 已删除（U-ERR-04）。
  //
  // 本项目**没有"容量上限"这回事**：注入超预算走降级矩阵（截断 / 推迟 /
  // 丢弃，都记审计），词表与记录数不设硬上限。为一个不存在的限制保留
  // 错误码，只会让读代码的人以为那里有一道闸。

  // ── 分类（FCA）──────────────────────────────────────────────
  // NO_SUPPORT 已删除（U-ERR-05）。
  //
  // "无法构造概念"按设计就是**合法结果**（`IsElement ↔ ¬HasUpper`），
  // 它会被如实报成"这条是要素"，不是错误。原来的注释自己就写着
  // "按设计这是合法结果，不是错误" —— 那它就不该在 ERR 表里。
  /** 概念名冲突（label 已被别的内涵占用）。 */
  LABEL_CONFLICT: 'E_LABEL_CONFLICT',

  // ── 并发与状态 ──────────────────────────────────────────────
  /**
   * 并发写冲突（另一个写者持有锁超过等锁上限）。
   *
   * 已落地（U-ERR-06）：docs/lock.js 的 cquireLock 在等锁超时时抛它，
   * 同一份改动关掉了 U-CAP-03（文档写入的并发）。
   *
   * 注意它是**可重试**的：锁会在毫秒级释放，调用方应重试而不是放弃。
   */
  LOCKED: 'E_LOCKED',
  /**
   * 版本冲突（乐观并发：提交时的 version 与库里不符）。
   *
   * 已修（P1-3）：`docs/store.js` 的 `#write` 现在做版本校验，不符就抛这个码
   * 且什么都不写。调用方也可以主动传 `expected_version` 做长窗口校验。
   */
  VERSION_CONFLICT: 'E_VERSION_CONFLICT',

  // ── 环境（fatal 类）──────────────────────────────────────────
  /** 数据目录不可写 / 磁盘错误。 */
  STORAGE_UNAVAILABLE: 'E_FATAL_STORAGE',
  /** 索引损坏且无法重建。 */
  INDEX_CORRUPT: 'E_FATAL_INDEX',
  // LOG_UNAVAILABLE 已删除（U-ERR-08）。
  //
  // 事件层（Git）不可用时**必须降级而不是抛错** —— 那是 I6 的要求：
  // 记忆功能可以从"有 Git 历史"退到"纯文件"，但不能因此让写入失败。
  // 保留一个永远不该抛的码，会和降级语义直接冲突。
  /** 数据结构版本不兼容。 */
  SCHEMA_MISMATCH: 'E_FATAL_SCHEMA',
})

/**
 * 写入闸门的原因码。
 *
 * 这些**不是错误** —— 闸门拒绝是正常流程，四态里 `drop` 与 `defer`
 * 都不是异常。单列一张表是为了让"闸门统计"和"错误统计"互不污染。
 */
export const GATE_CODES = Object.freeze({
  /** 正常建立新行。 */
  ACCEPTED: 'gate-accepted',
  /** 与既有行实质相同，强化既有行。 */
  MERGED: 'gate-merged',
  /** 置信度不足，进观察期。 */
  DEFERRED_LOW_CONFIDENCE: 'gate-deferred-confidence',
  /** 内容太短，信息量不足。 */
  DROPPED_TOO_SHORT: 'gate-drop-short',
  /** 纯样板话（"好的""收到"）。 */
  DROPPED_BOILERPLATE: 'gate-drop-boilerplate',
  /** 纯凭据（密码/令牌），不允许入记忆。 */
  DROPPED_CREDENTIAL: 'gate-drop-credential',
  /** 以问句形式出现，是询问不是陈述。 */
  DROPPED_QUESTION: 'gate-drop-question',
  /**
   * 观察期结束仍未复现。
   *
   * @unimplemented(U-CAP-04) **core 没有实现 defer 过期清理**：
   * `purgeDeferred` 只存在于插件的 legacy 后端（`backend/sqlite.js`），
   * 而且它写审计时用的是硬编码的 `decision: 'PURGE'`，没使用这个码。
   *
   * 所以 `next` 路径（走 core）的观察期候选**永不清理**——这是真的缺口，
   * 不是"声明多余"。补法：把 `purgeCandidates` 移进 core，清理时用这个码
   * 写审计。见 `docs/未完成清单.md` 的 `U-CAP-04`。
   */
  DROPPED_DEFER_EXPIRED: 'gate-drop-defer-expired',
})

/**
 * 抽取结果的原因码 —— 回答"为什么这一轮没落库"。
 *
 * 设计依据：实测报告里"5 轮 0 条、只显示 gated=true"无法定位原因。
 * 把原因细分，让用户一眼看出是哪一种"没写成"。
 */
export const EXTRACTION_CODES = Object.freeze({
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
  /**
   * 抽取过程抛错。
   *
   * 值从 `'error'` 改成 `'extraction-error'`：`'error'` 是个通用词
   * （日志级别、配置状态都在用它），既容易和别处的语义混淆，
   * 也让「码值不得以裸字符串出现」这条机械检查无法区分。
   * 码值应当**独特到一眼能认出它来自哪张表**。
   */
  ERROR: 'extraction-error',
})

/**
 * 业务错误 —— 带稳定码的异常基类。
 *
 * 与普通 `Error` 的区别只有两点：带 `code`，且 `message` 被认为是
 * **可以给模型看**的（不含堆栈、不含内部路径）。
 */
export class MemoryError extends Error {
  /**
   * @param {string} code 见 {@link ERR}。
   * @param {string} message 面向人的说明。
   * @param {Record<string, unknown>} [details] 结构化补充（别放敏感信息）。
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
    /** @type {Record<string, unknown> | undefined} */
    this.details = details
  }

  /**
   * 能不能安全地把 `message` 交给模型。
   *
   * `E_FATAL_*` 一律不交（里面可能有路径与内部状态）。
   * @returns {boolean}
   */
  get safeToExpose() {
    return !this.code.startsWith('E_FATAL_')
  }
}

/**
 * 构造一个业务错误。
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {MemoryError}
 */
export function memoryError(code, message, details) {
  return new MemoryError(code, message, details)
}

/**
 * 判断一个值是不是本模块定义的业务错误。
 * @param {unknown} value
 * @returns {value is MemoryError}
 */
export function isMemoryError(value) {
  return value instanceof MemoryError
}

/**
 * 把任意抛出物归一成 `{ code, message, safeToExpose }`。
 *
 * 用于前端把异常翻译成协议错误（MCP）或降级记录（原生）之前，
 * 统一形状、避免各写一遍。
 *
 * @param {unknown} error
 * @returns {{ code: string, message: string, safeToExpose: boolean, details: Record<string, unknown> | undefined }}
 */
export function toErrorEnvelope(error) {
  if (isMemoryError(error)) {
    return {
      code: error.code,
      message: error.message,
      safeToExpose: error.safeToExpose,
      details: error.details,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    code: ERR.STORAGE_UNAVAILABLE,
    message,
    // 未知异常不交给模型：里面可能有路径、堆栈、内部状态。
    safeToExpose: false,
    details: undefined,
  }
}
