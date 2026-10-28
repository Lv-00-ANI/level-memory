/**
 * S1 —— 高频状态段。
 *
 * ## 这一段装什么
 *
 * 「每轮都可能变」的短期状态：当前在做什么、进行中的任务、待办、本轮的具体
 * 要求。它的生命周期是**轮**，不是会话。
 *
 * ## 为什么不用模型生成
 *
 * S0 摘要用模型（因为"概括历史"需要理解），但 S1 **每轮都要重算**。每轮
 * 一次模型调用既贵又慢，而 S1 的内容本来就是**结构化的**（任务状态记忆 +
 * 待办列表 + 当前请求），拼装即可。
 *
 * 所以 S1 是纯确定性渲染：同样的输入恒得同样的字节。
 *
 * ## 为什么整段替换而不是增量更新
 *
 * v6.0 的不变式 I6：S1 的替换点必须恒为**段起点**，内容由确定性函数给出。
 * 这样失效范围就是 `|S1| + |slot|`，可预测。
 *
 * 如果允许在段中间改（比如只改"待办"那几行），失效范围会从一个不确定的
 * 位置开始——那正是要避免的。
 *
 * ## 三个来源的优先级
 *
 *   1. **当前请求**（本轮用户说的话）——永远有，且最相关
 *   2. **进行中的任务**（`task_state` 记忆）——短期有效，正是 S1 该装的
 *   3. **待办**（宿主 todo 投影，如果有）——结构化程度最高
 *
 * 三者都可缺。全缺时渲染空串（不是空标签）——空标签会让"没有状态"与
 * "有状态但为空"产生字节差异。
 *
 * @module
 */

import { estimateTokens } from '../core/budget.js'
import { COMPACTION_PRECEDENCE_LINE } from './compaction.js'

/** 当前请求的最大字符数。太长会挤掉任务与待办。 */
export const MAX_REQUEST_CHARS = 600

/** 最多列出几条进行中的任务。 */
export const MAX_TASK_LINES = 5

/** 最多列出几条待办。 */
export const MAX_TODO_LINES = 8

/** 单条任务/待办的最大字符数。 */
export const MAX_LINE_CHARS = 200

/**
 * 一条待办。
 *
 * @typedef {object} TodoLine
 * @property {string} content
 * @property {string} status `pending` | `in_progress` | `completed`
 */

/**
 * 渲染 S1 的输入。
 *
 * @typedef {object} StateInput
 * @property {string} [currentRequest] 本轮用户请求的原文。
 * @property {readonly { body: string, addr: string }[]} [taskStates] 进行中的任务（按相关度已排序）。
 * @property {readonly TodoLine[]} [todos] 宿主 todo 投影。
 * @property {number} [maxTokens] 段预算。
 */

/**
 * 把一段文本裁到指定字符数，超长时加省略号。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clip(text, max) {
  const trimmed = typeof text === 'string' ? text.trim().replace(/\s+/gu, ' ') : ''
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 渲染 S1。
 *
 * **纯函数**：不读时钟、不读轮次、不读随机数。同一输入恒得同一字节序列。
 *
 * @param {StateInput} input
 * @returns {string} 渲染结果；无内容时为空串。
 */
export function renderState(input) {
  /** @type {string[]} */
  const sections = []

  // 会话被压缩过时，**最先**说清优先级（见 `host/compaction.js`）。
  //
  // 为什么放最前面：S1 内部的顺序就是显著度顺序，而这一行是"读后面
  // 内容时该带的眼镜"。放在末尾等于放在最不重要的位置。
  //
  // 为什么不是每轮都说：它只在**真的被压缩过**的会话里出现。
  // 无条件加一行会让每个回合都多付几个 token，而风险只在压缩之后存在。
  if (input.compacted === true) sections.push(COMPACTION_PRECEDENCE_LINE)

  const request = clip(input.currentRequest ?? '', MAX_REQUEST_CHARS)
  if (request.length > 0) {
    sections.push(`**本轮请求**：${request}`)
  }

  // 进行中的任务：来自 `task_state` 记忆。
  //
  // 不排序——调用方传进来的顺序已经是"相关度优先"。重新排序会让同一批
  // 内容在不同轮次产生不同字节（因为相关度会变），而 S1 的字节变化本身
  // 就是一次失效。让顺序只随**内容集合**变化，不随打分变化。
  const tasks = (input.taskStates ?? [])
    .map((entry) => clip(entry.body, MAX_LINE_CHARS))
    .filter((line) => line.length > 0)
    .slice(0, MAX_TASK_LINES)
  if (tasks.length > 0) {
    sections.push(['**进行中**：', ...tasks.map((line) => `- ${line}`)].join('\n'))
  }

  // 待办：来自宿主投影。按 status 分组保持稳定顺序。
  //
  // 排序键是 (status, content)：两组都确定，所以同一组待办在任何时刻渲染
  // 结果相同。**不按完成时间排序**——那会引入时间戳。
  const todos = [...(input.todos ?? [])]
    .filter((todo) => typeof todo?.content === 'string' && todo.content.trim().length > 0)
    .sort((left, right) => {
      const rank = statusRank(left.status) - statusRank(right.status)
      if (rank !== 0) return rank
      return left.content < right.content ? -1 : left.content > right.content ? 1 : 0
    })
    .slice(0, MAX_TODO_LINES)
  if (todos.length > 0) {
    sections.push(
      [
        '**待办**：',
        ...todos.map((todo) => `- [${todo.status}] ${clip(todo.content, MAX_LINE_CHARS)}`),
      ].join('\n'),
    )
  }

  if (sections.length === 0) return ''

  const rendered = sections.join('\n\n')
  const budgetTokens = typeof input.maxTokens === 'number' && input.maxTokens > 0 ? input.maxTokens : 2048
  if (estimateTokens(rendered) <= budgetTokens) return rendered

  // 超预算：从**尾部**逐段丢弃（尾部是最不重要的待办），而不是截断字节。
  // 截断字节会把最后一行砍成半句，那比整段不要更糟。
  while (sections.length > 1 && estimateTokens(sections.join('\n\n')) > budgetTokens) {
    sections.pop()
  }
  return sections.join('\n\n')
}

/**
 * 待办的排序优先级：进行中的排最前，已完成的排最后。
 * @param {string} [status]
 * @returns {number}
 */
function statusRank(status) {
  if (status === 'in_progress') return 0
  if (status === 'pending') return 1
  if (status === 'completed') return 2
  return 3
}

/**
 * S1 的运行时状态。
 *
 * 比 S1 的渲染简单得多：它只记住"上一次渲染了什么"，用于判断内容是否真的
 * 变了——没变就不必更新（避免无意义的字节变化）。
 */
export class StateHolder {
  constructor() {
    /** @type {string} 上一次渲染的结果。 */
    this.text = ''
    /** @type {number} 渲染次数（诊断用）。 */
    this.renderCount = 0
    /** @type {number} 内容实际变化的次数（诊断用）。 */
    this.changeCount = 0
    /** @type {string} 本轮请求（跨 pre-step 与 turn-stopping 保留）。 */
    this.currentRequest = ''
  }

  /**
   * 用新的渲染结果替换。
   *
   * @param {string} next
   * @returns {boolean} 内容是否真的变了。没变时不增加 `changeCount`。
   */
  replace(next) {
    this.renderCount += 1
    const normalized = typeof next === 'string' ? next : ''
    if (normalized === this.text) return false
    this.text = normalized
    this.changeCount += 1
    return true
  }

  /** 诊断信息。 */
  describe() {
    return {
      chars: this.text.length,
      renderCount: this.renderCount,
      changeCount: this.changeCount,
      hasRequest: this.currentRequest.length > 0,
    }
  }
}
