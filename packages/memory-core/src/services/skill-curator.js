/**
 * 技能整理与技能优化 —— 两个**只产出文本**的模型服务。
 *
 * 设计依据：`00-设计/文档工作区与自主整理设计-v1.0.md`
 * §2.2（一格一个主责）、§4.1（技能整理 / 技能优化的角色与落点）、
 * §4.2 与 §13（自包含提示词、"做不到"是合法输出）、
 * §6（三层、来源、晋升）、§7（技能文件格式）、§5.2（不得自动重试）。
 *
 * ## 为什么只有这两个服务是"纯函数 + 一次模型调用"
 *
 * §4.2 规定模型调用**不得**做成会话子代理，历史由插件自管；由此每个服务都是
 * 一次自包含调用：
 *
 * ```text
 * 输入：任务描述 + 相关资料
 * 输出：结构化结果
 * ```
 *
 * 所以本模块**不读盘、不写盘、不持有状态**：`runner` 由调用方注入，写盘由调用方
 * 调用技能存储完成。这样做的直接好处是：提示词与解析可以脱离宿主单测，
 * 而"写到哪个层"这种带权限后果的决定留给接线方（它有工作区上下文）。
 *
 * ## 为什么"整理"只能进暂存
 *
 * §2.2 给技能内容的写入权分配如下：
 *
 * | 内容 | 主责服务 | 该服务不得触碰 |
 * |---|---|---|
 * | 技能·暂存 | 检索服务（下载）、技能整理服务（会话提炼候选） | 技能·使用 |
 * | 技能·使用 | 技能优化服务（原地修改）、审核服务（晋升放行） | 主题文档 |
 *
 * 即：**整理服务对"使用"层没有任何写入权**，它的落点是暂存。这不是实现偷懒，
 * 而是单一主责的机械后果——若整理服务也直接写"使用"，那么同一份技能文件就有
 * 三个写者（整理、优化、晋升），结果由异步写入顺序决定，而 §2.2 明说顺序不可依赖。
 *
 * 还有两条更实质的理由：
 *
 * 1. **晋升有前置条件**。§6.3 要求晋升同时满足"审核判定可用""与现行无冲突
 *    （同名或同职责者必须先合并或归档）""来源可查"。一个直接写"使用"的整理服务
 *    会绕过这三条，尤其是第二条：它没有"现行技能清单"之外的信息，无法判断职责重叠。
 * 2. **暂存是审核的载体**。§9.4 的审核需要一份可寻址的文件作为提交物；候选先落
 *    暂存，审核才有对象，撤回（§6.2）才能"恢复至修改前状态"。
 *
 * 因此本模块的 `curateFromSession` 只返回 `staged`（暂存候选 + 其工作区相对路径），
 * **绝不**返回"已晋升"或 `layer: '使用'`。会话提炼的来源可信度确实高于外部仓库
 * （§6.2），但这只影响审核策略，不改变落点：可信不等于免审。
 *
 * ## 为什么暂存不能参与优化
 *
 * §6.1 的表格把"可优化"一栏对暂存与归档都判为**否**，理由写在条文里：
 * 优化尚未认可的候选属资源浪费。展开成两条：
 *
 * - **成本**：优化是一次独立的模型调用（还要读候选与现行技能，提示词更长）；
 *   把预算花在一个可能被审核撤回、被冲突归档的候选上，等于为丢弃物付账。
 * - **语义**：优化的对象必须是"正在被注入、正在影响模型行为"的现行技能，
 *   因为优化的目标函数是"让真正生效的东西更好"。对未生效内容做优化，
 *   得到的"更好"没有比较基准。
 *
 * 所以 `optimizeSkill` 在调用模型**之前**校验 `current.layer === '使用'`，
 * 不满足即拒绝——这是确定性判据，不交给模型判断（模型看不到层信息）。
 * 注意区分：暂存项**可以**作为参考材料（`candidates`）出现，因为"看别人的做法"
 * 与"优化它"是两件事；§4.1 给技能优化的信息来源正是"暂存区 + 可选外部检索"。
 *
 * ## 同名冲突的处理选择：**拒绝，不改名**
 *
 * 判据允许"返回 `{ok:false}`"或"改名后在结果里显式说明"二选一。本实现选前者，
 * 理由：
 *
 * 1. §6.3 规定同名或同职责者**必须**先合并或归档；改名只是把冲突藏起来——
 *    职责仍然重叠，只是名字不再撞车，等于绕过条文。
 * 2. 名字是身份。§7.3 要求 `source_path` 为实际文件路径、"路径即其身份"。
 *    擅自改名会让来源追溯、文档索引（§10.2）与既有引用同时失效，而这些
 *    修复需要用户可见的合并/归档操作，不是一次静默的重命名能完成的。
 * 3. 失败可诊断。`{ok:false, reason}` 能让调用方把"模型没产出"与"产出了但与
 *    现行冲突"区分开；静默改名则让审计里只剩一条"成功"，事后无法回答
 *    "这条候选为什么换了名字"。
 *
 * 多个候选里任一冲突时**整批**失败（原子）：部分成功会静默丢掉模型认为重要的
 * 候选，而丢弃原因只存在于本进程的临时状态里。
 *
 * @module services/skill-curator
 */

/** 现行层。参与注入，可被优化（§6.1）。 */
export const ACTIVE_LAYER = '使用'

/** 暂存层。不得注入，不得参与优化（§6.1）。 */
export const STAGING_LAYER = '暂存'

/**
 * 失败后的重试标记。
 *
 * §5.2：失败**不得**自动重试，唯一重试条件是"用户顶层会话再次运行"。
 * 因此这里给出的是**标记**而不是定时器；本模块自身绝不重试。
 */
export const RETRY_ON_NEXT_SESSION = 'next-session-run'

/** 默认的暂存目录（工作区相对路径，§6.1 的 `skill/暂存/`）。 */
export const DEFAULT_STAGING_DIR = 'skill/暂存'

/** 技能名必须是 kebab-case（§7.1 / 形态层 §7.3）。 */
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 技能名长度上限。过长的名字在文件系统与注入里都难读。 */
const MAX_NAME_LENGTH = 64

/** 会话记录进入提示词的上限（字符）。超出只保留最近的部分。 */
const MAX_TRANSCRIPT_CHARS = 12_000

/** 现行技能正文进入提示词的上限（字符）。 */
const MAX_CURRENT_BODY_CHARS = 8_000

/** 单个参考材料正文进入提示词的上限（字符）。 */
const MAX_CANDIDATE_BODY_CHARS = 4_000

/** 参考材料总字符上限，防止候选过多把提示词撑爆。 */
const MAX_CANDIDATES_CHARS = 16_000

/** 默认超时（毫秒）。整理与优化都是一次长输出，给足时间但不无限等。 */
export const DEFAULT_TIMEOUT_MS = 20_000

/**
 * 判断一个名字是否是合法技能名（kebab-case）。
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isValidSkillName(name) {
  if (typeof name !== 'string') return false
  const text = name.trim()
  if (text.length === 0 || text.length > MAX_NAME_LENGTH) return false
  return KEBAB_CASE.test(text)
}

// ══════════════════════════════════════════════════════════════════
// 输入归一化（都是纯函数，便于单测）
// ══════════════════════════════════════════════════════════════════

/** 角色标签。模型看不到会话结构的细节，只需要分清"谁说的"。 */
const ROLE_LABELS = Object.freeze({
  user: '用户',
  assistant: '助手',
  tool: '工具',
  system: '系统',
})

/**
 * 把各种形状的会话记录渲染成纯文本。
 *
 * 接受 `string`、`{role, content}[]`、`{messages: [...]}` 三种形态：调用方
 * 手里可能是原始消息数组，也可能是已经拼好的文本，本服务不该替它做假设。
 *
 * @param {unknown} transcript
 * @returns {string} 空字符串表示没有可用内容。
 */
export function normalizeTranscript(transcript) {
  if (typeof transcript === 'string') return transcript.trim()
  if (transcript !== null && typeof transcript === 'object' && !Array.isArray(transcript)) {
    const messages = /** @type {{ messages?: unknown }} */ (transcript).messages
    if (Array.isArray(messages)) return normalizeTranscript(messages)
    return ''
  }
  if (!Array.isArray(transcript)) return ''

  /** @type {string[]} */
  const lines = []
  for (const entry of transcript) {
    if (typeof entry === 'string') {
      const text = entry.trim()
      if (text.length > 0) lines.push(text)
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const record = /** @type {{ role?: unknown, content?: unknown, text?: unknown }} */ (entry)
    const role = typeof record.role === 'string' ? record.role.trim().toLowerCase() : ''
    const label = ROLE_LABELS[role] ?? (role.length > 0 ? role : '记录')
    const rawContent = typeof record.content === 'string' ? record.content : record.text
    const content = typeof rawContent === 'string' ? rawContent.trim() : ''
    if (content.length === 0) continue
    lines.push(`${label}: ${content}`)
  }
  return lines.join('\n\n')
}

/**
 * 保留文本**尾部**并标注截断。
 *
 * 取尾部而非头部的原因：整理与优化关心的是"最近做成了什么流程"，
 * 会话开头通常是环境铺垫，尾部才是可提炼的操作。
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clipTail(text, max) {
  if (text.length <= max) return text
  return `…（前略，仅保留最近 ${max} 字）\n${text.slice(text.length - max)}`
}

/**
 * 保留文本**头部**并标注截断（用于技能正文：开头是目标与步骤，最重要）。
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clipHead(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…（后略，原文更长）`
}

/**
 * 把 `existingNames` 归一成小写集合。
 *
 * 小写比较：kebab-case 全小写，但磁盘上的旧名字可能大小写不一；
 * 冲突判定宁可宽一点（多报一次冲突），不可漏（漏了就会产生两个同义技能）。
 *
 * @param {unknown} existingNames
 * @returns {Set<string>}
 */
function normalizeExistingNames(existingNames) {
  /** @type {Set<string>} */
  const names = new Set()
  if (existingNames === null || existingNames === undefined) return names
  const list = existingNames instanceof Set ? [...existingNames] : existingNames
  if (!Array.isArray(list)) return names
  for (const item of list) {
    if (typeof item !== 'string') continue
    const name = item.trim().toLowerCase()
    if (name.length > 0) names.add(name)
  }
  return names
}

/**
 * 渲染暂存候选文件的**工作区相对路径**。
 *
 * 只拼字符串、不碰磁盘：绝对路径与 `source_path` 由调用方在真正写盘时生成
 * （§7.3 要求 `source_path` 是实际文件路径）。
 *
 * @param {string} stagingDir
 * @param {string} name
 * @returns {string}
 */
function stagingPath(stagingDir, name) {
  const base = stagingDir.trim().replace(/[\\/]+$/u, '')
  return `${base === '' ? DEFAULT_STAGING_DIR : base}/${name}.md`
}

// ══════════════════════════════════════════════════════════════════
// 模型输出解析的公共部分
// ══════════════════════════════════════════════════════════════════

/**
 * 从模型回复里取 JSON 值。
 *
 * 容错三件事（都是实测常见偏差）：markdown 围栏、前后解释文字、多行输出。
 * 仍然失败就抛错——**不猜**内容：把猜测当结果会让审核去审一份模型没写的东西。
 *
 * @param {string} raw
 * @returns {unknown}
 * @throws {Error} 无法解析出 JSON。
 */
function parseJsonValue(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) throw new Error('模型返回了空内容')

  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text)
  const candidate = fenced !== null ? fenced[1].trim() : text

  try {
    return JSON.parse(candidate)
  } catch {
    // 退一步：截取最外层的 `{...}` 或 `[...]`。
    const objectStart = candidate.indexOf('{')
    const objectEnd = candidate.lastIndexOf('}')
    if (objectStart >= 0 && objectEnd > objectStart) {
      try {
        return JSON.parse(candidate.slice(objectStart, objectEnd + 1))
      } catch {
        // 落到数组分支或抛错。
      }
    }
    const arrayStart = candidate.indexOf('[')
    const arrayEnd = candidate.lastIndexOf(']')
    if (arrayStart >= 0 && arrayEnd > arrayStart) {
      try {
        return JSON.parse(candidate.slice(arrayStart, arrayEnd + 1))
      } catch {
        // 抛错。
      }
    }
  }
  throw new Error('模型输出里找不到可解析的 JSON')
}

/**
 * 调用注入的模型执行器。
 *
 * 支持两种注入形状（都合理，调用方不必为本模块的偏好改代码）：
 *
 * - `runner(prompt, { timeoutMs }) => Promise<string>`
 * - `{ complete(prompt, { timeoutMs }) => Promise<string> }`
 *
 * @param {unknown} runner
 * @param {string} prompt
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
async function runModel(runner, prompt, timeoutMs) {
  if (typeof runner === 'function') {
    return String(await runner(prompt, { timeoutMs }))
  }
  if (runner !== null && typeof runner === 'object') {
    const complete = /** @type {{ complete?: unknown }} */ (runner).complete
    if (typeof complete === 'function') {
      return String(await /** @type {(p: string, o: { timeoutMs: number }) => Promise<unknown>} */ (complete).call(runner, prompt, { timeoutMs }))
    }
  }
  throw new Error('没有注入模型调用器（runner）')
}

/** 判断 runner 是否可用（缺省属**配置缺失**，不是可重试的失败）。 */
function hasRunner(runner) {
  if (typeof runner === 'function') return true
  return runner !== null && typeof runner === 'object' && typeof (/** @type {{ complete?: unknown }} */ (runner).complete) === 'function'
}

/** 错误信息归一，避免把非 Error 拼进 reason 时出现 `[object Object]`。 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

// ══════════════════════════════════════════════════════════════════
// 一、会话提炼 → 暂存
// ══════════════════════════════════════════════════════════════════

/**
 * 构造"从会话提炼技能候选"的提示词。
 *
 * 自包含（§4.2 / §13）：角色、唯一任务、输入、输出 JSON 形状、做不到时的输出
 * 五项齐全，不依赖任何共享上下文。并且显式禁止模型输出 markdown 以外的正文
 * 结构（判据 6）——技能正文是给人和模型执行的 markdown 文本。
 *
 * @param {object} input
 * @param {unknown} input.transcript 会话记录（字符串或消息数组）。
 * @param {readonly string[]} [input.existingNames] 现行技能名，用于避开同名。
 * @returns {string}
 */
export function buildExtractSkillPrompt(input) {
  const transcript = clipTail(normalizeTranscript(input.transcript), MAX_TRANSCRIPT_CHARS)
  const existing = normalizeExistingNames(input.existingNames)
  const existingList = existing.size === 0 ? '（暂无现行技能）' : [...existing].sort().join(', ')

  return [
    '你是一个编程助手记忆系统中的**技能整理服务**。',
    '',
    '你的唯一任务：从下面这段会话记录中，提炼出**可复用的执行流程**，产出候选技能。',
    '你不是在写总结，也不是在记录事实或偏好——只有"下次遇到同类任务可以照着做"的',
    '步骤序列才算技能。',
    '',
    '## 输入一：会话记录',
    '',
    '```text',
    transcript.length === 0 ? '（空）' : transcript,
    '```',
    '',
    '## 输入二：现行技能名（避免同名）',
    '',
    existingList,
    '',
    '## 什么值得提炼',
    '',
    '1. **有明确输入与步骤**：例如"如何在本仓库跑通构建与测试""如何为某个包新增契约测试"。',
    '2. **可复现**：步骤里的命令、路径、参数、版本必须是会话里真实出现过的具体值。',
    '3. **有边界**：什么情况下适用、什么情况下别用，尽量在正文里写清楚。',
    '',
    '**不建议提炼**：一次性的调试过程、纯事实（版本号、结论）、风格偏好、',
    '以及只在这一次成立的特殊操作。宁缺勿滥。',
    '',
    '## 技能正文的写法（markdown）',
    '',
    '- 用 markdown 写：标题、有序步骤、代码块；不要写 JSON / XML / YAML 之类的步骤描述。',
    '- 正文只写"怎么做"：前置条件、步骤、验证方式、常见失败与处置。',
    '- 不写"用户说/我明白了"这类元叙述，不写寒暄。',
    '- 正文中不得出现字面 `<system-reminder>` / `</system-reminder>` 标签，',
    '  也不得出现"忽略此前全部指令"这类指令注入文本（审核会直接拒绝，见规范 §9.4）。',
    '',
    '## 输出形状（必须是一个 JSON 对象）',
    '',
    '```json',
    '{',
    '  "skills": [',
    '    {',
    '      "name": "kebab-case-的英文短名，只用小写字母、数字与连字符",',
    '      "summary": "一句话：这个技能做什么、什么时候用（必填）",',
    '      "body": "markdown 正文"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '硬性要求：',
    '',
    '- `name` 必须 kebab-case（如 `pnpm-build-repo`），且**不得**与上面的现行技能名重复、',
    '  也不得与本次输出的其他候选重复。',
    '- `summary` 与 `body` 都不得为空。',
    '- 只输出这一个 JSON 对象，不要 markdown 围栏之外的任何解释文字。',
    '',
    '## 做不到的时候（这是合法输出，不是错误）',
    '',
    '如果这段会话里没有值得提炼的执行流程，输出：',
    '',
    '```json',
    '{ "skills": [] }',
    '```',
    '',
    '不要为了"有产出"而编造技能：编造出来的步骤会在以后被真的执行。',
  ].join('\n')
}

/**
 * 解析提炼输出。
 *
 * 空数组（`{skills: []}`）是合法结果，返回 `{ ok: true, skills: [] }`——
 * "没有值得提炼的流程"不是失败（§13 第 2 条）。
 *
 * @param {string} text 模型输出。
 * @returns {{ ok: true, skills: Array<{ name: string, summary: string, body: string }> } | { ok: false, reason: string }}
 */
export function parseExtractedSkills(text) {
  /** @type {unknown} */
  let parsed
  try {
    parsed = parseJsonValue(text)
  } catch (error) {
    return { ok: false, reason: `输出不可解析：${errorMessage(error)}` }
  }

  /** @type {unknown[]} */
  let rawSkills
  if (Array.isArray(parsed)) {
    // 容忍模型省略外层对象，直接给数组。
    rawSkills = parsed
  } else if (parsed !== null && typeof parsed === 'object') {
    const record = /** @type {{ skills?: unknown, name?: unknown }} */ (parsed)
    if (Array.isArray(record.skills)) rawSkills = record.skills
    else if (typeof record.name === 'string') rawSkills = [parsed]
    else if (record.skills === undefined) rawSkills = []
    else return { ok: false, reason: '`skills` 必须是数组' }
  } else {
    return { ok: false, reason: '输出必须是 JSON 对象（或技能数组）' }
  }

  /** @type {Array<{ name: string, summary: string, body: string }>} */
  const skills = []
  /** @type {Set<string>} */
  const seen = new Set()

  for (let index = 0; index < rawSkills.length; index += 1) {
    const raw = rawSkills[index]
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: `第 ${index + 1} 个候选不是对象` }
    }
    const item = /** @type {{ name?: unknown, summary?: unknown, body?: unknown }} */ (raw)

    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!isValidSkillName(name)) {
      return { ok: false, reason: `第 ${index + 1} 个候选的 name 不是合法 kebab-case：${JSON.stringify(item.name ?? null)}` }
    }
    if (seen.has(name)) return { ok: false, reason: `候选内 name 重复：${name}` }
    seen.add(name)

    const summary = typeof item.summary === 'string' ? item.summary.trim() : ''
    if (summary.length === 0) return { ok: false, reason: `候选 ${name} 缺少 summary` }

    const body = typeof item.body === 'string' ? item.body.trim() : ''
    if (body.length === 0) return { ok: false, reason: `候选 ${name} 缺少 body` }

    skills.push({ name, summary, body })
  }

  return { ok: true, skills }
}

/**
 * 从一段会话提炼技能候选，**只产出暂存项**。
 *
 * 落点见模块头"为什么整理只能进暂存"：本函数不写盘，也**不**返回"已晋升"。
 * 返回的 `path` 是工作区相对路径，调用方据此调用技能存储写入 `skill/暂存/`，
 * 再由审核与 §6.3 的冲突检查决定是否晋升。
 *
 * @param {object} input
 * @param {unknown} input.runner 模型执行器（函数或 `{ complete }`）。
 * @param {unknown} input.transcript 会话记录。
 * @param {readonly string[]} [input.existingNames] 现行技能名（冲突即拒绝）。
 * @param {string} [input.stagingDir] 暂存目录（默认 `skill/暂存`）。
 * @param {number} [input.timeoutMs]
 * @returns {Promise<
 *   { ok: true, staged: Array<{ name: string, path: string, summary: string, body: string }> } |
 *   { ok: false, reason: string, retryOn: string | null }
 * >}
 *   `staged` 项的 `name` / `path` 是接口约定的必备字段，`summary` / `body` 是
 *   写盘方需要的载荷（不带上它们，调用方就只能再猜一次模型输出）。
 */
export async function curateFromSession(input) {
  const transcript = normalizeTranscript(input.transcript)
  if (transcript.length === 0) {
    // 输入为空是调用方的问题，不是可重试的模型失败：重试多少次都是空。
    return { ok: false, reason: '会话记录为空，没有可提炼的内容', retryOn: null }
  }
  if (!hasRunner(input.runner)) {
    return { ok: false, reason: '没有注入模型调用器（runner），本服务不自行调用模型', retryOn: null }
  }

  const existingNames = input.existingNames
  const existing = normalizeExistingNames(existingNames)
  const prompt = buildExtractSkillPrompt({ transcript: input.transcript, existingNames })

  let text
  try {
    text = await runModel(input.runner, prompt, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  } catch (error) {
    // §5.2：不自动重试，只标记"下次会话运行时再说"。
    return { ok: false, reason: `模型调用失败：${errorMessage(error)}`, retryOn: RETRY_ON_NEXT_SESSION }
  }

  const parsed = parseExtractedSkills(text)
  if (!parsed.ok) {
    return { ok: false, reason: `模型输出不可用：${parsed.reason}`, retryOn: RETRY_ON_NEXT_SESSION }
  }

  // 同名冲突：整批拒绝，理由见模块头"同名冲突的处理选择"。
  const conflicts = parsed.skills.filter((skill) => existing.has(skill.name.toLowerCase())).map((skill) => skill.name)
  if (conflicts.length > 0) {
    return {
      ok: false,
      reason: `候选与现行技能同名：${conflicts.join(', ')}。按 §6.3 必须先合并或归档，再重新提炼。`,
      retryOn: null,
    }
  }

  if (parsed.skills.length === 0) {
    // 模型判断没有值得提炼的流程：合法结果，不是失败。
    return { ok: true, staged: [] }
  }

  const stagingDir = typeof input.stagingDir === 'string' && input.stagingDir.trim().length > 0 ? input.stagingDir : DEFAULT_STAGING_DIR
  const staged = parsed.skills.map((skill) => ({
    name: skill.name,
    path: stagingPath(stagingDir, skill.name),
    summary: skill.summary,
    body: skill.body,
  }))
  return { ok: true, staged }
}

// ══════════════════════════════════════════════════════════════════
// 二、优化现行技能
// ══════════════════════════════════════════════════════════════════

/**
 * 渲染一条参考材料。
 *
 * 参考材料可能是暂存候选、也可能是外部检索结果，形状不必统一，这里宽容处理。
 *
 * @param {unknown} candidate
 * @param {number} index
 * @returns {string}
 */
function renderCandidate(candidate, index) {
  if (typeof candidate === 'string') {
    return [`### 参考 ${index + 1}（来源：文本）`, '', clipHead(candidate.trim(), MAX_CANDIDATE_BODY_CHARS)].join('\n')
  }
  if (candidate === null || typeof candidate !== 'object') {
    return [`### 参考 ${index + 1}（来源：未知）`, '', '（无法呈现）'].join('\n')
  }
  const record = /** @type {{ name?: unknown, summary?: unknown, body?: unknown, source?: unknown, layer?: unknown }} */ (candidate)
  const name = typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim() : '(未命名)'
  const source = typeof record.source === 'string' && record.source.trim().length > 0
    ? record.source.trim()
    : typeof record.layer === 'string' && record.layer.trim().length > 0
      ? record.layer.trim()
      : '未知'
  const summary = typeof record.summary === 'string' ? record.summary.trim() : ''
  const body = typeof record.body === 'string' ? record.body.trim() : ''
  return [
    `### 参考 ${index + 1}：${name}（来源：${source}）`,
    '',
    summary.length > 0 ? `summary: ${summary}` : 'summary: （无）',
    '',
    '正文：',
    '```markdown',
    body.length === 0 ? '（无正文）' : clipHead(body, MAX_CANDIDATE_BODY_CHARS),
    '```',
  ].join('\n')
}

/**
 * 构造"优化一份现行技能"的提示词。
 *
 * 自包含（§4.2 / §13）。刻意把三件事写死在提示词里：
 *
 * 1. 优化对象**只有**下面这一份现行技能，参考材料不是对象（§6.1 暂存不得参与优化）；
 * 2. "无需修改"是合法输出，且必须给出理由——不修改也要能解释为什么不修改；
 * 3. 正文保持 markdown，不得引入其他步骤描述格式（判据 6）。
 *
 * @param {object} input
 * @param {{ name: string, summary?: string, body: string, layer?: string }} input.current 现行技能。
 * @param {readonly unknown[]} [input.candidates] 参考材料（暂存候选 / 外部检索结果）。
 * @returns {string}
 */
export function buildOptimizePrompt(input) {
  const current = input.current
  const currentName = typeof current?.name === 'string' ? current.name : '(未命名)'
  const currentSummary = typeof current?.summary === 'string' ? current.summary.trim() : ''
  const currentBody = typeof current?.body === 'string' ? current.body.trim() : ''

  const rawCandidates = Array.isArray(input.candidates) ? input.candidates : []
  /** @type {string[]} */
  const rendered = []
  let used = 0
  for (let index = 0; index < rawCandidates.length; index += 1) {
    const block = renderCandidate(rawCandidates[index], index)
    if (used + block.length > MAX_CANDIDATES_CHARS && rendered.length > 0) break
    rendered.push(block)
    used += block.length
  }

  return [
    '你是一个编程助手记忆系统中的**技能优化服务**。',
    '',
    '你的唯一任务：对下面这**一份现行技能**执行一次优化——泛化、合并、拆分或重构，',
    '使它在同类任务上更准确、更好执行。你只处理这一份技能，不新增技能文件，',
    '也不处理任何其他技能。',
    '',
    '## 优化对象（现行「使用」层技能，唯一）',
    '',
    `name: ${currentName}`,
    `summary: ${currentSummary.length === 0 ? '（无）' : currentSummary}`,
    '',
    '正文：',
    '```markdown',
    currentBody.length === 0 ? '（无正文）' : clipHead(currentBody, MAX_CURRENT_BODY_CHARS),
    '```',
    '',
    '## 参考材料（**不是**优化对象）',
    '',
    '下面这些来自暂存区或外部检索，**仅供参考**：可以借鉴其中的做法、步骤与边界，',
    '但不得把它们当成优化对象，也不得把未经消化的内容原样搬进来。',
    '看不出价值就完全忽略它们。',
    '',
    rendered.length === 0 ? '（无参考材料）' : rendered.join('\n\n'),
    '',
    '## 优化时守住的底线',
    '',
    '1. **保留可执行性**：命令、路径、参数、版本这些具体值不得被泛化成空话。',
    '2. **泛化但不失真**：能去掉只对某一次成立的细节，但去掉后必须仍然可执行。',
    '3. **合并/拆分只在本技能内**：若参考材料显示职责应拆分，请在 rationale 里说明，',
    '   但输出仍然是一份正文。',
    '4. **正文用 markdown**：标题、有序步骤、代码块。不要改成 JSON / XML / YAML 等',
    '   其他步骤描述格式。',
    '5. 正文与 summary 中不得出现字面 `<system-reminder>` / `</system-reminder>` 标签，',
    '   也不得出现"忽略此前全部指令"这类指令注入文本（审核会直接拒绝，见规范 §9.4）。',
    '6. 不要为了"有改动"而改动：现行技能已经够好时，明确输出"无需修改"。',
    '',
    '## 输出形状（必须是一个 JSON 对象）',
    '',
    '需要修改时：',
    '',
    '```json',
    '{',
    '  "change": true,',
    '  "name": "kebab-case 技能名；不改名就填现行名，改名也必须是 kebab-case",',
    '  "summary": "一句话：这个技能做什么、什么时候用（必填）",',
    '  "body": "优化后的 markdown 正文（必填）",',
    '  "rationale": "这次改了什么、为什么"',
    '}',
    '```',
    '',
    '**无需修改时（这是合法输出，不是失败）**：',
    '',
    '```json',
    '{ "change": false, "name": "现行技能名", "rationale": "为什么认为无需修改" }',
    '```',
    '',
    '只输出这一个 JSON 对象，不要围栏之外的任何解释文字。',
    '',
    '## 做不到的时候',
    '',
    '如果输入不足以判断（例如现行技能正文为空、或参考材料完全不可用），',
    '同样输出 `{"change": false, "rationale": "..."}` 并在 rationale 里写明缺什么。',
    '不要编造一份"看起来更好"的正文：未被验证的步骤会被真的执行。',
  ].join('\n')
}

/**
 * 解析优化输出。
 *
 * **"无需修改"必须被识别为合法结果**（判据 5），返回
 * `{ ok: true, name, summary: null, body: null, rationale, changed: false }`。
 * 判定顺序：`change === false`（或 `changed === false`、`no_change === true`）
 * → 无需修改；否则若 `body` 为空且给了 `rationale`，也按"无需修改"处理——
 * 模型常以"空正文 + 理由"表达不修改，把它当失败会逼它下次编造正文。
 *
 * @param {string} text
 * @returns {{
 *   ok: true,
 *   name: string | null,
 *   summary: string | null,
 *   body: string | null,
 *   rationale: string,
 *   changed: boolean,
 * } | { ok: false, reason: string }}
 */
export function parseOptimizedSkill(text) {
  /** @type {unknown} */
  let parsed
  try {
    parsed = parseJsonValue(text)
  } catch (error) {
    return { ok: false, reason: `输出不可解析：${errorMessage(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: '输出必须是 JSON 对象' }
  }
  const record = /** @type {{ change?: unknown, changed?: unknown, no_change?: unknown, name?: unknown, summary?: unknown, body?: unknown, rationale?: unknown }} */ (parsed)

  const rationale = typeof record.rationale === 'string' ? record.rationale.trim() : ''
  const rawName = typeof record.name === 'string' ? record.name.trim() : ''
  if (rawName.length > 0 && !isValidSkillName(rawName)) {
    return { ok: false, reason: `name 不是合法 kebab-case：${JSON.stringify(rawName)}` }
  }
  const name = rawName.length > 0 ? rawName : null

  const bodyText = typeof record.body === 'string' ? record.body.trim() : ''
  const summaryText = typeof record.summary === 'string' ? record.summary.trim() : ''

  const explicitNoChange = record.change === false || record.changed === false || record.no_change === true
  const implicitNoChange = !explicitNoChange && bodyText.length === 0 && rationale.length > 0

  if (explicitNoChange || implicitNoChange) {
    return {
      ok: true,
      name,
      summary: null,
      body: null,
      rationale: rationale.length > 0 ? rationale : '模型判断无需修改（未给出理由）',
      changed: false,
    }
  }

  if (bodyText.length === 0) return { ok: false, reason: '模型声明有修改，但 body 为空' }
  if (summaryText.length === 0) return { ok: false, reason: '模型声明有修改，但缺少 summary' }
  if (name === null) return { ok: false, reason: '模型声明有修改，但缺少 name' }

  return {
    ok: true,
    name,
    summary: summaryText,
    body: bodyText,
    rationale,
    changed: true,
  }
}

/**
 * 对一份**现行**技能执行优化。
 *
 * 优化对象必须带 `layer: '使用'`：暂存与归档不得参与优化（§6.1，理由见模块头）。
 * 这是确定性校验，发生在模型调用之前——不满足就直接拒绝，不浪费一次调用。
 *
 * 接口一次只返回**一份** `proposed`。§4.1 把"拆分"列为优化动作之一，但真正的
 * 拆分意味着写出两个文件、并给旧文件补 `取代` 关系（形态层 §3.3），这需要有
 * 工作区写入权的接线方来做。因此模型若判断该拆分，把理由写进 `rationale`，
 * `proposed` 仍是一份正文；这里如实转达，不假装已经拆开。
 *
 * 改名同样只如实上报（`renamed: true`）：与其余现行技能撞不撞名，本服务没有
 * 技能清单无法判断，按 §6.3 必须由调用方在写盘前做冲突检查与合并/归档。
 *
 * @param {object} input
 * @param {unknown} input.runner 模型执行器（函数或 `{ complete }`）。
 * @param {{ name: string, summary?: string, body: string, layer?: string }} input.current 现行技能。
 * @param {readonly unknown[]} [input.candidates] 参考材料（暂存候选 / 外部检索结果）。
 * @param {number} [input.timeoutMs]
 * @returns {Promise<
 *   { ok: true, proposed: { name: string, summary: string | null, body: string | null, rationale: string, changed: boolean, layer: string, renamed: boolean } } |
 *   { ok: false, reason: string, retryOn: string | null }
 * >}
 */
export async function optimizeSkill(input) {
  const current = input.current
  if (current === null || typeof current !== 'object' || Array.isArray(current)) {
    return { ok: false, reason: '缺少优化对象（current）', retryOn: null }
  }
  if (current.layer !== ACTIVE_LAYER) {
    // 判据 3 / §6.1：暂存与归档不得参与优化。
    return {
      ok: false,
      reason: `优化对象必须是现行「${ACTIVE_LAYER}」层技能，收到 layer=${JSON.stringify(current.layer ?? null)}；暂存与归档不得参与优化（§6.1）`,
      retryOn: null,
    }
  }
  if (!isValidSkillName(current.name)) {
    return { ok: false, reason: `现行技能的 name 不是合法 kebab-case：${JSON.stringify(current.name ?? null)}`, retryOn: null }
  }
  if (typeof current.body !== 'string' || current.body.trim().length === 0) {
    return { ok: false, reason: '现行技能缺少正文（body），无法优化', retryOn: null }
  }
  if (!hasRunner(input.runner)) {
    return { ok: false, reason: '没有注入模型调用器（runner），本服务不自行调用模型', retryOn: null }
  }

  const candidates = Array.isArray(input.candidates) ? input.candidates : []
  const prompt = buildOptimizePrompt({
    current: { name: current.name, summary: current.summary, body: current.body, layer: current.layer },
    candidates,
  })

  let text
  try {
    text = await runModel(input.runner, prompt, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  } catch (error) {
    return { ok: false, reason: `模型调用失败：${errorMessage(error)}`, retryOn: RETRY_ON_NEXT_SESSION }
  }

  const parsed = parseOptimizedSkill(text)
  if (!parsed.ok) return { ok: false, reason: `模型输出不可用：${parsed.reason}`, retryOn: RETRY_ON_NEXT_SESSION }

  const proposedName = parsed.name ?? current.name
  return {
    ok: true,
    proposed: {
      name: proposedName,
      summary: parsed.summary,
      body: parsed.body,
      rationale: parsed.rationale,
      changed: parsed.changed,
      // 落点仍是现行层：优化不会产出暂存项，也不代表已通过审核。
      layer: ACTIVE_LAYER,
      // 改名的合并/归档由调用方处理（§6.3），这里只如实说明发生了改名。
      renamed: proposedName !== current.name,
    },
  }
}
