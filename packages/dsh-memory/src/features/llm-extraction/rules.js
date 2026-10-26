/**
 * 抽取闸门与规则兜底。
 *
 * ## 为什么需要闸门
 *
 * 「每轮自动抽取」如果每轮都调一次模型，成本会失控：一轮对话可能是几十轮，
 * 每轮一次抽取调用就是几十次额外请求——其中绝大多数轮次没有值得记的内容。
 *
 * 所以分两层：
 *
 *   1. **闸门（免费）**：用词形规则判断"这一轮有没有可抽取的信号"。
 *      没有就跳过，不花任何 token。
 *   2. **抽取（花钱）**：闸门通过时才调模型。
 *
 * 这个分层的价值：**闸门把成本与现实解耦**。用户开着一个 200 轮的长会话，
 * 但只有其中十几轮真的说了值得记的东西——成本按"有信号的轮次"计，不按
 * "会话长度"计。
 *
 * ## 规则兜底为什么也要有
 *
 * 模型不可用时（没有 `ctx.llm`、路由不可用、调用失败），记忆不该完全停摆。
 * 规则抽取是**粗的**——它只按句式切，不理解语义——但它是免费的、离线的、
 * 确定性的。
 *
 * 三态纪律要求：此时状态是 `degraded`（能用但质量降级），不是 `ok`。
 *
 * ## 规则的语言覆盖
 *
 * 中英双语都覆盖。这不是"国际化"考虑，而是这个插件的实际用法：用户可能
 * 用中文说话、读英文文档、跑英文命令。**只覆盖英文的规则会在中文会话里
 * 完全失效，而且不报错。**
 *
 * @module
 */

import { MEMORY_KINDS } from '../../contracts/index.js'

/**
 * 判定"这句话可能在陈述一条值得记的内容"的模式表。
 *
 * 每条模式带一个**默认类型**。类型不是精确判断——精确判断是模型的活。
 * 规则只需要给出一个合理的初始分类，让记忆至少落进正确的生命周期。
 *
 * ## 组织原则
 *
 * 按"用户会怎么表达"分组，而不是按语法分组。
 *
 * ## 模式必须容忍插入词
 *
 * 第一版把偏好模式写成 `以后\s*(?:用|要|别)`，结果 **"以后都用 pnpm"**
 * 不能命中——中间多了一个"都"。这是个真实的失效：最自然的中文说法恰好
 * 不在模式里，而且**不报错**，只是静默不抽取。
 *
 * 现在的做法：把"以后 / 今后 / 从现在起 / 一律 / 总是 / 每次"这类
 * **前瞻性指令词**当成独立强信号（不管后面跟什么动词），因为这类词本身
 * 就表达了"长期有效"，不需要再验证动词。
 *
 * 同理，"不要 / 别 / 禁止"这类否定祈使也是独立强信号。
 */
export const SIGNAL_PATTERNS = Object.freeze([
  // ── 偏好与习惯（强信号：前瞻性指令词）──────────────────────
  { re: /(?:以后|今后|之后|从今往后|从现在(?:起|开始)|往后)/u, kind: 'preference' },
  { re: /(?:一律|总是|始终|每次(?:都)?)/u, kind: 'preference' },
  { re: /(?:不要|别|禁止|切勿|避免)(?:再)?(?:用|使用|写|加|改|动)/u, kind: 'preference' },
  { re: /(?:我(?:更)?(?:喜欢|偏好|习惯)|我(?:想|要)你)/u, kind: 'preference' },
  { re: /\b(?:always|never|prefer|from now on|by default|don'?t ever)\b/iu, kind: 'preference' },
  { re: /\b(?:i (?:like|prefer|want) (?:you )?to)\b/iu, kind: 'preference' },

  // ── 决定 ────────────────────────────────────────────────────
  { re: /(?:决定|改为|改用|换成|采用|选(?:用|了)|放弃|不再用)/u, kind: 'decision' },
  { re: /\b(?:decided|switched to|moved to|chose|going with|instead of)\b/iu, kind: 'decision' },

  // ── 坑与解法 ────────────────────────────────────────────────
  { re: /(?:踩坑|坑点|报错|出错|失败|不工作|挂了|崩溃)/u, kind: 'pitfall' },
  { re: /(?:解决(?:办法|方式)|修复(?:方式|办法)?|绕(?:过|开)|workaround)/u, kind: 'pitfall' },
  { re: /\b(?:error|failed|breaks|crash|doesn'?t work|workaround|fix(?:ed)? by)\b/iu, kind: 'pitfall' },

  // ── 事实 ────────────────────────────────────────────────────
  { re: /(?:用的是|命令是|路径是|版本是|端口是|基于|依赖|构建(?:命令)?是)/u, kind: 'fact' },
  { re: /\b(?:uses|runs on|is located|the command is|version is|depends on|built with)\b/iu, kind: 'fact' },

  // ── 任务状态 ────────────────────────────────────────────────
  { re: /(?:正在|目前(?:在)?|接下来(?:要)?|下一步|待办|还没|TODO)/u, kind: 'task_state' },
  { re: /\b(?:currently|in progress|next step|todo|still need to|working on)\b/iu, kind: 'task_state' },

  // ── 显式记忆指令（最强信号，独立判断）──────────────────────
  { re: /^(?:请)?(?:记住|记一下|帮我记|别忘了)/u, kind: 'fact', explicit: true },
  { re: /\b(?:remember that|keep in mind|note that|don'?t forget)\b/iu, kind: 'fact', explicit: true },
])

/** 显式记忆指令的标记（用于提高置信度）。 */
export const EXPLICIT_MARKERS = Object.freeze([
  /(?:请)?(?:记住|记一下|帮我记)/u,
  /\b(?:remember that|keep in mind)\b/iu,
])

/**
 * 判断一段文本是否含有可抽取的信号。
 *
 * @param {string} text 本轮累积的会话文本。
 * @returns {{ extract: boolean, reason: string, kinds: string[] }}
 */
export function gate(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { extract: false, reason: 'empty transcript', kinds: [] }
  }

  // **不设长度门槛。**
  //
  // 第一版有一个 `text.length < 12` 的过滤，理由是"太短不可能有值得记的
  // 内容"。这个假设是**英文式的**：中文 8 个字就能是一句完整的偏好
  // （"以后都用中文回答"），10 个字就是一条任务状态（"接下来实现注入管线"）。
  //
  // 后果不只是漏抽——它让闸门与 `ruleExtract()` 的结论**不一致**：闸门
  // 说"跳过"，规则抽取却能从中抽出条目。两个函数对同一输入给出相反判断，
  // 是比漏抽更严重的一致性问题。
  //
  // 现在闸门只做一件事：模式匹配。模式本身足够精确（"别"单独出现不匹配
  // 任何模式），不需要长度来兜底。

  /** @type {string[]} */
  const kinds = []
  for (const pattern of SIGNAL_PATTERNS) {
    if (!pattern.re.test(text)) continue
    if (!kinds.includes(pattern.kind)) kinds.push(pattern.kind)
  }
  // 工具错误本身就是坑的信号，即使措辞没命中词表。
  if (/\[error\]/u.test(text) && !kinds.includes('pitfall')) kinds.push('pitfall')

  if (kinds.length === 0) {
    return { extract: false, reason: 'no instruction, decision, pitfall, fact or task-state signal found', kinds: [] }
  }
  return { extract: true, reason: 'signal detected', kinds }
}

/**
 * 按句式把文本切成候选句。
 *
 * 中英文的句末标点都算边界，但**规则不同**：
 *
 *   - 中文句号/问号/叹号后面通常**没有空格**（"第一句。第二句。"），
 *     所以直接在标点后切。
 *   - 英文句号后面必须有空白才算边界，否则 `1.5` 会被切成两句。
 *
 * **不切分号**：分号常常连接一个完整的陈述（"用 pnpm；不要用 npm"），
 * 切开会让两半都失去主语。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function sentences(text) {
  if (typeof text !== 'string') return []
  return text
    .split(/(?<=[。！？])|(?<=[!?])\s+|(?<=\.)\s+|\n{2,}/u)
    .map((part) => part.trim())
    // 长度门槛只用来丢掉纯标点碎片（2 个字符以下）。
    //
    // **不能用更大的门槛**：中文 6 个字就是一句完整陈述（"踩坑：报错了"、
    // "接下来要重构"）。8 字符门槛会让这类句子在切句阶段就被丢掉，
    // 而在闸门阶段它们明明命中模式——又是一次"两个函数判断不一致"。
    .filter((part) => part.length >= 2)
}

/**
 * 规则化抽取 —— 模型不可用时的兜底。
 *
 * ## 它做得对的事
 *
 * - 只保留**命中信号模式**的句子（不是整段照抄）
 * - 按模式给出类型
 * - 去掉角色标签（`[user]` / `[tool]`），因为那是渲染器的产物，不是内容
 * - 每条带出处轮次
 *
 * ## 它做得差的事（必须承认）
 *
 * - **不理解语义**：它不知道"用 pnpm"是不是在陈述事实，还是在举反例
 * - **不做合并**：同一件事说了三次会得到三条（由内容寻址去重兜住一部分）
 * - **不做条件化**：不会把"如果 X 就 Y"记成条件记忆
 *
 * 所以它的状态必须是 `degraded`。用户看到它时应当知道：记忆在积累，
 * 但质量不如模型抽取。
 *
 * @param {object} input
 * @param {string} input.text 累积的会话文本。
 * @param {number} input.turn 当前轮次。
 * @param {number} [input.maxItems] 最多抽几条（防止一次塞爆库）。
 * @returns {{ items: { kind: string, body: string }[], rejected: string[] }}
 */
export function ruleExtract(input) {
  /** @type {{ kind: string, body: string }[]} */
  const items = []
  /** @type {string[]} */
  const rejected = []
  const maxItems = input.maxItems ?? 6
  const seen = new Set()

  for (const raw of sentences(input.text)) {
    if (items.length >= maxItems) {
      rejected.push(`stopped after ${maxItems} items`)
      break
    }
    // 去掉渲染器加的 `[user]` / `[tool]` / `[assistant]` 前缀。
    const line = raw.replace(/^\[(?:user|assistant|tool)\]\s*/u, '').trim()
    // 同上：中文短句就是有效陈述，门槛只挡纯标点。
    if (line.length < 2) continue

    // 找出这条句子命中的第一个类型。顺序即 SIGNAL_PATTERNS 的声明顺序。
    /** @type {string | null} */
    let kind = null
    for (const pattern of SIGNAL_PATTERNS) {
      if (pattern.re.test(line)) {
        kind = pattern.kind
        break
      }
    }
    if (kind === null) continue
    if (!MEMORY_KINDS.includes(/** @type {any} */ (kind))) continue

    // 超长句子截断：规则抽取没有"概括"能力，只能砍。
    const body = line.length > 300 ? `${line.slice(0, 300)}…` : line
    const key = `${kind}\u0000${body}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ kind, body })
  }

  return { items, rejected }
}

/**
 * 把一次抽取结果转成可写入的条目。
 *
 * 统一在这里补 `source`，保证每条记忆都能追溯"从哪一轮来的"——
 * 没有出处的记忆不该被信任。
 *
 * @param {readonly { kind: string, body: string }[]} items
 * @param {object} origin
 * @param {number} origin.turn
 * @param {'llm'|'rule'} origin.extractor
 * @returns {{ kind: string, body: string, source: Record<string, unknown>, turn: number }[]}
 */
export function toStoreEntries(items, origin) {
  return items.map((item) => ({
    kind: item.kind,
    body: item.body,
    turn: origin.turn,
    source: { kind: 'extractor', extractor: origin.extractor, turn: origin.turn },
  }))
}
