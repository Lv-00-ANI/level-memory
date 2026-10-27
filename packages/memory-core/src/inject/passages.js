/**
 * 片段级注入 —— 级联管线的第 ③ 段。
 *
 * ## 三段管线
 *
 * ```
 * 查询（+ 最近几轮上下文）
 *   │
 *   ├─① 常规检索记忆（本地、免费、毫秒级）
 *   │     ↓ 命中项带 source_anchor
 *   ├─② 映射到文档片段（去重、按锚点定位）
 *   │     ↓ 段落级
 *   └─③ LLM 看「片段 + 上下文」取舍        ← 这个模块
 * ```
 *
 * ## 为什么让模型挑，而不是直接注入
 *
 * 第 ② 段给出的是"锚点命中的片段"，它是**按记忆的相关性**排的，
 * 不是按"对当前这轮对话有没有用"。两者常常不同：
 *
 * - 一条记忆命中了，但它的片段可能只在讲背景，而当前这轮需要的是结论；
 * - 几个片段是同一件事的不同侧面，全注入是重复；
 * - 有的片段已经过时（锚点状态 `superseded`），应当换成取代后的内容。
 *
 * 模型看得到上下文，能判断这些。
 *
 * ## 为什么第 ① 段不能省
 *
 * 如果直接把整库片段喂给模型，成本与延迟都会失控，而且大部分片段与
 * 当前对话无关。第 ① 段免费筛把候选缩到十几个，模型只看这些。
 *
 * ## 失败时的行为
 *
 * 模型不可用 → **按本地排序原样注入**（不丢信息），并记降级。
 * 绝不因为模型失败就注入空内容——那会让模型以为"没有相关记忆"。
 *
 * @module inject/passages
 */

import { estimateTokens } from './compiler.js'

/** 单次注入的片段数上限（即使模型想给更多）。 */
export const MAX_PASSAGES = 8

/** 交给模型时，每个片段正文的截断长度（字符）。 */
const SNIPPET_CHARS = 400

/**
 * 把"命中的记忆"映射到"文档片段"。
 *
 * 去重：多条记忆可能指向同一个片段（同一节的相邻段落），只保留一次。
 * 排序：按"命中它的记忆的最高名次"排，越靠前越优先。
 *
 * @param {object} input
 * @param {readonly { memory_id: string, rank?: number }[]} input.hits 记忆命中项。
 * @param {(memoryId: string) => { state: string, doc_id: string, title?: string, passage?: { path: string[], text: string } } | undefined} input.resolve
 *   解析一条记忆的来源位点。
 * @returns {{ doc_id: string, title: string, path: string[], text: string, state: string, memory_ids: string[], best_rank: number }[]}
 */
export function collectPassages(input) {
  /** @type {Map<string, { doc_id: string, title: string, path: string[], text: string, state: string, memory_ids: string[], best_rank: number }>} */
  const byKey = new Map()

  for (const hit of input.hits) {
    const source = input.resolve(hit.memory_id)
    if (source === undefined) continue
    // 没有被取代内容、也没有定位到片段的来源，只能给出文档级信息——跳过：
    // 注入整份文档不是这个模块的职责。
    if (source.passage === undefined) continue

    // 去重键：文档 + 章节路径 + 正文哈希。
    // 为什么不能用"文档 + 路径"：段落化之后同一节会有多个片段。
    const key = `${source.doc_id}\u0000${source.passage.path.join('\u0000')}\u0000${source.passage.text}`
    const existing = byKey.get(key)
    const rank = hit.rank ?? Number.MAX_SAFE_INTEGER

    if (existing === undefined) {
      byKey.set(key, {
        doc_id: source.doc_id,
        title: source.title ?? '',
        path: source.passage.path,
        text: source.passage.text,
        // 状态取"最严格"的那个：任一来源说它被取代了，就按被取代处理。
        state: source.state,
        memory_ids: [hit.memory_id],
        best_rank: rank,
      })
      continue
    }
    existing.memory_ids.push(hit.memory_id)
    existing.best_rank = Math.min(existing.best_rank, rank)
    if (severity(source.state) > severity(existing.state)) existing.state = source.state
  }

  return [...byKey.values()].sort((a, b) => (a.best_rank !== b.best_rank ? a.best_rank - b.best_rank : a.doc_id < b.doc_id ? -1 : 1))
}

/**
 * 状态的严重程度（用于合并多条记忆对同一片段的判断）。
 *
 * @param {string} state
 * @returns {number}
 */
function severity(state) {
  switch (state) {
    case 'missing':
      return 3
    case 'superseded':
      return 2
    case 'drifted':
      return 1
    default:
      return 0
  }
}

/**
 * 构造片段取舍的提示词。
 *
 * @param {object} input
 * @param {string} input.query 这一轮的查询。
 * @param {readonly string[]} [input.context] 最近几轮的对话（用户发言为主）。
 * @param {readonly { doc_id: string, title: string, path: string[], text: string, state: string }[]} input.passages
 * @param {number} [input.budgetTokens]
 * @returns {string}
 */
export function buildPassagePrompt(input) {
  const context = input.context ?? []
  /** @type {string[]} */
  const lines = [
    '你在为一次对话挑选用哪些记忆片段注入到上下文里。',
    '',
    '## 当前这一轮',
    '',
    input.query,
  ]

  if (context.length > 0) {
    lines.push('', '## 之前几轮（旧→新）', '', ...context.map((entry, index) => `${index + 1}. ${entry}`))
  }

  lines.push(
    '',
    `## 候选片段（共 ${input.passages.length} 个）`,
    '',
  )

  input.passages.forEach((passage, index) => {
    const where = passage.path.length > 0 ? ` ${passage.path.join(' > ')}` : ''
    const flag = passage.state === 'exact' ? '' : `  [${passage.state}]`
    const snippet = passage.text.length > SNIPPET_CHARS
      ? `${passage.text.slice(0, SNIPPET_CHARS)}…`
      : passage.text
    lines.push(`### ${index + 1}. 《${passage.title}》${where}${flag}`, '', snippet, '')
  })

  if (input.budgetTokens !== undefined) {
    lines.push(`## 预算`, '', `这些片段合计不应超过约 ${input.budgetTokens} token。`, '')
  }

  lines.push(
    '## 你要做的事',
    '',
    '选出**对当前这一轮真正有用**的片段，按有用程度排序。',
    '',
    '规则：',
    '1. 只选确实相关的。宁可少选，不要凑数——注入无关内容会干扰判断。',
    '2. 标了 `[superseded]` 的片段内容已经过时，**只有在它的取代内容也一并给出时**才选。',
    '3. 标了 `[drifted]` 的片段可能部分过时，选了要谨慎。',
    '4. 同一件事的多个侧面只选最完整的一个。',
    '5. 一个都不需要时返回空数组。',
    '',
    '## 输出格式',
    '',
    '只输出**一行 JSON 数组**，元素是片段序号（从 1 开始），不要解释：',
    '`[3, 1, 7]`',
  )

  return lines.join('\n')
}

/**
 * 解析模型给出的片段选择。
 *
 * 严格校验：序号必须是有效下标、去重、保持模型给的顺序。
 *
 * @param {string} text 模型输出。
 * @param {number} count 候选片段数量。
 * @returns {number[]} 0 基下标，按模型给的顺序。
 */
export function parsePassageSelection(text, count) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return []

  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)
  const candidate = fenced !== null ? fenced[1].trim() : raw

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('[')
    const end = candidate.lastIndexOf(']')
    if (start < 0 || end <= start) return []
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1))
    } catch {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []

  /** @type {number[]} */
  const out = []
  /** @type {Set<number>} */
  const seen = new Set()
  for (const entry of parsed) {
    const value = typeof entry === 'number' ? entry : Number(entry)
    if (!Number.isInteger(value) || value < 1 || value > count) continue
    const index = value - 1
    if (seen.has(index)) continue
    seen.add(index)
    out.push(index)
  }
  return out
}

/**
 * 执行第 ③ 段：挑选片段。
 *
 * @param {object} input
 * @param {string} input.query
 * @param {readonly string[]} [input.context]
 * @param {readonly ReturnType<typeof collectPassages> extends (infer T)[] ? never : any[]} input.passages
 * @param {number} [input.budgetTokens]
 * @param {number} [input.maxPassages]
 * @param {(prompt: string, options: { timeoutMs: number }) => Promise<string>} [input.complete]
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{
 *   passages: any[],
 *   selected: boolean,
 *   tokens: number,
 *   degraded?: string,
 * }>}
 */
export async function selectPassages(input) {
  const budget = input.budgetTokens ?? Number.POSITIVE_INFINITY
  const maxPassages = input.maxPassages ?? MAX_PASSAGES
  const all = [...input.passages]

  /** 按本地顺序装入预算内（这是"模型不可用"时的兜底，也是初筛）。 */
  const takeByBudget = (candidates) => {
    /** @type {any[]} */
    const chosen = []
    let tokens = 0
    for (const passage of candidates) {
      if (chosen.length >= maxPassages) break
      const cost = estimateTokens(passage.text)
      if (tokens + cost > budget) continue
      chosen.push(passage)
      tokens += cost
    }
    return { chosen, tokens }
  }

  // 没有候选：直接返回空，不花一次模型调用。
  if (all.length === 0) return { passages: [], selected: false, tokens: 0 }

  // 没有模型：按本地排序原样注入。**不丢信息**，只是没有模型判断。
  if (typeof input.complete !== 'function') {
    const fallback = takeByBudget(all)
    return { passages: fallback.chosen, selected: false, tokens: fallback.tokens }
  }

  // 只有一个候选：不值得一次模型调用，直接用。
  if (all.length === 1) {
    const only = takeByBudget(all)
    return { passages: only.chosen, selected: false, tokens: only.tokens }
  }

  const prompt = buildPassagePrompt({
    query: input.query,
    ...(input.context === undefined ? {} : { context: input.context }),
    passages: all,
    ...(input.budgetTokens === undefined ? {} : { budgetTokens: input.budgetTokens }),
  })

  let text
  try {
    text = await input.complete(prompt, { timeoutMs: input.timeoutMs ?? 12_000 })
  } catch (error) {
    const fallback = takeByBudget(all)
    return {
      passages: fallback.chosen,
      selected: false,
      tokens: fallback.tokens,
      degraded: `passage-select-failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const indices = parsePassageSelection(text, all.length)

  // 模型返回空：**尊重它**（"一个都不需要"是合法判断），
  // 但要把它和"解析失败"区分开。
  if (indices.length === 0) {
    // 判断是"模型说空"还是"输出不可解析"：可解析的空数组算前者。
    const parsedEmpty = /\[\s*\]/.test(text)
    if (parsedEmpty) return { passages: [], selected: true, tokens: 0 }
    const fallback = takeByBudget(all)
    return {
      passages: fallback.chosen,
      selected: false,
      tokens: fallback.tokens,
      degraded: 'passage-select-invalid: kept the local order',
    }
  }

  const picked = indices.map((index) => all[index])
  const fitted = takeByBudget(picked)
  return { passages: fitted.chosen, selected: true, tokens: fitted.tokens }
}
