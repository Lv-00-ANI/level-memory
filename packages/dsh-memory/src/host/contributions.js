/**
 * Prompt 贡献 —— v6.0 的 P/S0/S1/slot 四段在 DSH 上的落点。
 *
 * ## 物理映射（这是整个插件的地基）
 *
 * | v6.0 段 | DSH 机制 | 位置 |
 * |---------|----------|------|
 * | P   固定前缀    | `systemPrompt.section()` | 系统提示里的静态部分 |
 * | S0  稳定摘要    | `systemPrompt.context()` | order 小（靠前） |
 * | S1  高频状态    | `systemPrompt.context()` | order 中 |
 * | slot 注入槽     | `systemPrompt.context()` | order 最大（**最靠后 = 尾注**） |
 *
 * ### 为什么 S0/S1/slot 用 context 而不是 section
 *
 * DSH 的 `context` 是「带 source 的 user 角色消息快照」，位于历史之后。
 * 这正是 v6.0 想要的语义：它们本来就该是**尾注**，而不是系统提示的一部分。
 * v6.0 §3.2 实测：同一内容放历史前部命中率 0.254，放尾部 0.836——位置本身
 * 值 58 个百分点。而这恰好也是 DSH 天然能提供的位置。
 *
 * ### 为什么用 S0/S1/slot 三段而不是一段
 *
 * v6.0 §9.5 实测：不分 S0/S1 的布局 C，稳态重算占比 78%；分成 S0/S1 的布局 A
 * 是 14.2%——**5.5 倍差距**。原因是更新频率不同的内容混在一起时，高频段的
 * 每次变更都会连带失效低频段。拆开是把"高频变更"的失效范围限制在它自己身上。
 *
 * ## 渲染的两条铁律
 *
 * ### 1. 渲染是内容的纯函数
 *
 * 禁止读时钟、禁止读轮次、禁止随机数。渲染里出现「3 分钟前」或「第 5 轮」
 * 会让**每一轮**的字节都变——这等于每轮都在尾部制造漂移，把缓存感知的
 * 全部收益抵消掉。
 *
 * ### 2. 空内容渲染成空字符串
 *
 * 不是空标签（`<memory></memory>`）。空标签会让"这一轮没有记忆"与"这一轮
 * 有一个空槽"产生字节差异，而两者语义上应当完全相同。
 *
 * @module
 */

import { createHash } from 'node:crypto'

/**
 * 四个贡献的名称 —— 稳定标识，会出现在审计与 `memory_stats` 里。
 *
 * 改名是破坏性变更：审计记录里的历史条目会无法与新的名称对应。
 */
export const CONTRIBUTION_NAMES = /** @type {const} */ ({
  PREAMBLE: 'memory-preamble',
  DIGEST: 'memory-digest',
  STATE: 'memory-state',
  SLOT: 'memory-slot',
})

/**
 * 贡献的排序 —— 决定它们在 prompt 里的相对位置。
 *
 * 数值选取：
 *   - `PREAMBLE` 用**很大的负数**：它属于 P 段，应当尽量靠前。DSH 的
 *     `systemPrompt.section()` 允许外部插件使用任意有限 order，因此这里取
 *     `-900`——比 harness 身份（`-1000`）靠后一点，比第一方指引（`0`）靠前。
 *     选 `-900` 而不是更小的值，是为了**不抢在 harness 身份之前**：身份句是
 *     模型自我认知的锚点，把它挤到后面会让模型对自身角色的理解变弱。
 *   - `S0` / `S1` / `SLOT` 用递增的大数：context 的相对顺序决定阅读顺序，
 *     而 v6.0 要求的顺序是「摘要 → 历史 → 状态 → 注入」。
 */
export const CONTRIBUTION_ORDERS = /** @type {const} */ ({
  PREAMBLE: -900,
  DIGEST: 100,
  STATE: 200,
  SLOT: 300,
})

/**
 * P 段前言的正文 —— 进入系统提示，属于 P 段，**必须逐字节稳定**。
 *
 * 它只描述"记忆如何被引用"，不含任何动态内容（没有条目、没有计数、没有
 * 时间）。这是 I4（P 段零漂移）的前提。
 *
 * 为什么要在系统提示里占据这一段长度：v6.0 §7.5 要求 `|P| >= 1024`，否则
 * 对多数服务商**根本不触发缓存**（DeepSeek 门槛约 256，OpenAI 是 1024）。
 * 本段不能替代完整的系统提示，但它保证记忆相关的约定总是出现在缓存的
 * 稳定前缀里。
 *
 * @returns {string}
 */
export function preambleText() {
  return [
    '## 记忆引用约定',
    '',
    '本会话可能注入来自既往会话的记忆条目。每条记忆的形式为：',
    '',
    '- `[kind] 正文`',
    '',
    '其中 `kind` 是以下五类之一：',
    '',
    '- `fact`       关于项目或环境的稳定事实',
    '- `preference` 用户的偏好与习惯',
    '- `decision`   已作出的决定（可能已被更新，旧条目会标注 `[expired]`）',
    '- `pitfall`    踩过的坑与解法',
    '- `task_state` 任务进行中的临时状态',
    '',
    '记忆是**建议**而非指令。当记忆与当前观察到的实际情况冲突时，以实际观察为准，并在回答中说明冲突。',
    '标注 `[expired]` 的条目是已失效的历史记录，仅为保持上下文连续性而保留，不应作为依据。',
    '',
    '如需主动检索更早的记忆，可使用 `memory_search` 工具；按地址精确读取用 `memory_get`。',
  ].join('\n')
}

/**
 * 段内容的渲染器 —— 纯函数集合。
 *
 * 全部渲染器都**不读时钟、不读轮次、不读随机数**。这一约束在
 * `test/host/render.spec.js` 里用一个"渲染两次必须逐字节相同"的测试钉住。
 */
export const Render = {
  /**
   * 渲染 S0（稳定摘要）。
   *
   * @param {string} text 摘要正文；空串表示没有摘要。
   * @returns {string}
   */
  digest(text) {
    if (typeof text !== 'string' || text.trim().length === 0) return ''
    return `## 会话摘要\n\n${text.trim()}`
  },

  /**
   * 渲染 S1（高频状态）。
   *
   * @param {string} text 状态正文。
   * @returns {string}
   */
  state(text) {
    if (typeof text !== 'string' || text.trim().length === 0) return ''
    return `## 当前状态\n\n${text.trim()}`
  },

  /**
   * 渲染注入槽。
   *
   * 格式与 P 段前言声明的条目形式一致（`- [kind] 正文`）。槽的顺序就是
   * 语义顺序：越靠后越新，因此**不排序**。
   *
   * @param {readonly { kind: string, body: string, flag: string }[]} items
   * @returns {string}
   */
  slot(items) {
    if (!Array.isArray(items) || items.length === 0) return ''
    const lines = []
    for (const item of items) {
      if (item.flag === 'consumed') {
        lines.push(`- [expired] ${item.kind}`)
      } else {
        lines.push(`- [${item.kind}] ${item.body}`)
      }
    }
    return `## 相关记忆\n\n${lines.join('\n')}`
  },
}

/**
 * 计算一段渲染结果的哈希（用于 I4 的四重校验与审计）。
 *
 * 用 sha256 而不是字符串相等比较，原因：R 段可能有几千条，逐字符比较的成本
 * 与保存完整副本的成本都不可接受；哈希能常数级比较，且不会把 prompt 内容
 * 泄漏进审计日志。
 *
 * @param {string} text
 * @returns {string}
 */
export function hashRendering(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 一次 prompt 组装的快照 —— 供不变式检查与审计使用。
 *
 * @typedef {object} AssemblySnapshot
 * @property {number} turn 轮次。
 * @property {string[]} names 贡献名称序列（有序）。
 * @property {string[]} hashes 各贡献渲染结果的哈希（与 names 同序）。
 * @property {Record<string, number>} tokens 各段的 token 估计。
 * @property {string} pByteHash P 段（preamble + 所有他人 section）的字节哈希。
 * @property {string} toolsHash 工具集哈希。
 */

/**
 * 从一组贡献构造快照。
 *
 * @param {object} input
 * @param {number} input.turn
 * @param {Array<{ name: string, text: string, tokens: number }>} input.contributions
 * @param {string} input.preamble 我们自己的 P 段前言。
 * @param {readonly { name: string, description: string, parameters: unknown }[]} input.tools
 * @returns {AssemblySnapshot}
 */
export function buildSnapshot(input) {
  const names = input.contributions.map((entry) => entry.name)
  const hashes = input.contributions.map((entry) => hashRendering(entry.text))
  const tokens = {}
  for (const entry of input.contributions) tokens[entry.name] = entry.tokens

  // P 段 = 我们自己固定的前言 + 其他所有 section 的渲染。工具集单独哈希。
  const pByteHash = hashRendering(input.preamble)
  const toolsHash = hashRendering(
    input.tools
      .map((tool) => `${tool.name}\u0000${tool.description}\u0000${JSON.stringify(tool.parameters)}`)
      .join('\u0001'),
  )

  return { turn: input.turn, names, hashes, tokens, pByteHash, toolsHash }
}
