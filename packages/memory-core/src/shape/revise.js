/**
 * LLM 写入修正 —— 让模型在落库前复核档位、并给正文一个规范化的形态。
 *
 * ## 为什么需要这一层
 *
 * 确定性判定（`shape/classify`）只看**形态特征**：多少 token、有没有列表。
 * 它无法判断语义层面的事：
 *
 * - 这条内容**值得记吗**（闸门做模式匹配，但"看起来像决策"不等于"是决策"）；
 * - 该给哪几个 facets（受控词表的使用是否恰当）；
 * - 长度与结构档判得对不对（一段散文里藏着的配置，是 `formatted` 还是不是？）；
 * - 正文能否**写得更短而不丢信息**（对注入预算影响巨大）。
 *
 * 模型能做这些。代价是**每轮写入多一次调用**——用户明确接受这个交换。
 *
 * ## 边界：LLM 修正，不是 LLM 放行
 *
 * 刻意的设计：**模型不能决定"写不写"**。
 *
 * - 闸门的四态决定（`accept`/`merge`/`defer`/`drop`）**先于** LLM 执行，
 *   模型只在"已经决定要写"之后接手；
 * - 模型的输出**必须通过形状校验**，不合格就用确定性初判（`fallback`）；
 * - 凭据检查发生在模型之前与之后各一次（模型不该有机会"放过"一个密钥）。
 *
 * 理由：把"写不写"交给模型会让行为随模型变化，而写入闸门是这个系统的
 * 底线（"不是策略，是底线"）。模型参与的是**表达质量**，不是**是否入库**。
 *
 * ## 失败时的行为
 *
 * 超时、报错、输出不合形状 —— 一律回退到确定性初判并记一条降级。
 * **绝不因为 LLM 失败而拒绝写入**：模型不可用时记忆系统必须仍然工作。
 *
 * @module shape/revise
 */

import { memoryError, ERR, GATE_CODES } from '../contract/errors.js'
import { isPureCredential } from '../gate/write.js'
import { classifyShape, LENGTH_TIERS, STRUCTURE_TIERS, validateShape } from './classify.js'

/** 默认超时（毫秒）。 */
export const DEFAULT_REVISE_TIMEOUT_MS = 8000

/**
 * 构造交给模型的提示词。
 *
 * 规定输出为**单行 JSON**：解析简单、不会被自由散文破坏。
 * 明确禁止模型改写入决定——它只改表达。
 *
 * @param {object} input
 * @param {string} input.body 原始正文。
 * @param {string} input.kind 生命周期轴。
 * @param {string[]} input.facets 初判的 facets。
 * @param {{ length: string, structure: string, tokens: number }} input.shape 确定性初判。
 * @returns {string}
 */
export function buildRevisePrompt(input) {
  return [
    '你在为一个记忆系统复核一条即将入库的记忆。你的任务是**规范化表达**，不是决定是否入库。',
    '',
    '## 当前内容',
    `kind: ${input.kind}`,
    `facets: ${input.facets.length > 0 ? input.facets.join(', ') : '(无，即未分类的要素)'}`,
    `初判档位: length=${input.shape.length} structure=${input.shape.structure} tokens=${input.shape.tokens}`,
    '',
    '正文：',
    '```',
    input.body,
    '```',
    '',
    '## 你要做的事',
    '',
    '1. `body`：在不丢失关键信息的前提下给出**更精炼**的版本。',
    '   - 去掉寒暄、重复、以及"我刚刚说了"这类元叙述；',
    '   - 保留具体值（命令、路径、版本号、参数）；',
    '   - 长文本（配置、日志）**保留原文结构**，不要压缩成一句话；',
    '   - 如果原文已经足够精炼，原样返回。',
    '2. `length`：按**语义**重新判断，不只看字数。',
    '   - `short` = 一句话能说完的事实/偏好/命令；',
    '   - `medium` = 需要几句话说清的决定，或几条并列约定；',
    '   - `long` = 配置、完整日志、带前因后果的完整记录。',
    '3. `structure`：',
    '   - `formatted` = 内容是清单、键值对、代码、表格这类**结构化**形态；',
    '   - `unformatted` = 自然语言段落。',
    '4. `facets`：受控属性原子，形式 `namespace:value`（小写英文命名空间 + 任意文字的值）。',
    `   已有命名空间：domain / tool / component / layer / lang / scene / status / env / polarity / topic / task / actor。`,
    '   只在确实有助于"以后能找到它"时才加；不要造同义重复的原子。',
    '   不确定就返回空数组。',
    '',
    '## 硬性要求',
    '',
    '- 只输出**一行 JSON**，不要 markdown 代码块，不要任何解释。',
    '- 字段：`{"body": string, "length": string, "structure": string, "facets": string[]}`',
    `- length 只能是 ${LENGTH_TIERS.join(' | ')}；structure 只能是 ${STRUCTURE_TIERS.join(' | ')}。`,
    '- **不要**改动写入决定，也不要在正文里保留任何密钥、令牌、密码。',
  ].join('\n')
}

/**
 * 解析模型输出。
 *
 * 容错处理常见偏差：包了 markdown 代码块、前后有解释文字。
 *
 * @param {string} text
 * @returns {{ body: string, length: string, structure: string, facets: string[] }}
 * @throws {Error} 无法解析或形状不合法。
 */
export function parseReviseResult(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) throw new Error('the model returned an empty response')

  // 去掉可能的 ```json 围栏。
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)
  const candidate = fenced !== null ? fenced[1].trim() : raw

  // 只取第一行 JSON（提示词要求单行，但模型可能仍多行输出）。
  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch {
    // 退一步：从文本里截取第一个 `{` 到最后一个 `}`。
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('the model response contains no JSON object')
    parsed = JSON.parse(candidate.slice(start, end + 1))
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('the model response must be a JSON object')
  }

  const body = typeof parsed.body === 'string' ? parsed.body.trim() : ''
  if (body.length === 0) throw new Error('the revised body is empty')

  const shapeIssues = validateShape({ length: parsed.length, structure: parsed.structure })
  if (shapeIssues.length > 0) throw new Error(`invalid shape from the model: ${shapeIssues.join('; ')}`)

  const facets = Array.isArray(parsed.facets)
    ? parsed.facets.filter((atom) => typeof atom === 'string' && atom.trim().length > 0).map((atom) => atom.trim())
    : []

  return { body, length: parsed.length, structure: parsed.structure, facets }
}

/**
 * 修正一条待写入的内容。
 *
 * @param {object} input
 * @param {string} input.body
 * @param {string} input.kind
 * @param {string[]} input.facets
 * @param {(prompt: string, options: { timeoutMs: number }) => Promise<string>} [input.complete]
 *   LLM 调用函数。**缺省时不做修正**（返回确定性初判），这样模型不可用的
 *   环境里记忆系统照常工作。
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{
 *   body: string,
 *   facets: string[],
 *   shape: { length: string, structure: string, tokens: number },
 *   revised: boolean,
 *   degraded?: string,
 * }>}
 */
export async function reviseForWrite(input) {
  const initial = classifyShape(input.body)
  const baseline = {
    body: input.body,
    facets: input.facets,
    shape: initial,
    revised: false,
  }

  // 没有模型：直接用确定性初判。这不是降级，是"没配模型"的正常路径。
  if (typeof input.complete !== 'function') return baseline

  // 凭据绝不送给模型（它不该看到密钥，也不该有机会"规范化"它们）。
  if (isPureCredential(input.body)) return baseline

  const prompt = buildRevisePrompt({
    body: input.body,
    kind: input.kind,
    facets: input.facets,
    shape: initial,
  })

  let text
  try {
    text = await input.complete(prompt, { timeoutMs: input.timeoutMs ?? DEFAULT_REVISE_TIMEOUT_MS })
  } catch (error) {
    // 超时/网络/模型报错：保留原文，记降级，**不拒绝写入**。
    return { ...baseline, degraded: `revise-failed: ${error instanceof Error ? error.message : String(error)}` }
  }

  let revised
  try {
    revised = parseReviseResult(text)
  } catch (error) {
    return { ...baseline, degraded: `revise-invalid: ${error instanceof Error ? error.message : String(error)}` }
  }

  // 模型**不能**把凭据带回来。
  if (isPureCredential(revised.body)) {
    return { ...baseline, degraded: 'revise-returned-credential: kept the original body' }
  }

  // 修正后的正文不该比原文长太多——那说明模型在"扩写"，
  // 与"更精炼"的目标相反。允许 10% 的余量（规范化会引入少量标点）。
  const originalLength = input.body.length
  if (revised.body.length > originalLength * 1.1 + 40) {
    return { ...baseline, degraded: 'revise-expanded: kept the original body' }
  }

  return {
    body: revised.body,
    // facets 取并集：模型的建议 + 原有标注，都不丢。
    facets: [...new Set([...input.facets, ...revised.facets])].sort(),
    shape: {
      length: revised.length,
      structure: revised.structure,
      tokens: classifyShape(revised.body).tokens,
    },
    revised: true,
  }
}

/**
 * 把档位打包成可直接进索引/审计的字段。
 *
 * @param {{ length: string, structure: string, tokens: number }} shape
 * @returns {{ length_tier: string, structure_tier: string, body_tokens: number }}
 */
export function shapeFields(shape) {
  return {
    length_tier: shape.length,
    structure_tier: shape.structure,
    body_tokens: shape.tokens,
  }
}

/**
 * 修正失败的降级码（进审计，便于统计"模型修正的失败率"）。
 */
export const REVISE_GATE_CODE = GATE_CODES.ACCEPTED

/**
 * 造一个"修正能力不可用"的错误（供前端在需要显式报错时用）。
 * @returns {import('../contract/errors.js').MemoryError}
 */
export function reviseUnavailable() {
  return memoryError(ERR.STORAGE_UNAVAILABLE, 'the write-revision model is not available')
}
