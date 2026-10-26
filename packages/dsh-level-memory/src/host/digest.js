/**
 * S0 —— 滚动摘要段。
 *
 * ## 这一段的职责
 *
 * 承载「会话余下生命周期内大概率不再变化」的内容：发生了什么、得出了什么
 * 结论、当前处于哪个阶段。它**不是**逐条记忆（那是注入槽的活），而是
 * 一份可以被压缩的叙述。
 *
 * ## 两个来源，优先用免费的那个
 *
 * ### 来源一：宿主的 compaction 摘要（免费、准确）
 *
 * DSH 的 `compaction-basic` 在压缩上下文时会生成一份结构化摘要，写成一个
 * `user/message`，`source.kind === 'compact-checkpoint'`，正文用
 * `<compacted-summary>` 标签包裹。
 *
 * 那份摘要**已经概括了被压缩掉的历史**，正好就是我们想要的东西。直接拿来
 * 当 S0 是零成本的——不需要再调一次模型。
 *
 * ### 来源二：我们自己的 LLM 摘要（收费、受闸门控制）
 *
 * 如果宿主没有 compaction（或还没触发），就自己生成。触发条件：
 *
 *   - 距上次生成 ≥ `minIntervalTurns`（默认 10 轮），**且**
 *   - 待摘要的内容 ≥ `minPendingChars`（默认 2000 字符）
 *
 * 两个条件都要满足。只满足前者是浪费（10 轮可能只说了几句话）；只满足
 * 后者会在密集对话里每轮都摘要。
 *
 * ## 为什么需要跨轮累积
 *
 * 滚动摘要必须涵盖"自上次摘要以来"的全部内容。但每轮的 transcript 会被
 * 清空（那是给抽取用的）。所以这里单独维护一个 `pendingSource` 缓冲：
 * 每轮追加，摘要后清空。
 *
 * 缓冲超上限时**提前触发摘要**，而不是丢弃最旧内容——丢弃会让摘要漏掉
 * 一段历史，而漏掉的恰恰是最早（最需要被概括）的部分。
 *
 * @module
 */

/** compaction 摘要的正文标签。 */
export const SUMMARY_OPEN_TAG = '<compacted-summary>'
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** compaction checkpoint 的 source 标记。 */
export const COMPACT_CHECKPOINT_KIND = 'compact-checkpoint'

/** 待摘要缓冲的字符上限。超过就提前生成摘要。 */
export const MAX_PENDING_CHARS = 40_000

/** 默认的最小待摘要字符数（低于它不值得调一次模型）。 */
export const DEFAULT_MIN_PENDING_CHARS = 2000

/** 默认的生成间隔（轮）。 */
export const DEFAULT_MIN_INTERVAL_TURNS = 10

/**
 * 从一条会话消息里提取 compaction 摘要正文。
 *
 * 返回 `null` 表示这不是一条 checkpoint 消息——调用方据此跳过。
 *
 * @param {any} message DSH 的 `Message`。
 * @returns {string | null}
 */
export function extractCompactionSummary(message) {
  if (message === null || typeof message !== 'object') return null
  const source = /** @type {{ kind?: unknown }} */ (message).source
  if (source === null || typeof source !== 'object') return null
  if (/** @type {{ kind?: unknown }} */ (source).kind !== COMPACT_CHECKPOINT_KIND) return null

  const content = /** @type {{ content?: unknown }} */ (message).content
  if (!Array.isArray(content)) return null
  /** @type {string[]} */
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const node = /** @type {{ type?: unknown, text?: unknown }} */ (block)
    if (node.type !== 'text' || typeof node.text !== 'string') continue
    parts.push(node.text)
  }
  const joined = parts.join('\n')
  if (joined.length === 0) return null

  // 剥掉标签。取第一对标签之间的内容；没有标签时整段都当摘要。
  const open = joined.indexOf(SUMMARY_OPEN_TAG)
  if (open === -1) {
    const trimmed = joined.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  const start = open + SUMMARY_OPEN_TAG.length
  const close = joined.indexOf(SUMMARY_CLOSE_TAG, start)
  const body = (close === -1 ? joined.slice(start) : joined.slice(start, close)).trim()
  return body.length > 0 ? body : null
}

/**
 * S0 摘要的运行时状态。
 */
export class DigestState {
  constructor() {
    /** @type {string} 当前摘要正文。 */
    this.text = ''
    /** @type {'none'|'compaction'|'llm'} 当前内容的来源。 */
    this.source = 'none'
    /** @type {number} 生成时的轮次。 */
    this.generatedTurn = -1
    /** @type {string} 自上次摘要以来累积的待摘要内容。 */
    this.pendingSource = ''
    /** @type {number} 自上次摘要以来的轮数。 */
    this.turnsSince = 0
    /** @type {number} 累计生成次数（诊断用）。 */
    this.generated = 0
    /** @type {number} 从 compaction 复用的次数（诊断用）。 */
    this.reusedFromCompaction = 0
    /** @type {string | null} 最近一次生成失败的原因。 */
    this.lastError = null
  }

  /**
   * 追加一轮的内容到待摘要缓冲。
   *
   * @param {string} text
   * @param {number} [maxPending] 缓冲上限；超过时截断**尾部保留**？
   *   不——这里不截断，只标记需要尽快摘要（见 `isDue`）。
   * @returns {boolean} 是否接受了内容。
   */
  append(text) {
    if (typeof text !== 'string' || text.trim().length === 0) return false
    this.turnsSince += 1
    this.pendingSource += `${this.pendingSource.length > 0 ? '\n\n' : ''}${text.trim()}`
    return true
  }

  /**
   * 判断是否该生成新摘要。
   *
   * 两个条件都要满足：间隔够长**且**待摘要内容够多。理由见文件头。
   *
   * @param {object} options
   * @param {number} options.currentTurn
   * @param {number} [options.minIntervalTurns]
   * @param {number} [options.minPendingChars]
   * @returns {{ due: boolean, reason: string }}
   */
  isDue(options) {
    const minInterval = options.minIntervalTurns ?? DEFAULT_MIN_INTERVAL_TURNS
    const minChars = options.minPendingChars ?? DEFAULT_MIN_PENDING_CHARS

    if (this.pendingSource.length === 0) {
      return { due: false, reason: 'nothing pending to summarize' }
    }
    // 缓冲接近上限时提前触发：**不能等到满**，否则要么丢内容要么超长。
    if (this.pendingSource.length >= MAX_PENDING_CHARS) {
      return { due: true, reason: `pending buffer reached ${this.pendingSource.length} chars` }
    }
    if (this.turnsSince < minInterval) {
      return { due: false, reason: `only ${this.turnsSince}/${minInterval} turns since the last summary` }
    }
    if (this.pendingSource.length < minChars) {
      return { due: false, reason: `only ${this.pendingSource.length}/${minChars} chars pending` }
    }
    return { due: true, reason: `${this.turnsSince} turns and ${this.pendingSource.length} chars since the last summary` }
  }

  /**
   * 写入新摘要并清空缓冲。
   *
   * @param {string} text
   * @param {'compaction'|'llm'} source
   * @param {number} turn
   */
  replace(text, source, turn) {
    this.text = typeof text === 'string' ? text.trim() : ''
    this.source = source
    this.generatedTurn = turn
    this.pendingSource = ''
    this.turnsSince = 0
    this.generated += 1
    if (source === 'compaction') this.reusedFromCompaction += 1
  }

  /** 诊断信息。 */
  describe() {
    return {
      source: this.source,
      chars: this.text.length,
      generatedTurn: this.generatedTurn,
      generated: this.generated,
      reusedFromCompaction: this.reusedFromCompaction,
      pendingChars: this.pendingSource.length,
      turnsSince: this.turnsSince,
      ...(this.lastError === null ? {} : { lastError: this.lastError }),
    }
  }
}

/**
 * 生成滚动摘要的提示词。
 *
 * 三个要求：
 *
 * 1. **合并而不是重写**：已有摘要里"仍然成立"的部分要保留。丢掉它们等于
 *    每 10 轮把更早的历史忘一遍。
 * 2. **丢弃过时内容**：已完成的待办、已被推翻的决定不该留在摘要里。
 * 3. **限制长度**：摘要有段预算（默认 4096 token），超了会挤掉注入槽。
 *
 * @param {object} input
 * @param {string} input.previous 已有摘要（可能为空）。
 * @param {string} input.incoming 待合并的新内容。
 * @param {number} input.maxChars 摘要正文的字符上限。
 * @returns {string}
 */
export function buildSummaryPrompt(input) {
  const lines = [
    '你是会话摘要器。把下面的内容合并成一份**滚动摘要**，供后续轮次参考。',
    '',
    '要求：',
    '1. 已有摘要里**仍然成立**的内容必须保留（不要因为它是旧的而丢掉）。',
    '2. 丢弃已经过时的内容：已完成的待办、已被推翻的决定、已经解决的错误。',
    '3. 保留专有名词、路径、命令、版本号、错误码的原文，不要改写。',
    `4. 整个摘要不超过 ${input.maxChars} 字符。`,
    '5. 用陈述句，不要用"我们"、不要写"以上"、不要回答问题。',
    '6. 只输出摘要正文，不要任何前言或解释。',
    '',
  ]
  if (input.previous.trim().length > 0) {
    lines.push('<<<已有摘要>>>', input.previous.trim(), '<<<结束>>>', '')
  }
  lines.push('<<<新增内容>>>', input.incoming.trim(), '<<<结束>>>')
  return lines.join('\n')
}

/**
 * 把摘要裁到段预算内。
 *
 * 从尾部截断（保留开头）：摘要的开头通常是"这是什么项目/在做什么"，
 * 信息密度最高；结尾是最近细节，丢掉的损失相对小。
 *
 * @param {string} text
 * @param {number} tokens 段预算（token）。
 * @returns {string}
 */
export function clipDigest(text, tokens) {
  if (typeof text !== 'string') return ''
  // 与 `estimateTokens` 同一口径：约 3 字符/token（中文），取保守上界。
  const limit = Math.max(0, Math.trunc(tokens) * 3)
  if (limit === 0) return ''
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}
