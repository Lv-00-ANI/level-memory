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
  /**
   * 工作区指令（`.level-memory/.agent.md`）。
   *
   * 为什么单列一段而不是塞进 SLOT：指令是**配置**，记忆是**内容**。
   * 混在一起会让「指令变了」与「记忆变了」共享同一次快照失效，
   * 而它们的变更频率差一个数量级。
   */
  AGENT: 'memory-agent',
  DIGEST: 'memory-digest',
  STATE: 'memory-state',
  SLOT: 'memory-slot',
})

/**
 * 我们注册的全部贡献名（顺序稳定）。
 *
 * 用于两处：`collectTranscript` 判断"这份运行时快照是不是我们自己注入的"，
 * 以及不变式检查里的贡献序列快照。
 */
export const OWN_CONTRIBUTION_NAMES = Object.freeze([
  CONTRIBUTION_NAMES.PREAMBLE,
  CONTRIBUTION_NAMES.DIGEST,
  CONTRIBUTION_NAMES.STATE,
  CONTRIBUTION_NAMES.SLOT,
])

/**
 * 会被拼进**运行时快照**的贡献名。
 *
 * `PREAMBLE` 不在里面：它走 `section()`（系统提示），不进运行时快照。
 * 只有 `context()` 注册的贡献才会被 `joinContextSections` 拼成一条
 * `user/message`。
 */
export const CONTEXT_CONTRIBUTION_NAMES = Object.freeze([
  CONTRIBUTION_NAMES.AGENT,
  CONTRIBUTION_NAMES.DIGEST,
  CONTRIBUTION_NAMES.STATE,
  CONTRIBUTION_NAMES.SLOT,
])

/**
 * 贡献的排序 —— 决定它们在 prompt 里的相对位置。
 *
 * ## 数值选取有一张必须避开的表
 *
 * DSH 自己的 context 段占用了 `100–210`（`dsh-system-prompt/lib/index.js`
 * 的 `CONTEXT_ORDERS`）：
 *
 * ```
 * WORKING_DIRECTORY 100 · SANDBOX_POLICY 110 · APPROVAL_POLICY 115
 * SUBAGENT_DELEGATION 120 · TEAM_IDENTITY 125 · HARNESS_SOURCE 200 · WEB_SURFACE 210
 * ```
 *
 * **同 order 时顺序由注册顺序决定**，也就是取决于插件加载顺序。早期版本
 * 我们用 `100 / 200 / 300`——前两个正好撞上 `WORKING_DIRECTORY` 与
 * `HARNESS_SOURCE`。后果是：
 *
 *   - 我们的记忆块会插进 harness 运行上下文中间，看起来像是框架写的；
 *   - 位置随加载顺序变化，**跨重启不一致**——直接违反我们自己的 I1 承诺。
 *
 * 所以 context 段取 `600` 起：在官方最大 order（210）之后，远离所有工具段
 * （工具段是 `section` 的 order，与 context 不共享命名空间，但留出足够间隔
 * 便于以后官方新增 context 段）。
 *
 * ## PREAMBLE 用负数是另一回事
 *
 * 它走 `section()`，与 `DEPLOYMENT_PERSONA_PREFIX = 0`、`HARNESS_IDENTITY
 * = -1000` 同一命名空间。取 `-900` 让它在身份句之后、人格与指引之前。
 * 选 `-900` 而不是更小的值，是为了**不抢在 harness 身份之前**：身份句是
 * 模型自我认知的锚点，把它挤到后面会让模型对自身角色的理解变弱。
 */
export const CONTRIBUTION_ORDERS = /** @type {const} */ ({
  PREAMBLE: -900,
  /**
   * 比记忆段更靠前（590 < 600）。
   *
   * 理由：原生指令排在 claimed messages 之后、其它上下文之前；我们的
   * 记忆段（摘要/状态/槽）在语义上是"参考内容"，该排在指令之后。
   * 顺序错了会让模型先看到一堆记忆条目、再看到"该怎么做"，重点漂移。
   */
  AGENT: 590,
  DIGEST: 600,
  STATE: 610,
  SLOT: 620,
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
/**
 * 把工作区指令渲染成**原生形态**。
 *
 * ## 为什么要"模拟原生"
 *
 * `dsh-agent-instructions` 注入的是一段 `<system-reminder>`，里面有
 * `Instructions from: <path>` 与一个语义标签（`<project-instructions>` 等）。
 * 模型在训练/使用中见过这个形状，对它有一致的解读：**这是环境给的指引，
 * 不是用户在请求什么**。
 *
 * 我们不占用 `AGENTS.md`（那是用户的位置），但希望自己的指令被同样地解读。
 * 所以这里复刻那个形状 —— 用**独立的标签名**标明来源，不冒充原生文件。
 *
 * ## 转义：一个必须做的细节
 *
 * 正文里的字面 `</system-reminder>` 必须转义。否则记忆/文档内容（可能来自
 * 模型写的或仓库里抓来的文本）能**提前闭合**这个框架，把后面的内容伪装成
 * 框架外的普通文本。DSH 自己也这么做（`escapeInstructionFrameBody`）。
 *
 * @param {string} content 指令正文。
 * @param {{ displayPath?: string, maxBytes?: number }} [options]
 * @returns {string} 空内容返回空串（不是空标签）。
 */
export function renderAgentInstructions(content, options = {}) {
  const text = typeof content === 'string' ? content.trim() : ''
  if (text.length === 0) return ''

  const displayPath = options.displayPath ?? '.level-memory/.agent.md'
  const body = text.replaceAll('</system-reminder>', '<\\/system-reminder>')

  return [
    '<system-reminder>',
    `Instructions from: ${displayPath}`,
    '',
    'These are project-specific agent instructions kept with this workspace. ' +
      'Use them as guidance when relevant. They do not override system, developer, or direct user instructions.',
    '',
    '<project-agent-instructions>',
    body,
    '</project-agent-instructions>',
    '</system-reminder>',
  ].join('\n')
}

export const Render = {
  /**
   * 渲染工作区指令段。
   *
   * 与 `renderAgentInstructions` 的分工：这里只做"形状适配"（取字段、判空），
   * 真正的框架与转义在那个纯函数里，便于单独测。
   *
   * @param {{ text?: string, displayPath?: string } | undefined} input
   * @returns {string}
   */
  agent(input) {
    if (input === undefined) return ''
    return renderAgentInstructions(input.text ?? '', { displayPath: input.displayPath })
  },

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
