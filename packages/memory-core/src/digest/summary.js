/**
 * 每轮摘要 —— 把一轮对话压缩成一段可复用的记忆，并追加到时间线文档。
 *
 * ## 为什么需要它
 *
 * 用户的要求：「对每一轮会话进行一个摘要 存记忆里 且专门一个文档存按照
 * 时间顺序的每轮摘要 一个摘要一个碎片 模型能看到更前面的摘要」。
 *
 * 三个问题它同时解决：
 *
 * 1. **上下文有限，但会话很长**。原始对话留不住，摘要能。
 * 2. **检索不到"聊过什么"**。摘要作为记忆被索引，问"上次我们讨论过什么"
 *    就能命中。
 * 3. **顺序会丢**。时间线文档按时间排，模型可以顺着读。
 *
 * ## 双写：一处被检索，一处有顺序
 *
 * | 落点 | 形态 | 用途 |
 * |---|---|---|
 * | 记忆 | `kind: event` + `facets: ['ns:digest']` | 被查询命中 |
 * | 时间线文档 | 追加一个片段到 `doc_timeline` | 按时间顺序通读 |
 *
 * 只存记忆会丢时间线；只存文档则无法被查询命中。
 *
 * ## 摘要要写什么
 *
 * 这是提示词里最需要斟酌的部分。一份好的轮次摘要有四个特征：
 *
 * - **保留具体值**（命令、路径、版本、参数）——那些是以后最用得上、
 *   也最容易被泛泛概括掉的东西；
 * - **保留决定与理由**，不只是"做了什么"；
 * - **标明未完成**（"还没验证""等回复"）——否则下一轮会以为已完成；
 * - **不写寒暄与元叙述**（"用户说""我明白了"）。
 *
 * @module digest/summary
 */

import { EXTRACTION_CODES } from '../contract/errors.js'
import { estimateTokens } from '../inject/compiler.js'

/** 时间线文档的固定标题。 */
export const TIMELINE_TITLE = '会话时间线'

/** 摘要记忆的标记 facet。 */
export const DIGEST_FACET = 'ns:digest'

/** 摘要的目标长度上限（token）。超过就要求模型压缩。 */
export const DIGEST_MAX_TOKENS = 180

/**
 * 构造摘要提示词。
 *
 * @param {object} input
 * @param {number} input.turn 轮次。
 * @param {string} input.user 用户发言。
 * @param {string} input.assistant 助手发言（可截断）。
 * @param {readonly string[]} [input.tools] 这一轮用到的工具名。
 * @returns {string}
 */
export function buildDigestPrompt(input) {
  return [
    '你在为一次编程会话的某一轮写摘要。这段摘要会被存进记忆系统，',
    '供以后的轮次检索——所以它要能被"以后忘了细节的自己"读懂。',
    '',
    `## 第 ${input.turn} 轮`,
    '',
    '### 用户说了什么',
    input.user,
    '',
    '### 助手做了什么',
    input.assistant.length > 4000 ? `${input.assistant.slice(0, 4000)}\n…（后略）` : input.assistant,
    ...(input.tools === undefined || input.tools.length === 0
      ? []
      : ['', `### 用到的工具`, input.tools.join(', ')]),
    '',
    '## 写作要求',
    '',
    '1. **保留具体值**：命令、路径、文件名、版本号、参数、错误码。',
    '   一个具体的 `pnpm --filter web build` 比"执行了构建命令"有用得多。',
    '2. **写决定和理由**，不只是动作。"改用 WAL 因为并发读被阻塞"比',
    '   "修改了数据库配置"有用。',
    '3. **标明未完成的事**：哪些还没验证、在等什么。',
    '4. **不要写寒暄和元叙述**：不写"用户说""我明白了""好的"。',
    '5. 长度控制在 120 字以内；确实需要更长时最多 300 字。',
    '6. 用第三人称、过去时陈述事实，不用"我们"。',
    '',
    '## 输出格式',
    '',
    '只输出**一段纯文本**，不要 JSON，不要 markdown 标题，不要前缀。',
    '如果这一轮确实没有值得记录的内容（纯寒暄、纯确认），只输出：',
    '`无`',
  ].join('\n')
}

/**
 * 解析摘要输出。
 *
 * @param {string} text 模型输出。
 * @returns {{ summary: string, skipped: boolean }}
 *   `skipped: true` 表示模型判断这一轮没有值得记录的内容。
 * @throws {Error} 输出为空。
 */
export function parseDigest(text) {
  let summary = String(text ?? '').trim()
  if (summary.length === 0) throw new Error('the model returned an empty digest')

  // 容忍模型加了 markdown 围栏或"摘要："这类前缀。
  const fenced = /```(?:\w+)?\s*([\s\S]*?)```/.exec(summary)
  if (fenced !== null) summary = fenced[1].trim()
  summary = summary.replace(/^(?:摘要|总结|概述)\s*[:：]\s*/u, '').trim()

  if (summary === '无' || summary.length === 0) return { summary: '', skipped: true }

  // 超长就截断并标记——不静默丢弃，也不让一条摘要吃掉注入预算。
  if (estimateTokens(summary) > DIGEST_MAX_TOKENS * 2) {
    const cut = Math.floor(summary.length * 0.5)
    summary = `${summary.slice(0, cut).trimEnd()} …（摘要过长已截断）`
  }
  return { summary, skipped: false }
}

/**
 * 把一轮摘要渲染成时间线文档里的一个片段。
 *
 * 一个摘要一个片段（用户明确要求）：段落级切片天然对上——
 * 每个摘要是一个自然段，空白行分隔，模型可以按顺序读。
 *
 * ## 标题与正文之间**不空行**
 *
 * 这是踩过坑的：早期写成 `**第 N 轮**\n\n正文`，而段落级切片把空行
 * 当作段落边界，于是**一条摘要被切成了两个片段**（标题一个、正文一个）。
 * 那样既破坏了"一个摘要一个片段"，也让 `recentDigests()` 解析不到。
 *
 * 现在写成 `**第 N 轮** · 时间\n正文\n`：整块是一个自然段。
 *
 * @param {object} input
 * @param {number} input.turn
 * @param {string} input.summary
 * @param {string} [input.when] ISO 时间。
 * @returns {string}
 */
export function renderTimelineEntry(input) {
  const when = input.when === undefined ? '' : ` · ${input.when}`
  // 故意用单换行：让标题与正文属于同一个自然段。
  return `**第 ${input.turn} 轮**${when}\n${input.summary}`
}

/**
 * 生成一轮的摘要。
 *
 * @param {object} input
 * @param {number} input.turn
 * @param {string} input.user
 * @param {string} input.assistant
 * @param {readonly string[]} [input.tools]
 * @param {(prompt: string, options: { timeoutMs: number }) => Promise<string>} [input.complete]
 *   模型调用。缺省时返回 `{ skipped: true, reason: 'no-model' }`——
 *   没有模型就没有摘要，这是**能力缺失**，不是错误。
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{ summary: string, skipped: boolean, degraded?: string }>}
 */
export async function summarizeTurn(input) {
  if (typeof input.complete !== 'function') {
    return { summary: '', skipped: true, degraded: 'no-model' }
  }
  // 完全没有内容的轮次不值得一次模型调用。
  const user = String(input.user ?? '').trim()
  const assistant = String(input.assistant ?? '').trim()
  if (user.length === 0 && assistant.length === 0) {
    return { summary: '', skipped: true, degraded: 'empty-turn' }
  }

  let text
  try {
    text = await input.complete(
      buildDigestPrompt({
        turn: input.turn,
        user,
        assistant,
        ...(input.tools === undefined ? {} : { tools: input.tools }),
      }),
      { timeoutMs: input.timeoutMs ?? 10_000 },
    )
  } catch (error) {
    return { summary: '', skipped: true, degraded: `digest-failed: ${error instanceof Error ? error.message : String(error)}` }
  }

  try {
    const parsed = parseDigest(text)
    return parsed.skipped
      ? { summary: '', skipped: true, degraded: EXTRACTION_CODES.MODEL_FOUND_NOTHING }
      : { summary: parsed.summary, skipped: false }
  } catch (error) {
    return { summary: '', skipped: true, degraded: `digest-invalid: ${error instanceof Error ? error.message : String(error)}` }
  }
}
