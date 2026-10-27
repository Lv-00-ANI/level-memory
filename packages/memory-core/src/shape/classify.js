/**
 * 内容形态档 —— 两层五个标签。
 *
 * ## 为什么用"档"而不是限制
 *
 * 早先的做法是用**限制**避免长文本：原子最多 8 个、值最多 64 字符、
 * 正文太短就拒。那等于说"太长的东西不许进"——但**有些东西本身就是长文本**
 * （一份配置、一段日志、一个决定的前因后果）。把它们挡在门外是错的。
 *
 * 改成"档"之后，"长"不再是拒绝理由，而是一个**被记录、被利用**的属性：
 *
 * | 层 | 标签 | 影响 |
 * |---|---|---|
 * | 长度 | `short` / `medium` / `long` | 注入预算分配、检索过滤、写入门槛 |
 * | 结构 | `formatted` / `unformatted` | 渲染策略（分条 vs 段落） |
 *
 * ## 两层是正交的，**不能**并成一层
 *
 * 如果把 `short` 当成 facets 原子塞进概念格，`domain:build, short` 与
 * `domain:build, long` 就会变成两个概念——概念数按长度档翻倍。
 * 所以长度/结构档**只做索引与渲染的过滤条件**，不参与 FCA。
 *
 * ## 为什么用 token 而不是字符数
 *
 * 中文 100 字与英文 100 字符的信息量差约 3 倍。按字符分档会把中文
 * 系统性地判成"长"、英文判成"短"。`estimateTokens` 已经做了按字符类别的
 * 加权估算，直接复用。
 *
 * ## LLM 可以修正它
 *
 * 这里给的是**确定性初判**（零模型调用）。写入路径上若配置启用了 LLM，
 * 由 `reviseShape()` 交给模型复核——见 `shape/revise`。
 * 初判存在的作用是：模型不可用时仍然有合理的档位，而且给模型一个可修正的基线。
 *
 * @module shape/classify
 */

import { estimateTokens } from '../inject/compiler.js'

/** 长度档闭集。 */
export const LENGTH_TIERS = Object.freeze(['short', 'medium', 'long'])

/** 结构档闭集。 */
export const STRUCTURE_TIERS = Object.freeze(['formatted', 'unformatted'])

/**
 * 长度档的 token 边界。
 *
 * - `short`：≤ 64 token —— 一句话的事实、偏好、命令。
 * - `medium`：≤ 320 token —— 带上下文的决定、几条并列的约定。
 * - `long`：> 320 token —— 一份配置、一段完整日志、一条带前因后果的记录。
 *
 * 320 这个上限来自注入预算：默认单条注入预算量级在数百 token，
 * 超过它的内容无论如何都要另想办法（摘要/分段），所以归为 `long`。
 */
export const LENGTH_BOUNDS = Object.freeze({ shortMax: 64, mediumMax: 320 })

/**
 * 判断正文的长度档。
 *
 * @param {string} body
 * @returns {'short' | 'medium' | 'long'}
 */
export function lengthTierOf(body) {
  const tokens = estimateTokens(String(body ?? ''))
  if (tokens <= LENGTH_BOUNDS.shortMax) return 'short'
  if (tokens <= LENGTH_BOUNDS.mediumMax) return 'medium'
  return 'long'
}

/**
 * 判断正文的结构档。
 *
 * `formatted` 的判据（任一命中）：
 * - 出现 Markdown 列表标记（行首 `-` / `*` / `1.`）；
 * - 出现围栏代码块；
 * - 出现两条以上的 `key: value` 行（配置/键值片段）；
 * - 出现表格分隔（`|` 一行的两列以上）。
 *
 * 判据刻意**只看行首结构**，不看正文里的标点——"他说'第一，第二'"
 * 不是格式化内容。
 *
 * @param {string} body
 * @returns {'formatted' | 'unformatted'}
 */
export function structureTierOf(body) {
  const text = String(body ?? '')
  if (text.trim().length === 0) return 'unformatted'

  // 围栏代码块。
  if (/^\s*```/m.test(text)) return 'formatted'

  const lines = text.split('\n')

  // Markdown 列表：行首 `-` / `*` / `+` / 数字序号，后跟空格。
  let listLines = 0
  // 键值行：`key: value`，key 不含空格（避免把叙述段落里的冒号误判）。
  let kvLines = 0
  // 表格行：以 `|` 开头且至少两列。
  let tableLines = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    if (/^[-*+]\s+\S/.test(trimmed) || /^\d+[.)]\s+\S/.test(trimmed)) listLines += 1
    if (/^[\w.-]{1,32}:\s+\S/.test(trimmed)) kvLines += 1
    if (/^\|.*\|/.test(trimmed) && trimmed.split('|').length >= 3) tableLines += 1
  }

  // 两条以上的同类结构行才算"格式化"：单条列表项可能就是一句普通陈述。
  if (listLines >= 2 || kvLines >= 2 || tableLines >= 2) return 'formatted'
  return 'unformatted'
}

/**
 * 一次性判定两层档位。
 *
 * @param {string} body
 * @returns {{ length: 'short' | 'medium' | 'long', structure: 'formatted' | 'unformatted', tokens: number }}
 */
export function classifyShape(body) {
  const text = String(body ?? '')
  return {
    length: lengthTierOf(text),
    structure: structureTierOf(text),
    tokens: estimateTokens(text),
  }
}

/**
 * 校验一个档位对象是否合法。
 *
 * @param {unknown} value
 * @returns {string[]} 违规描述；空数组 = 合法。
 */
export function validateShape(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return ['shape must be an object']
  }
  const shape = /** @type {Record<string, unknown>} */ (value)
  /** @type {string[]} */
  const issues = []
  if (!LENGTH_TIERS.includes(/** @type {any} */ (shape.length))) {
    issues.push(`shape.length must be one of ${LENGTH_TIERS.join(', ')}`)
  }
  if (!STRUCTURE_TIERS.includes(/** @type {any} */ (shape.structure))) {
    issues.push(`shape.structure must be one of ${STRUCTURE_TIERS.join(', ')}`)
  }
  return issues
}

/**
 * 长度档对应的**建议注入预算**（token）。
 *
 * 用途：注入时按条目的实际大小分配预算，而不是让一条长文本吃掉整段配额。
 *
 * 返回值是"这一条最多该占多少"，实际注入仍受整体预算约束。
 *
 * @param {string} tier
 * @returns {number}
 */
export function suggestedBudget(tier) {
  switch (tier) {
    case 'short':
      return 96
    case 'medium':
      return 320
    default:
      // 长文本整体进候选，但单条注入只给一个上限——更多的需要摘要或分段。
      return 512
  }
}
