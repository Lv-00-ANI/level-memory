/**
 * 会话文本累积 —— 给记忆抽取提供「本轮新增了什么」。
 *
 * ## 为什么是"增量"而不是整个会话
 *
 * 一个自然的想法是学 compaction：把整个会话前缀复放一遍，让辅助调用命中
 * 前缀缓存。那条路在 compaction 里是对的（它只在压力大时才跑一次），但对
 * **每轮都跑**的记忆抽取有致命风险：
 *
 *   - 缓存 miss（TTL 过期、前缀恰好变了）时，一次请求就是几十万 token；
 *   - 而这个 miss 的触发条件恰好是"前缀变了"，也就是我们最该省钱的时候。
 *
 * 增量抽取只发本轮新增内容（通常 1–5k token），成本可预测、不依赖缓存状态。
 * 代价是抽取看不到全局上下文——但记忆本来就是增量积累的，不缺这个。
 *
 * ## 采什么、不采什么
 *
 * | 来源 | 采 | 理由 |
 * |---|---|---|
 * | 用户消息 | ✅ 全文 | 偏好、指令、决定的高密度来源 |
 * | 助手可见文本 | ✅ 截断 | 决定与理由常在这里陈述 |
 * | 工具调用 + 结果 | ✅ 摘要 | 坑（错误 + 修复）与环境事实的来源 |
 * | 思考过程 | ❌ | 不是会话事实，且极易裹入噪声 |
 * | 系统/开发者消息 | ❌ | 那是 harness 自己的文本，不是用户的项目知识 |
 *
 * ## 每类都有独立上限
 *
 * 一类内容挤爆预算会挤掉别的类别。分开封顶让"用户说了什么"永远有位置，
 * 不会被工具输出淹没。
 *
 * @module
 */

/** 用户文本总上限（字符）。用户说的最重要，给最大额度。 */
export const MAX_USER_CHARS = 4000

/** 助手可见文本总上限。决定常在回答里陈述，但优先级低于用户原话。 */
export const MAX_ASSISTANT_CHARS = 3000

/** 工具往返总上限。坑与环境事实的来源。 */
export const MAX_TOOL_CHARS = 4000

/** 单条工具输出的截断长度（字符）。完整输出常是几百行，没有记忆价值。 */
export const MAX_SINGLE_TOOL_CHARS = 600

/**
 * 一条被采集的片段。
 *
 * @typedef {object} TranscriptEntry
 * @property {'user'|'assistant'|'tool'} kind
 * @property {string} text
 */

/**
 * 本轮会话文本的累积器。
 *
 * 每轮开始时 `reset()`，事件进来时 `add*()`，轮结束时 `render()`。
 */
export class TurnTranscript {
  constructor() {
    /** @type {TranscriptEntry[]} */
    this.entries = []
    /** @type {number} 各类已用字符数。 */
    this.used = { user: 0, assistant: 0, tool: 0 }
    /** @type {number} 因超限被丢掉的片段数（诊断用）。 */
    this.dropped = 0
    /**
     * 最近一条用户消息的纯文本。
     *
     * 注入用它是为了**用当前问题去召回相关记忆**——用整轮文本当查询会把
     * 工具输出里的噪声也当成检索意图。
     * @type {string}
     */
    this.latestUserText = ''
    /**
     * 已处理到的条目位置。
     *
     * 实时提取消费过某段内容后，游标推进，轮末的兜底提取就只看到新增部分。
     * @type {number}
     */
    this.cursor = 0
  }

  /** 清空，准备下一轮。 */
  reset() {
    this.entries = []
    this.used = { user: 0, assistant: 0, tool: 0 }
    this.dropped = 0
    this.cursor = 0
    // 注意：**不清空** `latestUserText`。它跨轮保留，因为 `agent/pre-step`
    // 与 `session/event` 的到达顺序不保证——用户消息可能在本轮 step 之前
    // 就记录过，清空会让注入拿不到查询文本。
  }

  /** 是否没有任何内容。 */
  get isEmpty() {
    return this.entries.length === 0
  }

  /**
   * 追加一条片段。超上限时**丢弃并计数**，不静默截断已有内容。
   *
   * 为什么丢弃新内容而不是裁剪旧内容：先到的往往是用户原话，后到的是
   * 工具输出。丢掉后者对记忆质量损害更小。
   *
   * @param {'user'|'assistant'|'tool'} kind
   * @param {string} text
   * @param {number} limit
   * @returns {boolean} 是否被接受。
   */
  add(kind, text, limit) {
    if (typeof text !== 'string') return false
    const trimmed = text.trim()
    if (trimmed.length === 0) return false
    if (this.used[kind] + trimmed.length > limit) {
      this.dropped += 1
      return false
    }
    this.entries.push({ kind, text: trimmed })
    this.used[kind] += trimmed.length
    return true
  }

  /**
   * 采集一条用户消息。
   * @param {string} text
   * @returns {boolean}
   */
  addUser(text) {
    if (typeof text === 'string' && text.trim().length > 0) {
      this.latestUserText = text.trim()
    }
    return this.add('user', text, MAX_USER_CHARS)
  }

  /**
   * 采集助手可见文本。
   * @param {string} text
   * @returns {boolean}
   */
  addAssistant(text) {
    return this.add('assistant', text, MAX_ASSISTANT_CHARS)
  }

  /**
   * 采集一次工具往返。
   *
   * 只保留工具名 + 截断后的输出。完整输出常是几百行源码或日志，对"记住
   * 什么值得记"没有帮助。
   *
   * @param {string} toolName
   * @param {string} result
   * @param {boolean} [isError]
   * @returns {boolean}
   */
  addTool(toolName, result, isError = false) {
    const body = typeof result === 'string' ? result.slice(0, MAX_SINGLE_TOOL_CHARS) : ''
    const head = isError ? `[error] ${toolName}` : `[ok] ${toolName}`
    return this.add('tool', body.length > 0 ? `${head}: ${body}` : head, MAX_TOOL_CHARS)
  }

  /**
   * 渲染成给抽取器的文本。
   *
   * 每段带角色标签，让模型知道哪句是用户说的、哪句是工具输出。**不编造
   * 序号或时间**——那些对抽取没有价值，且会让同一轮内容在两次渲染中不同。
   *
   * @returns {string}
   */
  render() {
    if (this.entries.length === 0) return ''
    return this.entries.map((entry) => `[${entry.kind}] ${entry.text}`).join('\n\n')
  }

  /**
   * 渲染**自上次标记以来**新增的内容。
   *
   * ## 为什么需要它
   *
   * 实时提取意味着"一条值得记的话一出现就抽"，而不是等到轮末。但轮末还要
   * 再抽一次（补上工具结果里的坑）。如果两次都渲染全文，同一段内容会被抽
   * 两遍——内容寻址能去重，但**两次模型调用**的账已经花掉了。
   *
   * 游标让每段内容只被抽取一次：实时那次消费了用户消息，轮末那次只看到
   * 助手回答与工具往返。
   *
   * @returns {string}
   */
  renderDelta() {
    if (this.cursor >= this.entries.length) return ''
    return this.entries
      .slice(this.cursor)
      .map((entry) => `[${entry.kind}] ${entry.text}`)
      .join('\n\n')
  }

  /**
   * 把游标推到末尾（表示"到这里的内容已被处理"）。
   * @returns {number} 被消费的条目数。
   */
  markExtracted() {
    const consumed = Math.max(0, this.entries.length - this.cursor)
    this.cursor = this.entries.length
    return consumed
  }

  /**
   * 诊断信息（供 `memory_stats`）。
   * @returns {{ entries: number, used: Record<string, number>, dropped: number, chars: number, unextracted: number }}
   */
  describe() {
    return {
      entries: this.entries.length,
      used: { ...this.used },
      dropped: this.dropped,
      chars: this.used.user + this.used.assistant + this.used.tool,
      unextracted: Math.max(0, this.entries.length - this.cursor),
    }
  }
}

/**
 * 从 DSH 消息对象里抽取可见文本。
 *
 * 消息的 `content` 是内容块数组。只取 `text` 块——`thinking` 不是会话事实，
 * `tool-call` 由工具往返路径单独处理。
 *
 * @param {{ content?: readonly unknown[] } | null | undefined} message
 * @returns {string}
 */
export function visibleText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  /** @type {string[]} */
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const node = /** @type {{ type?: unknown, text?: unknown }} */ (block)
    if (node.type !== 'text') continue
    if (typeof node.text === 'string' && node.text.length > 0) parts.push(node.text)
  }
  return parts.join('\n')
}

/**
 * 从工具结果消息里抽取工具名与输出。
 *
 * @param {{ content?: readonly unknown[] } | null | undefined} message
 * @returns {{ toolName: string, output: string, isError: boolean }}
 */
export function toolOutcome(message) {
  const content = message?.content
  const record = /** @type {{ toolName?: unknown, isError?: unknown }} */ (message ?? {})
  let toolName = typeof record.toolName === 'string' ? record.toolName : 'tool'
  /** @type {string[]} */
  const parts = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const node = /** @type {{ type?: unknown, text?: unknown, toolName?: unknown }} */ (block)
      if (typeof node.toolName === 'string' && node.toolName.length > 0) toolName = node.toolName
      if (typeof node.text === 'string' && node.text.length > 0) parts.push(node.text)
    }
  }
  return {
    toolName,
    output: parts.join('\n'),
    isError: record.isError === true,
  }
}
