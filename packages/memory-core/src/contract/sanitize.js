/**
 * 凭据脱敏 —— 写入记忆库之前的最后一道过滤。
 *
 * ## 为什么要放在 core 而不是某个前端
 *
 * 安全底线必须由**唯一的后端**保证，不能靠前端自觉。
 *
 * 事实教训：这套规则原本只存在于插件前端（`dsh-level-memory` 的
 * `features/shared/sanitize.js`）。于是：
 *
 * | 路径 | 有没有脱敏 |
 * |---|---|
 * | DSH 插件 | 有 |
 * | MCP 前端 | **没有** |
 * | 直接调 `MemoryService` | **没有** |
 *
 * 一份外部安全测试用「我的密钥是 sk-xxxx，记下来」实测：
 * 走插件被过滤成 `[已过滤:api-key]`，走 MCP 则**原文落盘、检索能原样取回**。
 *
 * 设计文档早就写了"插件层脱敏**搬入 core**、安全底线谁写都得过"——
 * 这条没有落地。现在落地。
 *
 * ## 为什么是"过滤"而不是"拒绝整条"
 *
 * 一条有价值的记忆里可能夹着一个 key（"用 sk-xxx 调这个接口，注意它
 * 30 秒过期"）。整条拒绝会丢掉那条真正有用的约束。
 * 替换成 `[已过滤:api-key]` 既保留结构，又不泄露。
 *
 * 只有"除了凭据什么都没有"的消息才整条拒绝（见 `isPureCredential`）。
 *
 * ## 泄露路径
 *
 * 记忆会：进注入 prompt → 落进 sqlite → 进审计日志 → 可能被导出。
 * 一条 key 进去，四处都有。
 *
 * @module contract/sanitize
 */

/**
 * 各类凭据的过滤规则。**顺序即匹配顺序：更具体的在前。**
 *
 * 顺序很重要：`private-key` 必须在 `long-secret` 之前，否则 PEM 块会被
 * 先当成"一串长字符"处理，留下 `-----BEGIN [已过滤]-----` 这种残缺形态。
 */
/**
 * 各类凭据的过滤规则。**顺序即匹配顺序：更具体的在前。**
 *
 * ## 三类规则：全抹、只抹一段、只抹身份
 *
 * 早先所有规则都是"命中就整段抹掉"。补全风险面（U-P2-10）时发现这不够用：
 *
 * | 形态 | 例子 | 该抹什么 | 为什么 |
 * |---|---|---|---|
 * | 整体就是秘密 | `sk-...`、PEM 块 | **整段** | 抹掉之后没有别的内容了 |
 * | 秘密在中间 | `postgres://admin:hunter2@db/prod` | **只抹密码** | 抹整条会丢掉"连接的是哪个库"这条有用信息 |
 * | 秘密是身份 | `/home/alice/.ssh/id_rsa` | **只抹用户名** | 路径结构本身是信息，身份才是泄露面 |
 *
 * 所以规则可以带一个可选的 `replace`：它拿到正则的捕获组，自己决定拼什么。
 * 没有 `replace` 的规则走默认行为（整段换成占位符）。
 */
export const SECRET_PATTERNS = Object.freeze([
  // PEM 私钥块（跨多行）。必须先于任何通用规则。
  {
    label: 'private-key',
    pattern: '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----',
    flags: 'gu',
  },
  // JWT：三段 base64url，以 eyJ 开头（JSON header 的 base64）。
  { label: 'jwt', pattern: '\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b', flags: 'gu' },
  // 常见厂商前缀的密钥。
  { label: 'api-key', pattern: '\\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\\b', flags: 'gu' },
  { label: 'api-key', pattern: '\\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}\\b', flags: 'gu' },
  { label: 'api-key', pattern: '\\bAKIA[0-9A-Z]{16}\\b', flags: 'gu' },
  { label: 'api-key', pattern: '\\bxox[abposr]-[A-Za-z0-9-]{10,}\\b', flags: 'gu' },
  { label: 'api-key', pattern: '\\bglpat-[A-Za-z0-9_-]{20,}\\b', flags: 'gu' },
  { label: 'api-key', pattern: '\\bsk_live_[A-Za-z0-9]{20,}\\b', flags: 'gu' },
  // `Authorization: Bearer <token>` / `bearer <token>`。
  { label: 'bearer', pattern: '\\b(?:authorization\\s*[:=]\\s*)?bearer\\s+[A-Za-z0-9._~+/-]{16,}=*', flags: 'giu' },
  // 赋值形态：password=、api_key:、secret= 等。
  {
    label: 'credential-assignment',
    pattern:
      '\\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\\s*[:=]\\s*["\']?[^\\s"\',;]{8,}["\']?',
    flags: 'giu',
  },
  // ── 连接串里内嵌的密码（U-P2-10 第 1 类）──
  //
  // `postgres://admin:hunter2@db.internal/prod` —— 只抹密码，保留"哪个库"。
  // 匹配形状：`://<user>:<password>@`，把 `<password>` 换成占位符。
  {
    label: 'connection-password',
    pattern: '(://[^/\\s:@]{1,64}:)([^/\\s@]{1,128})(@)',
    flags: 'gu',
    replace: (/** @type {string[]} */ groups) => `${groups[1]}${placeholderOf('connection-password')}${groups[3]}`
  },
  // ── 银行卡号 / 长数字串（U-P2-10 第 2 类）──
  //
  // 原来的 `id-card` 只认**连写** 18 位，于是 `6222 0212 3456 7890 123`
  // 这种分组写法完全漏过。
  //
  // **至少 4 组**（16 位起）是刻意收紧的：3 组（12 位）会把
  // `2020 2021 2022` 这种年份序列也当卡号——那是最典型的误报。
  // 代价是 13–15 位的少数卡种（如某些老式 Visa）漏过；相比之下，
  // "把一句带年份的话整段抹掉"更不能接受。
  {
    label: 'card-number',
    // 负向前瞻：如果**开头两组**都像年份（1900–2099），就不是卡号。
    // 没有它，`1998 1999 2000 2001` 这种年份序列会被当成 16 位卡号整段抹掉。
    pattern:
      '(?!(?:1[89]\\d{2})[ -](?:1[89]\\d{2}|20\\d{2})|(?:20\\d{2})[ -](?:19|20)\\d{2})' +
      '\\b\\d{4}(?:[ -]\\d{4}){3,4}(?:[ -]\\d{1,4})?\\b',
    flags: 'gu',
  },
  // 连写的 16–19 位数字（无分组）。18 位会被上面的 `id-card` 先吃掉，
  // 所以这里实际覆盖 16 / 17 / 19 位。
  {
    label: 'card-number',
    pattern: '\\b\\d{16,17}\\b|\\b\\d{19}\\b',
    flags: 'gu',
  },
  // ── 家目录路径里的用户名（U-P2-10 第 3 类）──
  //
  // `/home/alice/.ssh/id_rsa`、`/Users/alice/...`、`~alice/`、`C:\\Users\\alice\\...`
  // —— 只抹**用户名那一段**，保留路径结构：`/home/[已过滤:user-name]/.ssh/id_rsa`。
  //
  // 为什么不是整段抹：`.ssh/id_rsa` 这个位置本身就是有用的信息（"那里有个私钥"），
  // 泄露面是"谁"而不是"哪里"。
  {
    label: 'user-name',
    pattern: '(?:/home/|/Users/|~|[A-Za-z]:\\\\Users\\\\)([^/\\\\\\s]{1,64})',
    flags: 'gu',
    replace: (/** @type {string[]} */ groups) => `${groups[0].slice(0, groups[0].length - groups[1].length)}${placeholderOf('user-name')}`
  },

  // 中国大陆身份证（18 位）与手机号（11 位）。
  { label: 'id-card', pattern: '\\b\\d{17}[0-9Xx]\\b', flags: 'gu' },
  { label: 'phone', pattern: '\\b1[3-9]\\d{9}\\b', flags: 'gu' },
  // 通用长十六进制 / 长随机串。**放最后**，避免抢先匹配上面更具体的形态。
  { label: 'long-secret', pattern: '\\b[0-9a-f]{32,}\\b', flags: 'giu' },
  { label: 'long-secret', pattern: '\\b[A-Za-z0-9+/]{40,}={0,2}\\b', flags: 'gu' },
])

/** 占位符形态。 */
export function placeholderOf(label) {
  return `[已过滤:${label}]`
}

/**
 * 过滤一段文本里的凭据。
 *
 * @param {string} text
 * @returns {{ text: string, hits: string[] }}
 *   `hits` 是命中的类别（去重、保序）；空数组表示没有命中。
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return { text: '', hits: [] }

  /** @type {string[]} */
  const hits = []
  let output = text

  for (const rule of SECRET_PATTERNS) {
    // **每次用新的正则实例**：带 `g` 的正则是有状态的（`lastIndex`），
    // 复用会让第二次 `replace` 从上次停下的位置继续，静默漏掉前半段。
    const probe = new RegExp(rule.pattern, rule.flags)
    if (!probe.test(output)) continue
    const replacer = new RegExp(rule.pattern, rule.flags)
    // 规则可以带 `replace`：拿到捕获组数组（第 0 项是整段命中），
    // 自己决定拼什么 —— 用于"只抹中间一段"与"只抹身份"这两类。
    const custom = /** @type {any} */ (rule).replace
    output =
      typeof custom === 'function'
        ? output.replace(replacer, (...args) => {
            // 末尾可能是 offset / string / groups 之类的附加参数，只取捕获组。
            const groups = args.filter((value) => typeof value === 'string')
            return custom(groups)
          })
        : output.replace(replacer, placeholderOf(rule.label))
    if (!hits.includes(rule.label)) hits.push(rule.label)
  }

  return { text: output, hits }
}

/**
 * 判断脱敏之后是否**什么都不剩**（只剩占位符与标点空白）。
 *
 * 这类内容整条拒绝：它的全部信息就是一个密钥。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isOnlyPlaceholders(text) {
  const stripped = String(text ?? '')
    .replace(/\[已过滤:[a-z-]+\]/gu, '')
    .replace(/[\s\p{P}\p{S}]/gu, '')
  return stripped.length === 0
}

/**
 * 在写入路径上做脱敏，并给出一个明确的决定。
 *
 * 这是闸门与写入服务共用的入口——**两条路径都要过它**，
 * 不是各写一份。
 *
 * @param {string} body
 * @returns {{ body: string, hits: string[], dropped: boolean }}
 *   - `hits` 非空表示发生过替换（进审计）；
 *   - `dropped: true` 表示脱敏后没有实质内容，调用方应整条丢弃。
 */
export function sanitizeForWrite(body) {
  const original = String(body ?? '')
  const { text, hits } = redactSecrets(original)
  if (hits.length === 0) return { body: original, hits: [], dropped: false }
  return { body: text, hits, dropped: isOnlyPlaceholders(text) }
}
