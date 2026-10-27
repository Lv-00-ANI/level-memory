/**
 * 写入闸门 —— 四态判定，决定一条候选内容值不值得进记忆库。
 *
 * ## 为什么需要闸门
 *
 * 记忆系统最常见的失败不是"记不住"，而是**记太多**：噪声进库之后，
 * 检索被稀释、注入被占满、用户开始不信任它。而清理噪声的成本远高于
 * 一开始就不收。
 *
 * 所以闸门是**免费的第一道关卡**：纯模式匹配，零模型调用，绝大多数轮次
 * 在这里就被判掉，成本按"有信号的轮次"计而不是按"会话长度"计。
 *
 * ## 四态
 *
 * | 决定 | 什么时候 | 后果 |
 * |---|---|---|
 * | `accept` | 有信号、够独特、无重复 | 建新行 |
 * | `merge`  | 与既有行实质相同 | 不建新行，强化既有行（`reinforce_count`+1） |
 * | `defer`  | 有信号但置信度不足 | 进观察期，复现则转正 |
 * | `drop`   | 没信号 / 样板话 / 纯凭据 / 问句 | 不落行，只留审计 |
 *
 * ## 两条刻意的设计
 *
 * 1. **`merge` 检查在长度/样板检查之前**。一条短小但精确的复述
 *    （"还是用 pnpm"）应该强化既有记忆，而不是因为"太短"被丢掉。
 *    顺序写反会让"用户重复强调"这个最强的信号消失。
 * 2. **没有配置项**。闸门不是策略，是底线：调松会让噪声进库，调紧会让
 *    真实内容进不来。要调的是抽取提示词，不是闸门。
 *
 * @module gate/write
 */

import { GATE_CODES } from '../contract/errors.js'
import { clamp01 } from '../contract/types.js'

/** 正文最短长度（去空白后）。低于此值信息量不足。 */
export const MIN_BODY_CHARS = 4

/** 低于此置信度进观察期而不是直接接受。 */
export const DEFER_BELOW_CONFIDENCE = 0.6

/** 观察期默认长度（轮）。 */
export const DEFAULT_DEFER_TTL_TURNS = 30

/**
 * 样板话 —— 纯应答，没有可记内容。
 *
 * 用整句匹配（锚定首尾）而不是包含匹配：`"好的，我把构建脚本改成 pnpm 了"`
 * 包含"好的"，但它是有内容的，不该被丢。
 */
const BOILERPLATE = Object.freeze([
  /^(好的|好|嗯+|哦+|收到|明白了?|了解|ok|okay|sure|thanks?|thank you|got it|alright|yes|no|yep|nope)[。.!！~～\s]*$/i,
  /^(继续|接着来|go on|continue)[。.!！~～\s]*$/i,
  // 纯情绪/表情
  /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+$/u,
])

/**
 * 问句判定 —— 询问不是陈述，不该被当成知识记下来。
 *
 * ⚠️ 中文分支**不能加 `\b`**：`\b` 是 ASCII 词边界，`"怎么"` 后面跟汉字时
 * 永远不匹配。这个坑在缺陷记录里出现过三次（26/31/40），这里刻意不加。
 */
const QUESTION_LEAD_ZH = /^(请问|为什么|为啥|怎么|如何|什么|哪个|哪里|是否|能不能|可不可以|有没有|是不是)/
const QUESTION_LEAD_EN = /^(what|why|how|when|where|which|who|can you|could you|should i|is it|are there|do you)\b/i
/** 结尾问号（中英文）。 */
const QUESTION_TAIL = /[?？]\s*$/

/**
 * 凭据特征 —— 一旦命中就**绝不允许**入记忆。
 *
 * 这条比"脱敏"更强：脱敏后的凭据仍然是凭据，留着没有价值，只有风险。
 */
const CREDENTIAL_SIGNATURES = Object.freeze([
  /\b(sk-[A-Za-z0-9]{16,})\b/, // OpenAI 风格
  /\b(ghp_[A-Za-z0-9]{20,})\b/, // GitHub PAT
  /\b(AKIA[0-9A-Z]{16})\b/, // AWS access key
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // 私钥
  /\b(password|passwd|pwd)\s*[:=]\s*\S{6,}/i,
  /\b(api[_-]?key|secret|token)\s*[:=]\s*[A-Za-z0-9_\-.]{16,}/i,
])

/**
 * 判断正文是否纯凭据。
 * @param {string} body
 * @returns {boolean}
 */
export function isPureCredential(body) {
  for (const pattern of CREDENTIAL_SIGNATURES) {
    const match = pattern.exec(body)
    if (match === null) continue
    // 判"纯"：正文里除了这个凭据之外几乎没有别的内容。
    const remainder = body.replace(match[0], '').replace(/[\s`'",:：=]/g, '')
    if (remainder.length <= 8) return true
  }
  return false
}

/**
 * 判断正文是否是样板话。
 * @param {string} body
 * @returns {boolean}
 */
export function isBoilerplate(body) {
  const text = body.trim()
  return BOILERPLATE.some((pattern) => pattern.test(text))
}

/**
 * 判断正文是否是问句。
 *
 * 判据两条：以问号结尾，或以疑问词开头。两条都只看**开头/结尾**，
 * 因为中间出现的"为什么"（"这说明为什么它会失败"）是陈述。
 *
 * @param {string} body
 * @returns {boolean}
 */
export function isQuestion(body) {
  const text = body.trim()
  if (QUESTION_TAIL.test(text)) return true
  return QUESTION_LEAD_ZH.test(text) || QUESTION_LEAD_EN.test(text)
}

/**
 * 判定一条候选。
 *
 * @param {object} input
 * @param {string} input.body 候选正文（已 trim）。
 * @param {string} input.kind 生命周期轴（仅用于审计，不影响判定）。
 * @param {number | undefined} input.confidence 调用方置信度。
 * @param {boolean} input.exists 是否已有实质相同的记录。
 * @param {number | undefined} input.sightings 该内容在观察期里出现过几次。
 * @param {boolean | undefined} input.bypassGate 跳过闸门（整理/迁移路径）。
 * @returns {import('../contract/types.js').WriteDecision}
 */
/**
 * 不确定度的档位（U-P2-05）。
 *
 * ## 为什么它不新增第五类闸门状态
 *
 * 闸门的四态（accept / merge / defer / drop）回答的是「**做了什么**」。
 * 「有多确定」是另一个维度：同样是 accept，有的来自结构性判据
 * （凭据、样板话），有的来自一条可能不准的置信度，有的**根本没有信息**。
 *
 * 把两个维度压进一个枚举，会逼出"不完全接受"这种不存在的状态。
 * 所以不确定度是**判定上的一个字段**，不是新的状态。
 *
 * ## 四个档位
 *
 * | level | 含义 | 典型来源 |
 * |---|---|---|
 * | `certain` | 判据是结构性的，不依赖猜测 | 凭据 / 样板话 / 问句 / 已存在 |
 * | `probable` | 有置信度且过了阈值 | `confidence >= 0.6` |
 * | `unsure` | 置信度不足，进了观察期 | `confidence < 0.6` → defer |
 * | `unknown` | **没有置信度输入**，只能按默认规则走 | `confidence === undefined` |
 *
 * ## `unknown` 是最重要的一档
 *
 * 最容易被忽略的事实：闸门**大量**在没有 `confidence` 的情况下运行
 * （免费信号闸门、规则抽取、显式工具调用都不给置信度）。
 * 这些判定走的是"默认规则"，不是"我确信"。
 *
 * 早先这件事完全不可见：一个没有置信度的 accept 与一个结构化 drop 在读数
 * 上长得一样。于是"闸门判错了"这件事既无法被发现，也无法被承认。
 *
 * 现在 `memory_stats.writeGate` 会按档位计数 —— 用户能看到
 * "这一轮有多少条是在没有依据的情况下放行的"。
 */

/**
 * 给判定挂上不确定度。
 *
 * @param {import('../contract/types.js').WriteDecision} decision
 * @param {'certain' | 'probable' | 'unsure' | 'unknown'} level
 * @param {string} basis 一句话说明判定依据（进审计）。
 * @returns {import('../contract/types.js').WriteDecision}
 */
function withUncertainty(decision, level, basis) {
  return { ...decision, uncertainty: { level, basis } }
}

/**
 * 判断"有没有置信度输入"，并给出对应档位。
 *
 * @param {number | undefined} confidence 已 clamp 的值。
 * @returns {{ level: 'probable' | 'unsure' | 'unknown', basis: string }}
 */
function confidenceLevel(confidence) {
  if (confidence === undefined) {
    return { level: 'unknown', basis: 'no confidence signal was supplied; the default rule decided' }
  }
  if (confidence < DEFER_BELOW_CONFIDENCE) {
    return {
      level: 'unsure',
      basis: `confidence ${confidence.toFixed(2)} is below ${DEFER_BELOW_CONFIDENCE}`
    }
  }
  return { level: 'probable', basis: `confidence ${confidence.toFixed(2)} meets ${DEFER_BELOW_CONFIDENCE}` }
}

export function evaluateWrite(input) {
  const body = typeof input.body === 'string' ? input.body.trim() : ''

  // 跳过闸门：只有"已经过判断"的路径（整理、迁移、显式工具调用）能用。
  // 注意 **凭据与空内容仍然拦**：那是底线，bypass 不覆盖底线。
  if (input.bypassGate === true) {
    if (body.length === 0) {
      return withUncertainty(drop(GATE_CODES.DROPPED_TOO_SHORT, 'body is empty'), 'certain', 'an empty body is structurally undecidable')
    }
    if (isPureCredential(body)) {
      return withUncertainty(drop(GATE_CODES.DROPPED_CREDENTIAL, 'the body is a bare credential; memory must never store secrets'), 'certain', 'a bare credential is recognised structurally')
    }
    return withUncertainty(
      { action: 'accept', reason: 'gate bypassed by an already-judged path', code: GATE_CODES.ACCEPTED },
      'certain',
      'the caller declared this path already judged (bypassGate)',
    )
  }

  // ① 合并在前：短小的重复强调是最强的信号，不能被长度检查吃掉。
  if (input.exists === true) {
    return withUncertainty(
      {
        action: 'merge',
        reason: 'the same content already exists; reinforce it instead of creating a duplicate',
        code: GATE_CODES.MERGED,
      },
      'certain',
      'the content hash already exists in the store',
    )
  }

  // ② 凭据：绝不入库。
  if (isPureCredential(body)) {
    return withUncertainty(
      drop(GATE_CODES.DROPPED_CREDENTIAL, 'the body is a bare credential; memory must never store secrets'),
      'certain',
      'a bare credential is recognised structurally',
    )
  }

  // ③ 样板话：纯应答。
  //
  // **顺序在"过短"之前**：`"好的"` 只有 2 个非空白字符，先判长度会得到
  // `gate-drop-short`，而那条原因码是错的——它其实是被识别为**样板话**丢的。
  // 原因码是审计与统计的契约，判错类别会让"为什么没落库"的回答失真。
  // 判据的精度顺序应当是：语义类别（凭据/样板/问句）先，长度兜底后。
  if (isBoilerplate(body)) {
    return withUncertainty(
      drop(GATE_CODES.DROPPED_BOILERPLATE, 'the body is a conversational acknowledgement with no durable content'),
      'certain',
      'boilerplate is recognised by a closed phrase list',
    )
  }

  // ④ 空/过短：没有信息量（长度兜底）。
  if (body.replace(/\s/g, '').length < MIN_BODY_CHARS) {
    return withUncertainty(
      drop(GATE_CODES.DROPPED_TOO_SHORT, `body is shorter than ${MIN_BODY_CHARS} non-space characters`),
      'certain',
      'the length rule is deterministic',
    )
  }

  // ⑤ 问句：询问不是知识。
  if (isQuestion(body)) {
    return withUncertainty(
      drop(GATE_CODES.DROPPED_QUESTION, 'the body is a question, not a statement worth remembering'),
      'certain',
      'a question is recognised structurally',
    )
  }

  // ⑥ 置信度不足：进观察期，复现则转正。
  const confidence = input.confidence === undefined ? undefined : clamp01(input.confidence)
  if (confidence !== undefined && confidence < DEFER_BELOW_CONFIDENCE) {
    // 已经见过一次（sightings >= 1）说明在复现，直接转正——观察期的出口。
    if ((input.sightings ?? 0) >= 1) {
      return withUncertainty(
        {
          action: 'accept',
          reason: `confidence ${confidence.toFixed(2)} is low but the candidate has reappeared ${input.sightings} time(s); promoting from observation`,
          code: GATE_CODES.ACCEPTED,
        },
        'probable',
        `promoted because it reappeared ${input.sightings} time(s), despite low confidence`
      )
    }
    return withUncertainty(
      {
        action: 'defer',
        reason: `confidence ${confidence.toFixed(2)} is below ${DEFER_BELOW_CONFIDENCE}; keep it in observation until it reappears`,
        code: GATE_CODES.DEFERRED_LOW_CONFIDENCE,
        ttlTurns: DEFAULT_DEFER_TTL_TURNS,
      },
      'unsure',
      `confidence ${confidence.toFixed(2)} is below ${DEFER_BELOW_CONFIDENCE} and it has not reappeared yet`
    )
  }

  const level = confidenceLevel(confidence)
  return withUncertainty(
    {
      action: 'accept',
      reason: 'the candidate carries durable content and was not seen before',
      code: GATE_CODES.ACCEPTED,
    },
    level.level,
    level.basis,
  )
}

/**
 * 造一个 drop 决定。
 * @param {string} code
 * @param {string} reason
 * @returns {import('../contract/types.js').WriteDecision}
 */
function drop(code, reason) {
  return { action: 'drop', reason, code }
}

/**
 * 闸门决策的审计记录 —— **四态全记**，含 `accept`。
 *
 * 为什么连 `accept` 也要记：只记拒绝的话，事后无法回答"这条记忆是怎么进来的"。
 * 审计的价值在于能重建历史，不在于只留下坏消息。
 *
 * @param {import('../contract/types.js').WriteDecision} decision
 * @param {object} context
 * @param {string} [context.memoryId] 相关记忆 id（accept/merge 时有）。
 * @param {string} [context.kind]
 * @param {number} [context.turn]
 * @returns {Record<string, unknown>}
 */
export function gateAuditRecord(decision, context = {}) {
  return {
    at: new Date().toISOString(),
    event: 'write.gate',
    action: decision.action,
    code: decision.code,
    reason: decision.reason,
    ...(context.memoryId === undefined ? {} : { memory_id: context.memoryId }),
    ...(context.kind === undefined ? {} : { kind: context.kind }),
    ...(context.turn === undefined ? {} : { turn: context.turn }),
    ...(decision.mergeInto === undefined ? {} : { merge_into: decision.mergeInto }),
    ...(decision.ttlTurns === undefined ? {} : { ttl_turns: decision.ttlTurns }),
    // 不确定度进审计（U-P2-05）：事后复查要能回答「当时有多确定」，
    // 而不只是「当时做了什么」。`unknown` 尤其重要 —— 它说明这个判定
    // 是在没有置信度输入的情况下按默认规则做的。
    ...(decision.uncertainty === undefined
      ? {}
      : { uncertainty: decision.uncertainty.level, uncertainty_basis: decision.uncertainty.basis }),
  }
}
