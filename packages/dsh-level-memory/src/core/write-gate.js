/**
 * 写入闸门 —— 决定一条候选记忆该不该进库、以什么方式进。
 *
 * ## 为什么写入侧需要闸门
 *
 * 注入侧有价值门槛（低于阈值不进槽），但那条门槛只管"这一轮要不要展示"。
 * 写入侧没有把关意味着：模型抽出来的每一条都永久进库，占预算、占检索结果、
 * 干扰整理。
 *
 * 生态里成熟的做法是"三问四态"（灵枢 / memento 都是这个形状）。这里采用
 * 同样的四态，但**每一态都有确定的去处**——不做没有出口的状态。
 *
 * ## 四态
 *
 * | 决定 | 含义 | 去向 |
 * |---|---|---|
 * | `ACCEPT` | 新的、可信的 | 建行，`status = active` |
 * | `MERGE` | 已经有一模一样的 | 不建新行，**强化**既有行（计数 + 权重） |
 * | `DEFER` | 太弱，但可能是真的 | 进候选表等待**复现**；再见到就转正 |
 * | `DROP` | 明显没有信息量 | 不落任何行，**只留审计** |
 *
 * ### 为什么 DEFER 必须有"复现转正"
 *
 * 一个没有出口的 DEFER 等于"带额外步骤的静默丢弃"——用户和开发者都看不到
 * 它，它永远不会变成记忆。所以 DEFER 的语义是**等第二次证据**：
 *
 *   - 第二次见到同一内容 → 说明不是偶然 → 转正（`ACCEPT`）
 *   - 超过保留期仍未复现 → 清理（写审计，说明"从未复现"）
 *
 * 这让"低置信"变成一个**有时间限制的观察期**，而不是黑洞。
 *
 * ### 为什么不做 MERGE 到"近似但不同"的条目
 *
 * 近似合并需要语义判断，那是记忆库整理（`host/consolidation.js`）的活，
 * 由模型做、定期跑。写入路径上只做**逐字去重**（内容寻址），因为它是确定
 * 的、零成本的、不会误伤的。
 *
 * ## 判定全部是免费的
 *
 * 没有任何模型调用。全部是长度、字符构成、固定套话、置信度的组合判断。
 * 这让闸门可以放在每一条写入上，而不需要考虑成本。
 *
 * @module
 */

import { MemoryKind } from '../contracts/index.js'

/**
 * 写入决定。
 * @enum {string}
 */
export const WriteDecision = Object.freeze({
  ACCEPT: 'ACCEPT',
  MERGE: 'MERGE',
  DEFER: 'DEFER',
  DROP: 'DROP',
})

/** 低于这个长度（归一化后）直接判为没有信息量。 */
export const MIN_BODY_CHARS = 4

/** 置信度低于这个值时，短内容进入观察期而不是直接写入。 */
export const DEFER_BELOW_CONFIDENCE = 0.6

/** 低于这个置信度时，多长都进观察期——含"长到能自包含"的豁免。 */
export const SELF_CONTAINED_CHARS = 20

/** 候选在观察期里保留多少轮（未被复现就清理）。 */
export const DEFAULT_DEFER_TTL_TURNS = 30

/**
 * 明显没有信息量的整句。
 *
 * 刻意**只收真正无内容的应答**，不收"短句"——中文 6 个字就是一句完整陈述
 * （"踩坑：报错了"），用长度判断会误杀（见缺陷 26 / 31 的教训）。
 */
const BOILERPLATE = Object.freeze([
  /^(?:好的?|好|ok|okay|收到|明白|了解|嗯+|对|是的|没错|继续|go on|continue|yes|no|thanks?|谢谢)[。.!！?？~～\s]*$/iu,
  /^(?:稍等|我看看|让我看看|正在处理|处理中)[。.!！~～\s]*$/iu,
])

/**
 * 疑问句的开头词。疑问句不是记忆素材。
 *
 * 中英分成两条：`\b` 只在 ASCII 单词边界上成立，中文后面接 `\b` **永远
 * 不匹配**（两个 CJK 字符都不是 `\w`，之间没有边界）。第一版把中英放进
 * 同一条并用一个 `\b` 收尾，结果中文疑问句一条都没被判出来。
 */
const QUESTION_LEAD_ZH = /^(?:什么|怎么|如何|为什么|为何|哪|谁|何时|多少|是否|能不能|可不可以|有没有)/u
const QUESTION_LEAD_EN = /^(?:what|why|how|when|where|who|which|can|could|should|is|are|do|does)\b/iu

/**
 * 评估一条写入。
 *
 * @param {object} input
 * @param {string} input.body 原始正文（未归一化）。
 * @param {string} input.kind
 * @param {number} [input.confidence] 来源置信度（LLM 抽取通常 0.85，规则 0.5）。
 * @param {boolean} [input.exists] 内容寻址是否已命中既有行。
 * @param {number} [input.sightings] 候选表里已有的复现次数（`DEFER` 转正用）。
 * @param {boolean} [input.bypass] 内部写入（整理、候选转正）跳过闸门。
 * @returns {{ decision: string, reason: string, confidence: number }}
 */
export function evaluateWrite(input) {
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  const confidence = Number.isFinite(input.confidence) ? Number(input.confidence) : 1

  // ── 内部写入不受闸门约束 ────────────────────────────────────
  //
  // 整理产生的规范正文、候选转正后的正文，都是**已经过判断**的写入。
  // 再走一遍闸门会把它们打回 DEFER，形成"整理完又进观察期"的循环。
  if (input.bypass === true) {
    return { decision: WriteDecision.ACCEPT, reason: 'internal write bypasses the gate', confidence }
  }

  // ── 类型合法性（信任调用方，但这是低成本的一致性检查）────────
  if (!Object.values(MemoryKind).includes(/** @type {any} */ (input.kind))) {
    return { decision: WriteDecision.DROP, reason: `unknown kind: ${String(input.kind)}`, confidence }
  }

  // ── 逐字重复 → MERGE（强化既有行）────────────────────────────
  //
  // 放在长度检查之前：一条短记忆如果已经在库里，再提一次是**强化**而不是
  // 噪声。顺序错了会把强化误判成 DROP。
  if (input.exists === true) {
    return {
      decision: WriteDecision.MERGE,
      reason: 'identical content already exists; reinforcing the existing row',
      confidence,
    }
  }

  // ── 内容层判定 ──────────────────────────────────────────────
  if (body.length === 0) {
    return { decision: WriteDecision.DROP, reason: 'empty body', confidence }
  }
  if (body.length < MIN_BODY_CHARS) {
    return { decision: WriteDecision.DROP, reason: `body shorter than ${MIN_BODY_CHARS} characters`, confidence }
  }

  // 纯标点/符号/空白：没有可检索的内容。
  if (!/[\p{L}\p{N}]/u.test(body)) {
    return { decision: WriteDecision.DROP, reason: 'body has no letters or digits', confidence }
  }

  // 全同一个字符（"aaaaaaaa"、"-----"）：低熵。
  const distinct = new Set(body.replace(/\s/gu, '')).size
  if (distinct <= 2) {
    return { decision: WriteDecision.DROP, reason: 'body has almost no character diversity (low entropy)', confidence }
  }

  for (const pattern of BOILERPLATE) {
    if (pattern.test(body)) {
      return { decision: WriteDecision.DROP, reason: 'body is a bare acknowledgement with no durable content', confidence }
    }
  }

  // 疑问句：问题不是事实。注意只判"整句就是一个问句"，不判含问号的陈述。
  if (/[?？]\s*$/u.test(body) && (QUESTION_LEAD_ZH.test(body) || QUESTION_LEAD_EN.test(body))) {
    return { decision: WriteDecision.DROP, reason: 'body is a question, not a statement to remember', confidence }
  }

  // ── 复现 → 转正 ────────────────────────────────────────────
  //
  // 在候选表里见过（`sightings >= 1`）说明这不是偶然。转正时把复现次数
  // 带进 `reinforce_count`，让它的初始权重就比别人高一点。
  if (Number.isFinite(input.sightings) && Number(input.sightings) >= 1) {
    return {
      decision: WriteDecision.ACCEPT,
      reason: `seen ${Number(input.sightings) + 1} time(s); the recurrence promotes it out of the observation window`,
      confidence,
    }
  }

  // ── 置信度低 → 观察期 ──────────────────────────────────────
  if (confidence < DEFER_BELOW_CONFIDENCE) {
    if (body.length >= SELF_CONTAINED_CHARS) {
      // 长到能自包含：即使来源置信度低，内容本身足够具体，直接收。
      return {
        decision: WriteDecision.ACCEPT,
        reason: 'low source confidence, but the body is long enough to stand on its own',
        confidence,
      }
    }
    return {
      decision: WriteDecision.DEFER,
      reason: `low confidence (${confidence}) and short body; waiting for a recurrence before storing`,
      confidence,
    }
  }

  return { decision: WriteDecision.ACCEPT, reason: 'novel and confident', confidence }
}

/**
 * 写一条"遗忘日志"记录需要的字段。
 *
 * 四态**全部**要留痕——包括 `ACCEPT`。只记拒绝的话，事后无法回答
 * "这条记忆是怎么进来的"。
 *
 * @param {object} input
 * @param {string} input.decision
 * @param {string} input.reason
 * @param {string} [input.addr]
 * @param {string} [input.kind]
 * @param {number} [input.turn]
 * @param {string} [input.extractor]
 * @returns {Record<string, unknown>}
 */
export function forgettingRecord(input) {
  return {
    decision: input.decision,
    reason: input.reason,
    ...(input.addr === undefined ? {} : { addr: input.addr }),
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.turn === undefined ? {} : { turn: input.turn }),
    ...(input.extractor === undefined ? {} : { extractor: input.extractor }),
  }
}
