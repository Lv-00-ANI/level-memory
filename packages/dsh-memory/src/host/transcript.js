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
 *
 * ## 采什么：由模型判断，不由我们预筛
 *
 * 值得记的内容可能出现在任何一类发言里：
 *
 * | 来源 | 可能包含什么 |
 * |---|---|
 * | 用户发言 | 偏好、指令、决定、约束 |
 * | 代理发言 | 决定的理由、结论、"以后就这样" |
 * | 子代理回复 | 调研结论、独立判断 |
 * | 工具往返 | 读取到的文件内容、命令输出、报错与修复 |
 *
 * 所以这里**不做"值不值得记"的判断**——那是模型的活。我们只做一件事：
 * **给每段内容打上来源标签**，让模型知道哪句是用户说的、哪句是命令输出、
 * 哪句是另一个代理说的。判断质量取决于这个标签是否准确。
 *
 * ## 唯一的排除：我们自己的输出
 *
 * 有一类内容必须排除，而这**不是判断问题**：我们自己注入的运行时快照。
 * 它里面就是已经存进库的记忆（`## 相关记忆 - [preference] ...`）。
 *
 * 把它再喂给抽取器，等于让自己读自己的输出——即使模型判断正确也只是把
 * 同样的文本再抽一遍（内容寻址能去重，但模型调用已经花掉了）；判断出错时
 * 会生成改写过的重复记忆，越滚越多。
 *
 * **这不是按来源硬筛**：`runtime-context` 里也可能有值得记的东西（比如
 * AGENTS.md 的项目约定）。排除条件是**精确的**——只有当这份快照的
 * `source.sections` 里包含我们自己的贡献名时才跳过。
 *
 * ## 每类都有独立上限
 *
 * 一类内容挤爆预算会挤掉别的类别。分开封顶让"用户说了什么"永远有位置，
 * 不会被工具输出淹没。
 *
 * @module
 */

import { findOwnSection } from '../features/shared/sanitize.js'

/** 用户文本总上限（字符）。用户说的最重要，给最大额度。 */
export const MAX_USER_CHARS = 4000

/** 代理（助手）文本总上限。决定常在回答里陈述，但优先级低于用户原话。 */
export const MAX_AGENT_CHARS = 3000

/** 子代理回复总上限。委派任务的结论与独立判断。 */
export const MAX_SUBAGENT_CHARS = 3000

/** 工具往返总上限。坑、读取内容、环境事实的来源。 */
export const MAX_TOOL_CHARS = 6000

/** 注入型上下文总上限。AGENTS.md、运行时策略等。 */
export const MAX_CONTEXT_CHARS = 3000

/** 单条工具输出的截断长度（字符）。完整输出常是几百行，没有记忆价值。 */
export const MAX_SINGLE_TOOL_CHARS = 800

/**
 * 一条被采集的片段。
 *
 * `kind` 是**给模型看的溯源标签**，不是过滤依据。
 *
 * @typedef {object} TranscriptEntry
 * @property {'user'|'agent'|'subagent'|'tool'|'context'} kind
 * @property {string} text
 * @property {string} [detail] 细分来源（工具名、上下文类型等）。
 */

/** 各类别的字符上限。 */
const CAPS = Object.freeze({
  user: MAX_USER_CHARS,
  agent: MAX_AGENT_CHARS,
  subagent: MAX_SUBAGENT_CHARS,
  tool: MAX_TOOL_CHARS,
  context: MAX_CONTEXT_CHARS,
})

/**
 * 把 DSH 的 `source.kind` 映射成采集类别。
 *
 * ### 为什么要这张表
 *
 * DSH 的 `MessageSourceMap` 有二十多种 kind。它们的语义差别很大：
 * `user` 是真人输入，`tool` 是命令/文件输出，`runtime-context` 是框架注入
 * 的上下文，`skill-invocation` 是技能目录……
 *
 * 把它们的**标签**保留下来，模型才能正确判断"这是用户要求的"还是"这是
 * 工具输出里碰巧出现的一句话"。丢掉标签会让抽取器把文件内容里的
 * "always use X"记成用户偏好。
 *
 * @param {string | undefined} sourceKind
 * @param {string | undefined} form
 * @returns {'user'|'agent'|'subagent'|'tool'|'context'|null} `null` = 不作为抽取输入。
 */
export function classifySource(sourceKind, form) {
  switch (sourceKind) {
    // 真人输入。`user-rpc` 是 GUI 通道，kind 同样映射成 'user'。
    case 'user':
    case 'user-rpc':
      return 'user'
    // 真人回答的补充输入：审批决定、问答回复。它们是人的表态。
    case 'user-approval':
    case 'user-question-reply':
      return 'user'
    // 本代理的发言。
    case 'model':
      return 'agent'
    // 另一个代理发给本代理的消息（子代理汇报、代理间委派）。
    case 'agent-message':
    case 'team-message':
      return form === 'relay' ? 'subagent' : 'subagent'
    case 'subagent-settled':
      return 'subagent'
    // 工具往返：命令输出、文件内容、报错。
    case 'tool':
      return 'tool'
    // 外部注入的内容：webhook 是外部系统推来的。
    case 'webhook':
      return 'context'
    // 框架注入的上下文与配置：AGENTS.md、工作目录、沙箱策略、技能目录等。
    // 这些**可能**有项目约定，所以保留为 context 让模型判断。
    case 'runtime-context':
    case 'working-directory':
    case 'system-prompt':
    case 'model-selection':
    case 'ptc-mode':
    case 'tool-registry':
    case 'skill-invocation':
    case 'plan-mode':
    case 'goal':
    case 'schedule':
    case 'session-reference':
    case 'cordis-host-runner':
      return 'context'
    // 压缩检查点是本插件 S0 的输入，不是记忆素材。
    case 'compact-checkpoint':
      return null
    default:
      // 未知来源：**收录但不猜类别**。丢掉未知来源等于因为宿主新增了一种
      // kind 就静默停止学习，那比多收一段噪声糟得多。
      return sourceKind === undefined ? null : 'context'
  }
}

/**
 * 本轮会话文本的累积器。
 *
 * 每轮开始时 `reset()`，事件进来时 `add*()`，轮结束时 `render()`。
 */
export class TurnTranscript {
  constructor() {
    /** @type {TranscriptEntry[]} */
    this.entries = []
    /** @type {Record<string, number>} 各类别已用字符数。 */
    this.used = { user: 0, agent: 0, subagent: 0, tool: 0, context: 0 }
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
    /**
     * 被剥掉的自注入快照份数（诊断用）。
     *
     * 这个数持续增长说明自反馈回路被正确拦住了。如果提取一直在跑但这里
     * 恒为 0，反而要怀疑剥离判定失效——那时记忆块会被反复喂回抽取器。
     * @type {number}
     */
    this.ownSnapshotStripped = 0
  }

  /** 清空，准备下一轮。 */
  reset() {
    this.entries = []
    this.used = { user: 0, agent: 0, subagent: 0, tool: 0, context: 0 }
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
   * @param {'user'|'agent'|'subagent'|'tool'|'context'} kind
   * @param {string} text
   * @param {string} [detail]
   * @returns {boolean} 是否被接受。
   */
  add(kind, text, detail) {
    if (typeof text !== 'string') return false
    if (!(kind in CAPS)) return false
    const trimmed = text.trim()
    if (trimmed.length === 0) return false
    if (this.used[kind] + trimmed.length > CAPS[kind]) {
      this.dropped += 1
      return false
    }
    /** @type {TranscriptEntry} */
    const entry = { kind, text: trimmed }
    if (typeof detail === 'string' && detail.length > 0) entry.detail = detail
    this.entries.push(entry)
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
    return this.add('user', text)
  }

  /**
   * 采集代理（助手）可见文本。
   * @param {string} text
   * @returns {boolean}
   */
  addAssistant(text) {
    return this.add('agent', text)
  }

  /**
   * 采集子代理回复。
   * @param {string} text
   * @param {string} [sender]
   * @returns {boolean}
   */
  addSubagent(text, sender) {
    return this.add('subagent', text, sender)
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
    return this.add('tool', body.length > 0 ? `${head}: ${body}` : head)
  }

  /**
   * 采集注入型上下文（AGENTS.md、工作目录、策略等）。
   * @param {string} text
   * @param {string} [detail]
   * @returns {boolean}
   */
  addContext(text, detail) {
    return this.add('context', text, detail)
  }

  /**
   * 渲染成给抽取器的文本。
   *
   * 每段带来源标签，让模型知道哪句是谁说的。**不编造序号或时间**——那些
   * 对抽取没有价值，且会让同一轮内容在两次渲染中不同。
   *
   * 标签刻意写得直白（`[用户]` / `[工具输出]` / `[子代理]`），因为抽取器
   * 要把它们当判断依据："文件内容里写着 always use X" 与 "用户说 always
   * use X" 是两条完全不同的记忆。
   *
   * @returns {string}
   */
  render() {
    if (this.entries.length === 0) return ''
    return this.entries.map((entry) => `${renderLabel(entry)} ${entry.text}`).join('\n\n')
  }

  /**
   * 渲染**自上次标记以来**新增的内容。
   *
   * 实时提取意味着"值得记的内容一出现就抽"，而不是等到轮末。但轮末还要
   * 再抽一次（补上工具结果里的坑）。如果两次都渲染全文，同一段内容会被抽
   * 两遍——内容寻址能去重，但**两次模型调用**的账已经花掉了。
   *
   * 游标让每段内容只被抽取一次。
   *
   * @returns {string}
   */
  renderDelta() {
    if (this.cursor >= this.entries.length) return ''
    return this.entries
      .slice(this.cursor)
      .map((entry) => `${renderLabel(entry)} ${entry.text}`)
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
    let chars = 0
    for (const value of Object.values(this.used)) chars += value
    return {
      entries: this.entries.length,
      used: { ...this.used },
      dropped: this.dropped,
      chars,
      unextracted: Math.max(0, this.entries.length - this.cursor),
      ownSnapshotStripped: this.ownSnapshotStripped,
    }
  }
}

/**
 * 给一条片段渲染标签。
 * @param {TranscriptEntry} entry
 * @returns {string}
 */
function renderLabel(entry) {
  switch (entry.kind) {
    case 'user':
      return '[user]'
    case 'agent':
      return '[agent]'
    case 'subagent':
      return entry.detail === undefined ? '[subagent]' : `[subagent ${entry.detail}]`
    case 'tool':
      return '[tool]'
    case 'context':
      return entry.detail === undefined ? '[injected-context]' : `[injected-context ${entry.detail}]`
    default:
      return '[unknown]'
  }
}

/**
 * 从 DSH 消息对象里抽取可见文本。
 *
 * 消息的 `content` 是内容块数组。只取 `text` 块——`thinking` 不是会话事实，
 * 且极易裹入噪声；`tool-call` 由工具往返路径单独处理。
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

/**
 * 一条消息是否**是我们自己注入的记忆快照**。
 *
 * 这是唯一的硬排除，而且它不是"判断内容值不值得记"——那是模型的活。
 * 这里排除的是"我们自己的输出"，喂回去就是自反馈。
 *
 * 判定要精确：只看 `runtime-context` 且 `source.sections` 里含我们的贡献名。
 * 别的插件注入的运行时上下文（工作目录、AGENTS.md、沙箱策略）**照常收录**，
 * 因为那里面可能有项目约定。
 *
 * @param {any} message
 * @param {readonly string[]} ownSectionNames 我们注册的贡献名。
 * @returns {boolean}
 */
export function isOwnMemorySnapshot(message, ownSectionNames) {
  const source = message?.source
  if (source === null || typeof source !== 'object') return false
  if (source.kind !== 'runtime-context') return false
  return findOwnSection(source.sections, ownSectionNames) !== null
}
