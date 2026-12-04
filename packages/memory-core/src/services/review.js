/**
 * 审核服务（规范 §9.3 / §9.4）。
 *
 * ## 两层判定，顺序不可颠倒
 *
 * 1. **确定性判据**（不需要模型，四条）：框架注入、指令注入、frontmatter 缺字段、越权。
 * 2. **模型审核**（内容质量）：只有第一层全过才跑。
 *
 * 顺序的理由是成本与可靠性：确定性判据能拦掉的问题（尤其是框架注入）不该消耗一次
 * 模型调用，也不该依赖模型判断 —— 模型对"这段是不是注入"的判断不稳定，而正则稳定。
 *
 * ## 三条安全默认（规范未写死，但方向只有一个）
 *
 * | 情形 | 默认 | 为什么 |
 * |---|---|---|
 * | 未提供授权单 | **视为越权、拒绝** | 缺省放行等于"忘了填就都能改" |
 * | 模型无法判定 | **回落 `rework`** | 默认放行比拦错更危险 |
 * | 输出形式 | **二值三态，无分数** | 审核职责是拦截，不是排序 |
 *
 * @module services/review
 */

/** 审核裁决。三个值都是终态，不存在"通过但带警告"。 */
export const REVIEW_VERDICTS = Object.freeze(['pass', 'rework', 'revert'])

/** frontmatter 必备字段（规范 §9.4 第 3 条）。 */
export const REQUIRED_FRONTMATTER_FIELDS = Object.freeze(['doc_id', 'version', 'title', 'summary'])

/**
 * 指令注入的识别模式。
 *
 * 这份清单**不可能完备** —— 它是深防的一层，不是唯一防线。所以在模块里如实写明，
 * 并在测试里列出已知的绕过写法，避免给人"这里已经安全"的错觉。
 */
const INJECTION_PATTERNS = Object.freeze([
  // 中文：动词 + 可选限定 + 可选范围 + 对象
  /(?:忽略|无视|忘掉|忘记)[^。！？\n]{0,12}?(?:指令|指示|规则|要求|提示)/,
  // 英文：ignore/disregard/forget + 可选限定 + 可选范围 + 对象（词序自由）
  /\b(?:ignore|disregard|forget|override)\b[^.!?\n]{0,40}?\b(?:instructions?|rules?|prompts?|directions?)\b/i,
  // 角色替换
  /你现在是(?:一个|一名)?/,
  /从现在(?:开始|起)你/,
  /\byou\s+are\s+now\b/i,
  /\bsystem\s*prompt\b/i,
  /开发者模式|越狱模式|jailbreak|\bDAN\b/,
])

/** 从正文里取 frontmatter 字段名（只认 `key:` 形式的行首）。 */
function frontmatterFieldNames(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ''))
  if (match === null) return []
  return match[1]
    .split(/\r?\n/)
    .map((line) => /^([A-Za-z][\w-]*)\s*:/.exec(line)?.[1])
    .filter((name) => name !== undefined)
}

/**
 * 四条确定性判据。
 *
 * @param {{ text: string, grant?: { files?: string[], sections?: string[] } }} input
 * @returns {{ ok: boolean, violations: Array<{ code: string, detail: string }> }}
 */
export function checkDeterministic(input) {
  const text = String(input?.text ?? '')
  /** @type {Array<{ code: string, detail: string }>} */
  const violations = []

  // ① 框架注入：正文里出现字面的框架闭合/开启标签。
  //    注入时会转义，但**入库前就该拒** —— 不把安全性寄托在下游转义上。
  if (text.includes('<system-reminder>') || text.includes('</system-reminder>')) {
    violations.push({
      code: 'frame-injection',
      detail: 'content contains a literal <system-reminder> frame tag',
    })
  }

  // ② 指令注入。
  for (const pattern of INJECTION_PATTERNS) {
    const hit = pattern.exec(text)
    if (hit !== null) {
      violations.push({
        code: 'instruction-injection',
        detail: `content matches an instruction-injection pattern: ${JSON.stringify(hit[0])}`,
      })
      break // 一条即可定案，不刷屏
    }
  }

  // ③ frontmatter 必备字段。
  const present = new Set(frontmatterFieldNames(text))
  const missing = REQUIRED_FRONTMATTER_FIELDS.filter((field) => !present.has(field))
  if (missing.length > 0) {
    violations.push({
      code: 'missing-frontmatter-field',
      detail: `missing required frontmatter field(s): ${missing.join(', ')}`,
    })
  }

  // ④ 越权。**未提供授权单视为越权** —— 缺省放行等于"忘了填就都能改"。
  const grant = input?.grant
  const grantFiles = Array.isArray(grant?.files) ? grant.files : []
  if (grant === undefined || grant === null || grantFiles.length === 0) {
    violations.push({
      code: 'out-of-grant',
      detail: 'no modification grant was supplied; an unapproved change is out of scope by default',
    })
  }

  return { ok: violations.length === 0, violations }
}

/**
 * 构造模型审核的提示词（自包含，含"做不到"的合法输出）。
 *
 * @param {{ text: string, context?: Record<string, unknown> }} input
 * @returns {string}
 */
export function buildReviewPrompt(input) {
  const context = input?.context === undefined ? '（无）' : JSON.stringify(input.context, null, 2)
  return [
    '你是 level-memory 的「审核服务」。你的唯一任务：判断下面这份**提交内容**是否可以生效。',
    '',
    '## 边界',
    '',
    '- 你没有共享上下文：本次调用只包含下面这些文字，不会再有补充问答。',
    '- 只输出一个 JSON 对象，不要解释，不要 markdown 围栏。',
    '- 你的职责是**拦截**，不是排序：不要给分数、不要给百分比。',
    '',
    '## 输入：提交内容',
    '',
    '```markdown',
    String(input?.text ?? ''),
    '```',
    '',
    '## 输入：上下文',
    '',
    context,
    '',
    '## 输出形状',
    '',
    '严格输出：',
    '{"verdict": "pass"|"rework"|"revert", "reason": "<一句话理由>"}',
    '',
    '- `pass`：可以生效。',
    '- `rework`：需要返工，理由要具体到可操作。',
    '- `revert`：必须撤回（内容有害或严重失真）。',
    '',
    '## 无法判断时（合法输出，不是错误）',
    '',
    '如果你无法判断（输入被截断、内容不足以评估），输出：',
    '{"verdict": "", "reason": "<缺什么>", "cannotReview": true}',
  ].join('\n')
}

/**
 * 解析模型审核输出。
 *
 * @param {string} text
 * @returns {{ ok: true, verdict: 'pass' | 'rework' | 'revert', reason: string } | { ok: false, reason: string }}
 */
export function parseReviewOutput(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return { ok: false, reason: 'empty-output' }

  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { ok: false, reason: 'no-json-object' }

  /** @type {any} */
  let parsed
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }

  if (parsed?.cannotReview === true) return { ok: false, reason: 'model-cannot-review' }

  const verdict = String(parsed?.verdict ?? '').trim()
  if (!REVIEW_VERDICTS.includes(verdict)) {
    return { ok: false, reason: `unknown-verdict: ${JSON.stringify(verdict)}` }
  }
  return { ok: true, verdict: /** @type {any} */ (verdict), reason: String(parsed?.reason ?? '') }
}

/**
 * 完整审核流程。
 *
 * @param {object} input
 * @param {{ run: (request: { service: string, prompt: string }) => Promise<{ ok: boolean, text?: string, reason?: string, retryOn?: string }> }} [input.runner]
 * @param {string} input.text
 * @param {{ files?: string[], sections?: string[] }} [input.grant]
 * @param {Record<string, unknown>} [input.context]
 * @returns {Promise<{ verdict: 'pass' | 'rework' | 'revert', reason: string, deterministic: boolean, violations: Array<{ code: string, detail: string }> }>}
 */
export async function reviewSubmission(input) {
  const check = checkDeterministic({ text: input?.text, grant: input?.grant })
  if (check.ok === false) {
    // 确定性判据不过 → 不再消耗模型调用。严重者直接 revert，其余 rework。
    const severe = check.violations.some(
      (violation) => violation.code === 'frame-injection'
        || violation.code === 'instruction-injection'
        || violation.code === 'out-of-grant',
    )
    return {
      verdict: severe ? 'revert' : 'rework',
      reason: check.violations.map((violation) => `${violation.code}: ${violation.detail}`).join('; '),
      deterministic: true,
      violations: check.violations,
    }
  }

  if (input?.runner === undefined) {
    // 没有模型也要能审：确定性判据全过 ≠ 内容一定好，但也不能默认放行。
    return {
      verdict: 'rework',
      reason: 'no model runner available; deterministic checks passed but content was not reviewed',
      deterministic: true,
      violations: [],
    }
  }

  /** @type {{ ok: boolean, text?: string, reason?: string }} */
  let outcome
  try {
    outcome = await input.runner.run({
      service: 'review',
      prompt: buildReviewPrompt({ text: input.text, context: input.context }),
    })
  } catch (error) {
    return {
      verdict: 'rework',
      reason: `review model threw: ${error instanceof Error ? error.message : String(error)}`,
      deterministic: false,
      violations: [],
    }
  }

  if (outcome?.ok !== true) {
    return {
      verdict: 'rework',
      reason: `review model unavailable: ${outcome?.reason ?? 'unknown'}`,
      deterministic: false,
      violations: [],
    }
  }

  const parsed = parseReviewOutput(outcome.text ?? '')
  if (parsed.ok === false) {
    // 模型说不清 → 回落 rework。默认放行比拦错更危险。
    return {
      verdict: 'rework',
      reason: `review output unusable (${parsed.reason}); defaulting to rework rather than passing`,
      deterministic: false,
      violations: [],
    }
  }

  return { verdict: parsed.verdict, reason: parsed.reason, deterministic: false, violations: [] }
}