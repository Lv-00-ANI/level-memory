/**
 * 内容消毒 —— 进入记忆库之前的两道处理。
 *
 * ## 两道处理解决的问题完全不同
 *
 * ### 1. 剥掉我们自己的输出（自反馈）
 *
 * DSH 会把所有插件注册的 `context` 拼成**一份**运行时快照，作为一条
 * `user/message` 追加进会话。我们的 `memory-digest` / `memory-state` /
 * `memory-slot` 都在里面，内容就是已经存进库的记忆。
 *
 * 如果把整份快照喂给抽取器，等于让自己读自己的输出：
 *
 *   - 模型判断正确 → 把同样的文本再抽一遍（内容寻址能去重，但模型调用已花掉）
 *   - 模型判断出错 → 生成改写过的重复记忆，越滚越多
 *
 * **但不能整条丢弃**：同一份快照里也有别的插件注入的内容（AGENTS.md、
 * 工作目录、沙箱策略），那些可能有值得记的项目约定。
 *
 * 所以做法是**精确剥离**：`source.sections` 里有每段的 `name` 与 `text`，
 * 我们把自己那几段的 `text` 从快照正文里减掉，剩下的照常收录。
 *
 * ### 2. 脱敏（避免把凭据写成记忆）
 *
 * 记忆会被注入 prompt、落进 sqlite、可能进审计日志、可能被导出。一旦
 * 里面有一条 API key，它就沿着这条链散开了。
 *
 * 而"会话里出现过 key"是**常态**：用户贴一段配置、命令输出里有
 * `Authorization: Bearer ...`、`.env` 被读出来。
 *
 * 所以写入前过滤掉形如凭据的片段，并把**纯凭据消息整条跳过**——那种消息
 * 除了密钥没有任何信息量。
 *
 * ## 为什么是"过滤"而不是"拒绝整条"
 *
 * 一条有价值的记忆里可能夹着一个 key（"用 sk-xxx 调这个接口，注意它
 * 30 秒过期"）。整条拒绝会丢掉那条真正有用的约束。替换成
 * `[已过滤:api-key]` 既保留结构，又不泄露。
 *
 * @module
 */

/** 各类凭据的过滤规则。顺序即匹配顺序：更具体的在前。 */
export const SECRET_PATTERNS = Object.freeze([
  // PEM 私钥块（可能跨多行）。
  {
    label: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
  },
  // JWT：三段 base64url，以 eyJ 开头（JSON header）。
  { label: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu },
  // 常见厂商前缀的密钥。
  { label: 'api-key', re: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/gu },
  { label: 'api-key', re: /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}\b/gu },
  { label: 'api-key', re: /\bAKIA[0-9A-Z]{16}\b/gu },
  { label: 'api-key', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/gu },
  // `Authorization: Bearer <token>` / `token=...`
  {
    label: 'bearer',
    re: /\b(?:authorization\s*[:=]\s*)?bearer\s+[A-Za-z0-9._~+/-]{16,}=*/giu,
  },
  // 赋值形态：password=、api_key=、secret: 等。
  {
    label: 'credential-assignment',
    re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*["']?[^\s"',;]{8,}["']?/giu,
  },
  // 中国大陆身份证（18 位）与手机号（11 位）。
  { label: 'id-card', re: /\b\d{17}[0-9Xx]\b/gu },
  { label: 'phone', re: /\b1[3-9]\d{9}\b/gu },
  // 通用长十六进制/长随机串（32 位以上）：哈希、密钥、session token。
  // 放在最后，避免抢先匹配上面更具体的形态。
  { label: 'long-secret', re: /\b[0-9a-f]{32,}\b/giu },
  { label: 'long-secret', re: /\b[A-Za-z0-9+/]{40,}={0,2}\b/gu },
])

/** 单条记忆正文的上限（字符）。用于"纯凭据"判定的参照。 */
const PURE_CREDENTIAL_MAX_CHARS = 120

/**
 * 过滤一段文本里的凭据。
 *
 * @param {string} text
 * @returns {{ text: string, hits: string[] }} `hits` 是被替换掉的类别（去重、保序）。
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return { text: '', hits: [] }
  /** @type {string[]} */
  const hits = []
  let output = text
  for (const pattern of SECRET_PATTERNS) {
    // 每次用新的正则实例：带 `g` 的正则是有状态的（`lastIndex`），
    // 复用会让第二次 `replace` 从上次停下的位置继续，静默漏掉前半段。
    const re = new RegExp(pattern.re.source, pattern.re.flags)
    if (!re.test(output)) continue
    const re2 = new RegExp(pattern.re.source, pattern.re.flags)
    output = output.replace(re2, `[已过滤:${pattern.label}]`)
    if (!hits.includes(pattern.label)) hits.push(pattern.label)
  }
  return { text: output, hits }
}

/**
 * 判断一段文本是否**除了凭据之外没有别的内容**。
 *
 * 这类消息不值得写入：它的全部信息就是一个密钥，而密钥不该进记忆库。
 *
 * 判定方式：过滤后剩下的字符（去掉空白与占位符）太少，说明原文基本只有
 * 凭据。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isPureCredential(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > PURE_CREDENTIAL_MAX_CHARS) return false
  const { text: redacted, hits } = redactSecrets(trimmed)
  if (hits.length === 0) return false
  // 去掉占位符与空白后还剩多少真实内容。
  const residue = redacted
    .replace(/\[已过滤:[a-z-]+\]/gu, '')
    .replace(/[\s\p{P}\p{S}]/gu, '')
  return residue.length <= 4
}

/**
 * 在一份快照的分段列表里找我们自己的段。
 *
 * @param {unknown} sections `renderContextSections()` 的产物：`[{ name, text }]`。
 * @param {readonly string[]} ownNames 我们注册的贡献名。
 * @returns {{ name: string, text: string } | null}
 */
export function findOwnSection(sections, ownNames) {
  if (!Array.isArray(sections)) return null
  const own = new Set(ownNames)
  for (const section of sections) {
    if (section === null || typeof section !== 'object') continue
    const node = /** @type {{ name?: unknown, text?: unknown }} */ (section)
    if (typeof node.name !== 'string' || !own.has(node.name)) continue
    if (typeof node.text !== 'string') continue
    return { name: node.name, text: node.text }
  }
  return null
}

/**
 * 从一份快照里剥掉我们自己的段，返回剩余正文。
 *
 * 为什么要精确剥离而不是整条丢弃：同一份快照里可能有别的插件注入的项目
 * 约定（AGENTS.md 之类），那是**值得记**的内容。整条丢弃等于因为我们自己
 * 也在里面，就把别人的内容一起扔了。
 *
 * @param {unknown} sections
 * @param {readonly string[]} ownNames
 * @param {string} snapshotText 快照正文（`joinContextSections` 的产物）。
 * @returns {{ text: string, stripped: string[] }} `stripped` 是被剥掉的段名。
 */
export function stripOwnSections(sections, ownNames, snapshotText) {
  if (typeof snapshotText !== 'string' || snapshotText.length === 0) {
    return { text: '', stripped: [] }
  }
  if (!Array.isArray(sections)) return { text: snapshotText, stripped: [] }

  const own = new Set(ownNames)
  /** @type {string[]} */
  const stripped = []
  let output = snapshotText
  for (const section of sections) {
    if (section === null || typeof section !== 'object') continue
    const node = /** @type {{ name?: unknown, text?: unknown }} */ (section)
    if (typeof node.name !== 'string' || !own.has(node.name)) continue
    if (typeof node.text !== 'string' || node.text.length === 0) continue
    stripped.push(node.name)
    // 直接做子串删除：`joinContextSections` 用的是 `\n\n` 连接原文，
    // 所以原文片段在快照里是逐字出现的。
    output = output.split(node.text).join('')
  }
  // 清理因删除产生的多余空行。
  output = output.replace(/\n{3,}/gu, '\n\n').trim()
  return { text: output, stripped }
}
