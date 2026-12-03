/**
 * 每轮摘要与时间线 —— 把一轮会话压成一条结构化摘要，并把它渲染成时间线里的
 * 一个片段。本模块**只产出结构与文本**，落盘由接线方（service 层）负责。
 *
 * ## 它解决什么
 *
 * 用户要求「对每一轮会话做一个摘要，存记忆里，且专门一个文档按时间顺序存每轮
 * 摘要，一个摘要一个碎片」。于是摘要需要两样东西：一句能被检索/通读的
 * `headline`，以及可选的要点 `bullets`；再有一个把两者压成**单段**的渲染器。
 *
 * ## 为什么摘要必须有确定性退路（规范 §3.7）
 *
 * 本项目硬规则：**模型由用户提供；无模型时系统必须完整可用。**
 *
 * 摘要不是锦上添花，它是记忆与时间线的**基础产物**：时间线缺一轮就断档，检索
 * 缺一轮就"聊过却查不到"。如果摘要在没有模型时直接失败，那么"没有模型的用户"
 * 会得到一个残缺的系统——这与项目的硬规则直接冲突。所以模型不可用时必须回退到
 * `deterministicSummary`：它不智能，但它**始终可用**、**只复述原文**、不编造。
 *
 * 退路还必须是**纯函数**：不读时钟、不用随机数。渲染出的时间线是内容的函数，
 * 同一输入恒得同一输出。这样时间线可复现、可 diff、可被测试钉住；一旦掺入
 * `Date.now()` 或随机数，同一轮摘要每次重算都会漂移，"一行历史 ↔ 一次提交"
 * 这类机械不变量就失去了意义。
 *
 * ## 为什么"做不到"要当合法输出（规范 §4.2 / §13）
 *
 * 没有共享上下文时，模型只拿到这一段的文字。有时它确实**无法可靠概括**：全是
 * 寒暄、内容被截断、或根本看不出发生了什么。此时如果提示词把"做不到"定义成
 * 错误，模型为了"交差"就会**编造一个看起来合理的摘要**——这比不产出更糟，因为
 * 假摘要会被当成事实写进记忆与时间线，污染后续所有轮次。
 *
 * 所以规范要求：给出一个明确的"无法完成"输出形式，并把它当作**合法结果**。
 * `parseSummaryOutput` 必须能识别它并返回 `{ ok: false, reason }`，而不是当成
 * 解析错误、更不是硬编一个摘要。`summarizeTurn` 收到它时回退到确定性结果——既
 * 不缺失，也不编造。
 *
 * ## 提示词为什么必须自包含（规范 §4.2 / §13）
 *
 * 模型调用没有共享上下文，**不得**设计成"先问再补"：那在无共享上下文时退化为
 * 重复传输、成本倍增。因此一条提示词必须一次说全：身份、本次唯一任务、输入、
 * 输出形状、以及无法完成时的输出形式。`buildSummaryPrompt` 就是这份"一次说全"
 * 的文本。
 *
 * @module services/summary
 */

/** 确定性 headline 只取原文前 N 个字符——够说明"这一轮在讲什么"。 */
export const HEADLINE_CHARS = 60

/** 确定性 bullets 的条数上限：摘要是压缩，不是转写。 */
export const DETERMINISTIC_MAX_BULLETS = 5

/** 单条确定性 bullet 的字符上限（截断，不编造）。 */
const BULLET_CHARS = 100

/** 提示词里转录的字符上限，避免提示词本身爆掉。 */
export const PROMPT_TRANSCRIPT_CHARS = 8000

/** 提示词里回带的历史 headline 条数上限。 */
export const PROMPT_PREVIOUS_HEADLINES = 20

/** 中文/英文句末与分句符号，用于把原文切成句子做 bullets。 */
const SENTENCE_SPLIT = /[。！？!?；;\n]+/u

/**
 * "无法概括"的起始判据。
 *
 * 刻意只认**完整的"无法+概括/总结"**这类词，而不是裸的"无法"——
 * 否则 `无法连接数据库，已修复` 这种**正常的摘要**会被误判成"做不到"。
 */
const CANNOT_START = new RegExp(
  '^(?:' +
    '无法(?:概括|总结|生成摘要|写摘要|完成摘要)|' +
    '不能(?:概括|总结|生成摘要)|' +
    '信息不足|内容不足|没有(?:可概括的内容|足够的信息)|' +
    '抱歉[，,]?\\s*(?:无法|不能)|' +
    'sorry|cannot\\s*summari[sz]e|insufficient|not\\s+enough' +
    ')',
  'i',
)

/** 句中出现的强"无法概括"信号（限短文本，避免误伤正常长摘要）。 */
const CANNOT_INLINE = /(?:无法|不能)(?:概括|总结|生成摘要)/u

/**
 * 把 `transcript` 规整为纯文本。
 *
 * 接受：缺省（空串）、字符串、以及 `{ role, text|content }` 或裸字符串组成的
 * 数组。**不认识**的类型一律返回空串——宁可"没有内容"，也不 `String(obj)` 造出
 * `[object Object]` 这种假内容。
 *
 * @param {unknown} transcript
 * @returns {string}
 */
function transcriptToText(transcript) {
  if (transcript === undefined || transcript === null) return ''
  if (typeof transcript === 'string') return transcript
  if (Array.isArray(transcript)) {
    return transcript
      .map((entry) => {
        if (typeof entry === 'string') return entry
        if (entry !== null && typeof entry === 'object') {
          const body = entry.text ?? entry.content ?? ''
          const role = entry.role ?? entry.speaker
          return role === undefined || role === null || role === ''
            ? String(body)
            : `${String(role)}: ${String(body)}`
        }
        return ''
      })
      .filter((line) => line.length > 0)
      .join('\n')
  }
  return ''
}

/**
 * `transcript` 是否是**可接受**的类型。
 *
 * 缺省/字符串/数组都算合法（空也是一种"这一轮没内容"的合法输入）；
 * 数字、布尔、普通对象等属于调用方给错了，`summarizeTurn` 会据此返回 `ok: false`
 * ——这是**输入契约**问题，不是模型问题，所以可以失败。
 *
 * @param {unknown} transcript
 * @returns {boolean}
 */
function isSupportedTranscript(transcript) {
  return (
    transcript === undefined ||
    transcript === null ||
    typeof transcript === 'string' ||
    Array.isArray(transcript)
  )
}

/** 把任意空白压成单个空格并去首尾。 */
function collapse(text) {
  return String(text ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** 去掉首尾包裹的 markdown 代码围栏。 */
function stripFences(text) {
  const match = /```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/u.exec(text)
  return match === null ? text : match[1].trim()
}

/** 取第一个 `{` 到最后一个 `}` 之间的片段（容忍模型在 JSON 外包了说明文字）。 */
function braceSlice(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  return start >= 0 && end > start ? text.slice(start, end + 1) : null
}

/** 尝试把文本解析成一个普通对象；失败返回 `null`。 */
function tryParseJsonObject(text) {
  for (const candidate of [text, braceSlice(text)]) {
    if (candidate === null) continue
    try {
      const value = JSON.parse(candidate)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // 落到下一个候选；都不是就走纯文本路径。
    }
  }
  return null
}

/** 判断一段文本是否是"无法概括"的合法输出。 */
function looksCannot(text) {
  const flat = collapse(text)
  if (flat.length === 0) return false
  if (CANNOT_START.test(flat)) return true
  // 句中信号只在短文本里认——长摘要里偶然提到"无法概括"不应被误判。
  return flat.length <= 80 && CANNOT_INLINE.test(flat)
}

/** 去掉模型常见的"摘要："这类前缀，便于纯文本容错。 */
function stripPrefixes(text) {
  return text.replace(/^(?:摘要|总结|概述|headline|标题)\s*[:：]\s*/iu, '').trim()
}

/** 把 headline 规整成单行；非字符串一律视作空。 */
function normalizeHeadline(value) {
  if (typeof value !== 'string') return ''
  return collapse(value)
}

/** 把 bullets 规整成 `string[]`；非数组视作空，丢弃非字符串与空项。 */
function normalizeBullets(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const flat = collapse(item)
    if (flat.length > 0) out.push(flat)
  }
  return out
}

/** 构造一个"无法概括"的解析结果（合法结果，不是错误）。 */
function cannotResult(detail) {
  const result = { ok: false, reason: 'model-cannot-summarize' }
  if (detail !== undefined && detail !== null && collapse(detail).length > 0) {
    result.detail = collapse(detail)
  }
  return result
}

/**
 * 构造每轮摘要的提示词。
 *
 * 一次说全五件事：身份 → 本次唯一任务 → 输入 → 输出形状 → 无法完成时的输出
 * 形式。**不得**设计成"先问再补"（规范 §4.2 禁止）。
 *
 * @param {object} input
 * @param {number} input.turn 轮次。
 * @param {unknown} input.transcript 这一轮的会话记录（字符串或消息数组）。
 * @param {readonly string[]} [input.previousHeadlines] 已有的时间线标题，仅供去重。
 * @returns {string}
 */
export function buildSummaryPrompt({ turn, transcript, previousHeadlines }) {
  const text = transcriptToText(transcript).trim()
  const shown =
    text.length > PROMPT_TRANSCRIPT_CHARS
      ? `${text.slice(0, PROMPT_TRANSCRIPT_CHARS)}\n…（后略）`
      : text

  const headlines = Array.isArray(previousHeadlines)
    ? previousHeadlines
        .map((item) => collapse(item))
        .filter((item) => item.length > 0)
        .slice(-PROMPT_PREVIOUS_HEADLINES)
    : []
  const history = headlines.length === 0 ? '（无）' : headlines.map((item) => `- ${item}`).join('\n')

  return [
    '你是 level-memory 的「每轮摘要」服务，只做一件事：把下面这**一轮**会话压缩成',
    '一条可写入会话时间线的摘要。',
    '',
    '## 身份与边界',
    '',
    '- 你没有与任何人的共享上下文：本次调用只包含下面这些文字，**不会再有补充问答**。',
    '- 你只概括这一轮；不要猜测别的轮次，不要编造输入里没有的事实。',
    '- 只输出一个 JSON 对象；不要输出解释，不要加 markdown 代码围栏。',
    '',
    '## 本次唯一任务',
    '',
    `为第 ${turn} 轮生成：`,
    `1. headline：一句话摘要，不超过 ${HEADLINE_CHARS} 字，保留关键具体值`,
    '   （命令、路径、版本、错误码、决定与理由）。',
    `2. bullets：可选要点数组，0~${DETERMINISTIC_MAX_BULLETS} 条，每条一句；没有就给空数组。`,
    '不写寒暄与元叙述（如「用户说」「我明白了」），不写「本轮」这类空话。',
    '',
    '## 输入',
    '',
    `### 第 ${turn} 轮会话记录`,
    shown.length === 0 ? '（空）' : shown,
    '',
    '### 已有时间线标题（仅供避免重复，可为空）',
    history,
    '',
    '## 输出形状',
    '',
    '严格输出如下 JSON：',
    '{"headline": "<一句话摘要>", "bullets": ["<要点1>", "<要点2>"]}',
    '',
    '## 无法完成时',
    '',
    '如果这段输入信息不足、无法可靠概括（例如全是寒暄、内容被截断、或你看不出',
    '发生了什么），**不要编造**。只输出下面这个 JSON：',
    '{"headline": "", "bullets": [], "cannotSummarize": true, "reason": "<为什么无法概括>"}',
    '这是**合法结果**，不是错误。',
  ].join('\n')
}

/**
 * 解析模型输出。
 *
 * 容错边界（刻意收得很清楚）：
 * - 空输出 → `{ ok:false, reason:'empty-output' }`
 * - 识别 `cannotSummarize:true` 或"无法概括/信息不足"这类标记 →
 *   `{ ok:false, reason:'model-cannot-summarize' }`（**合法结果**，不当解析错误）
 * - 有 JSON 但缺可用 headline → `{ ok:false, reason:'missing-headline' }`
 * - 非 JSON 的纯文本 → 当作一句 headline 容错采用（bullets 为空）
 * - bullets 非数组或含非字符串项 → 容忍，只保留字符串项
 *
 * @param {unknown} text 模型输出。
 * @returns {{ ok: true, headline: string, bullets: string[] }
 *   | { ok: false, reason: string, detail?: string }}
 */
export function parseSummaryOutput(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return { ok: false, reason: 'empty-output' }

  const stripped = stripFences(raw)
  if (stripped.length === 0) return { ok: false, reason: 'empty-output' }

  const object = tryParseJsonObject(stripped)
  if (object !== null) {
    if (object.cannotSummarize === true) return cannotResult(object.reason)
    const headline = normalizeHeadline(object.headline)
    if (looksCannot(headline)) return cannotResult(object.reason)
    if (headline.length === 0) return { ok: false, reason: 'missing-headline' }
    return { ok: true, headline, bullets: normalizeBullets(object.bullets) }
  }

  // 纯文本路径：先认"做不到"，再容错当成一句 headline。
  const plain = stripPrefixes(stripped)
  if (plain.length === 0) return { ok: false, reason: 'empty-output' }
  if (looksCannot(plain)) return cannotResult(undefined)
  const headline = normalizeHeadline(plain)
  if (headline.length === 0) return { ok: false, reason: 'missing-headline' }
  return { ok: true, headline, bullets: [] }
}

/**
 * 无模型时的确定性摘要。
 *
 * 只做两件事：取原文前 `HEADLINE_CHARS` 个字符作 headline；按句切分取前若干句作
 * bullets。**不读时钟、不用随机数、不编造任何输入里没有的内容**——它是纯函数，
 * 同一输入恒得同一输出（规范 §3.7：无模型时摘要也必须可用）。
 *
 * @param {object} input
 * @param {number} input.turn 轮次（仅用于标记，不参与内容生成）。
 * @param {unknown} input.transcript 这一轮的会话记录。
 * @returns {{ headline: string, bullets: string[], deterministic: true }}
 */
export function deterministicSummary({ turn, transcript }) {
  const text = transcriptToText(transcript).trim()
  const flat = collapse(text)

  const headline =
    flat.length === 0
      ? ''
      : flat.length > HEADLINE_CHARS
        ? `${flat.slice(0, HEADLINE_CHARS)}…`
        : flat

  const bullets = text
    .split(SENTENCE_SPLIT)
    .map((sentence) => collapse(sentence))
    .filter((sentence) => sentence.length > 0)
    .slice(0, DETERMINISTIC_MAX_BULLETS)
    .map((sentence) =>
      sentence.length > BULLET_CHARS ? `${sentence.slice(0, BULLET_CHARS)}…` : sentence,
    )

  // turn 目前不参与内容生成，但仍回显，方便接线方把摘要对回轮次。
  void turn
  return { headline, bullets, deterministic: true }
}

/**
 * 生成一轮摘要，带完整降级链。
 *
 * 降级链（规范 §3.7 / §13）：
 * 1. 有 runner 且模型成功、输出可解析 → 用模型结果（`deterministic:false`）。
 * 2. 模型失败 / 抛错 / 输出不可解析 / 模型说"做不到" → **回退到确定性摘要**
 *    （`deterministic:true`），并把原因留在 `reason` 供审计。
 *
 * 关键：**模型失败不导致本函数失败**。摘要不能因模型不可用而缺失。只有当调用方
 * 给出的 `transcript` 类型就无法处理（输入契约问题）时，才返回 `ok:false`。
 *
 * @param {object} input
 * @param {object} [input.runner] 同事的模型调用器：
 *   `await runner.run({ service:'summary', prompt }) -> { ok, text } | { ok:false, reason, retryOn }`
 * @param {number} input.turn 轮次。
 * @param {unknown} input.transcript 这一轮的会话记录。
 * @param {readonly string[]} [input.previousHeadlines] 已有时间线标题。
 * @returns {Promise<
 *   { ok: true, summary: { headline: string, bullets: string[], deterministic: boolean },
 *     reason?: string, retryOn?: boolean }
 *   | { ok: false, reason: string, retryOn?: boolean }>}
 */
export async function summarizeTurn({ runner, turn, transcript, previousHeadlines }) {
  // 输入契约：transcript 类型不可处理时，连确定性摘要都无从生成——这是唯一允许
  // 失败的情形，且重试无意义。
  if (!isSupportedTranscript(transcript)) {
    return { ok: false, reason: 'invalid-transcript', retryOn: false }
  }

  const fallback = deterministicSummary({ turn, transcript })

  // 没有可用的 runner：直接用确定性结果（无模型也必须可用）。
  if (runner === undefined || runner === null || typeof runner.run !== 'function') {
    return { ok: true, summary: fallback, reason: 'no-runner' }
  }

  let result
  try {
    result = await runner.run({
      service: 'summary',
      prompt: buildSummaryPrompt({ turn, transcript, previousHeadlines }),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 抛错通常是瞬时故障（超时等），值得下一轮重试。
    return { ok: true, summary: fallback, reason: `runner-threw: ${message}`, retryOn: true }
  }

  if (result === null || typeof result !== 'object' || result.ok !== true) {
    const reason = result && typeof result.reason === 'string' ? result.reason : 'runner-failed'
    const retryOn = result && typeof result.retryOn === 'boolean' ? result.retryOn : false
    return { ok: true, summary: fallback, reason, retryOn }
  }

  const parsed = parseSummaryOutput(result.text)
  if (!parsed.ok) {
    // 模型"做不到"或输出不可解析：不编造，回退确定性摘要，原因留档。
    const retryOn = parsed.reason === 'model-cannot-summarize' ? false : true
    return { ok: true, summary: fallback, reason: parsed.reason, retryOn }
  }

  return {
    ok: true,
    summary: {
      headline: parsed.headline,
      bullets: parsed.bullets,
      deterministic: false,
    },
  }
}

/**
 * 把一条摘要渲染成时间线里的**一个**片段。
 *
 * 一个摘要一个片段：片内只用单换行，绝不留空行——段落级切片以空行作边界，
 * 一旦出现空行，一条摘要就会被切成多个碎片。这里最后再用一次 `\n{2,}` 折叠
 * 兜底，保证无论 headline 里带了多少换行，产出都是**单段**。
 *
 * 落盘由接线方负责；本函数只产出该片段的文本。
 *
 * @param {object} input
 * @param {string} [input.at] 这一轮的时间标记（原样回显，不在此处读时钟）。
 * @param {string} input.headline 一句话摘要。
 * @param {readonly string[]} [input.bullets] 可选要点。
 * @returns {string}
 */
export function renderTimelineEntry({ at, headline, bullets }) {
  const when = at === undefined || at === null || String(at).length === 0 ? '' : ` · ${at}`
  const head = `**摘要**${when}`
  const body = collapse(headline)

  const lines = [head]
  if (body.length > 0) lines.push(body)
  if (Array.isArray(bullets)) {
    for (const bullet of bullets) {
      const item = collapse(bullet)
      if (item.length > 0) lines.push(`- ${item}`)
    }
  }

  // 单段保证：片内不出现空行。
  return lines.join('\n').replace(/\n{2,}/gu, '\n').trimEnd()
}
