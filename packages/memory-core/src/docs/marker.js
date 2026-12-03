/**
 * 「修改中」标记 —— 写入文件头部的一段占用声明（设计 §8）。
 *
 * ## 这个模块只碰文本
 *
 * 它**不读盘、不写盘**：`begin` 只产出一段可落盘的文本，`parse` / `strip`
 * 只消费文本。这样它在任何环境里都能用，测试也不必造临时目录。
 * 真正的落盘与清除由接线方（写文档的服务）负责——标记必须先于内容修改落盘
 * （§8.1/§8.2），那是调用方的时序责任，不是文本格式的责任。
 *
 * ## 标记长什么样
 *
 * ```markdown
 * > **修改中** —— 持有者：文档整理服务（实例 `doc-1f3a`）
 * > 预计完成：2026-10-28T13:10:00.000Z
 * > 若超时未结束，本文件将被标记为 `异常` 并由收尾服务接管。
 * > 开始：2026-10-28T12:55:00.000Z
 * ```
 *
 * 规定形态只有前三行（§14.3）。第四行 `开始：…` 是为满足"`parse` 必须能取回
 * 预计完成时刻之外的 `at`"而附加的**机器可读元数据**——规范给的示例里没有
 * `at`，但接口 `begin` 返回了它、`parse` 也被要求取回它，不落一行就无从解析。
 * 延长过一次后再多一行 `> 已延长一次`（见下）。
 *
 * ## 为什么 `strip` 必须幂等
 *
 * 计算锚点前**必须**排除标记块（§2.1：标记不得注入、算锚点必须排除）。
 * 调用链里 `strip` 可能被调用不止一次（注入编译器一遍、锚点计算器一遍、
 * 排障时人再跑一遍），也可能作用在**已经去掉标记**的文本上。如果第二遍
 * 再削掉几行，正文就被静默破坏了——而锚点是按哈希定位的，正文悄悄变短
 * 只会表现为"锚点漂移"，根因极难回溯。
 *
 * 所以 `strip` 的契约是：**标记块不存在时，原样返回，一个字节都不动**。
 * 这条让 `strip(strip(x)) === strip(x)` 恒成立，调用方可以无脑重复使用。
 *
 * ## 为什么延长只允许一次
 *
 * §8.3 的处置阶梯是有限的：到期 → **可以**自行延长一次 → 再超时 → **必须**
 * 标为异常并交收尾服务。若允许无限延长，"超时"就永远到不了异常台阶，
 * 一个崩溃的写者能把文件永久占住，而系统还以为它"还在干活"。
 * 延长一次是给正常慢任务留的缓冲，不是给卡死任务留的无限续命。
 *
 * 因此"已延长过"必须落进标记文本本身（`> 已延长一次`）：进程重启、换一个
 * 写者接手后，只能通过文本判断这件事，不能依赖内存里的状态。
 *
 * @module docs/marker
 */

/** frontmatter 的栅栏（与 `content/frontmatter` 一致）。 */
const FRONTMATTER_FENCE = '---'

/** 标记标题的识别串：正文里的状态词只有这两个。 */
const STATUS_ACTIVE = '修改中'
const STATUS_ABNORMAL = '异常'

/** 首行：`> **修改中** …` / `> **异常** …`。 */
const HEADER_RE = /^>\s*\*\*(修改中|异常)\*\*/

/** `持有者：<holder>`（容忍半角/全角冒号，人可能会手改）。 */
const HOLDER_RE = /持有者\s*[:：]\s*(.*)$/

/** `预计完成：<ISO 时刻>`。 */
const DEADLINE_PREFIX_RE = /预计完成\s*[:：]/

/** `开始：<ISO 时刻>`。 */
const START_PREFIX_RE = /开始\s*[:：]/

/** `原因：<reason>`。 */
const REASON_PREFIX_RE = /原因\s*[:：]/

/** `> 已延长一次`。 */
const EXTENDED_RE = /已延长一次/

/**
 * 已知的标记行形态。
 *
 * 为什么用"白名单"而不是"任何以 `>` 开头的连续行"：标记块紧挨着正文，
 * 若正文第一行本身就是一段引用（`> …`），按"连续 `>` 行"会把它一起吃掉。
 * 白名单只认本模块自己写出的行，宁可少削（残留一行肉眼可见、可修），
 * 也不多削（正文静默损坏、难查）。
 */
const KNOWN_LINE_RES = [
  HEADER_RE,
  /^>\s*预计完成\s*[:：]/,
  /^>\s*若超时未结束/,
  /^>\s*开始\s*[:：]/,
  /^>\s*原因\s*[:：]/,
  /^>\s*已延长一次/,
]

/**
 * 把文本切成带边界偏移的行，保留每行的原始终止符。
 *
 * 保留 `start` / `end` 偏移是为了 `strip` 能**按原字节切片**，而不是
 * 重新拼行——重拼会顺带改掉 CRLF、末尾换行等与标记无关的字节。
 *
 * @param {string} text
 * @returns {{ start: number, end: number, content: string }[]}
 */
function splitLines(text) {
  /** @type {{ start: number, end: number, content: string }[]} */
  const lines = []
  let index = 0
  while (index < text.length) {
    const newline = text.indexOf('\n', index)
    if (newline < 0) {
      lines.push({ start: index, end: text.length, content: text.slice(index) })
      break
    }
    const end = newline + 1
    let content = text.slice(index, newline)
    // 行尾的 `\r` 属于终止符，不属于内容，摘掉以便做模式匹配。
    if (content.endsWith('\r')) content = content.slice(0, -1)
    lines.push({ start: index, end, content })
    index = end
  }
  return lines
}

/**
 * 一行是否是 frontmatter 栅栏。容忍 BOM 与行尾空白。
 * @param {string} content
 * @returns {boolean}
 */
function isFence(content) {
  return content.replace(/^\uFEFF/, '').trim() === FRONTMATTER_FENCE
}

/**
 * 找出「正文第一行」的行下标（即 frontmatter 结束之后的第一行）。
 *
 * 没有 frontmatter 时返回 0；文件以 `---` 开头但没有闭合栅栏时也返回 0
 * （无法确定 frontmatter 边界时，不做任何假设——`locateMarker` 会因此
 * 在首行找不到标记头，于是原样返回，符合"不猜"的原则）。
 *
 * @param {{ content: string }[]} lines
 * @returns {number}
 */
function findBodyStartLineIndex(lines) {
  if (lines.length === 0) return 0
  if (!isFence(lines[0].content)) return 0
  for (let index = 1; index < lines.length; index += 1) {
    if (isFence(lines[index].content)) return index + 1
  }
  return 0
}

/**
 * 一行是否属于已知标记行。
 * @param {string} content
 * @returns {boolean}
 */
function isKnownMarkerLine(content) {
  return KNOWN_LINE_RES.some((re) => re.test(content))
}

/**
 * 定位标记块在文本中的字符区间。
 *
 * 标记只可能出现在**文件头部**：frontmatter 之后（或没有 frontmatter 时的
 * 开头）、正文之前。因此先跳到正文起点，跳过若干空行，看第一个非空行
 * 是不是标记头；是就从它开始收集连续的已知标记行。
 *
 * @param {string} text
 * @returns {{ startLine: number, endLine: number, start: number, end: number } | undefined}
 */
function locateMarker(text) {
  const lines = splitLines(text)
  const bodyStart = findBodyStartLineIndex(lines)
  let first = bodyStart
  while (first < lines.length && lines[first].content.trim() === '') first += 1
  if (first >= lines.length) return undefined
  if (!HEADER_RE.test(lines[first].content)) return undefined

  let last = first
  let cursor = first + 1
  while (cursor < lines.length && isKnownMarkerLine(lines[cursor].content)) {
    last = cursor
    cursor += 1
  }
  return { startLine: first, endLine: last, start: lines[first].start, end: lines[last].end }
}

/**
 * 把 ISO 8601 字符串解析成毫秒。
 *
 * 容忍两种输入：
 * - 带 `Z` 或显式偏移（`+08:00`）——按其自身语义解析；
 * - 不带时区——**按 UTC 解释**（§要求），但绝不猜时区。
 *
 * 注意"不带 Z"的处理只是补 `Z`，不是推断本地时区：文件的时刻含义必须
 * 与运行机器所在时区无关，否则同一份文件在不同机器上读出的 deadline 不同。
 *
 * @param {string} raw
 * @returns {number | undefined}
 */
function parseIsoToMs(raw) {
  let value = String(raw).trim().replace(' ', 'T')
  // 有 Z 或末尾有 ±HH:MM / ±HHMM 就视为已带时区；否则补 Z（按 UTC）。
  if (!/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(value)) value += 'Z'
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/**
 * 从一行里抠出第一个 ISO 时刻。
 * @param {string} line
 * @returns {number | undefined}
 */
function extractIsoMs(line) {
  const match = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(line)
  if (match === null) return undefined
  return parseIsoToMs(match[1])
}

/**
 * 毫秒 → 带 `Z` 的 ISO 8601。
 * @param {number} ms
 * @returns {string}
 */
function formatIso(ms) {
  return new Date(ms).toISOString()
}

/**
 * 把任意时间表示归一成毫秒：`Date` / 数字 / ISO 字符串。
 * @param {unknown} value
 * @returns {number | undefined}
 */
function toMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') return parseIsoToMs(value)
  return undefined
}

/**
 * 渲染标记文本（固定形态）。
 *
 * 前三行是规范给定形态（§14.3，状态词可换）；`开始` 与 `已延长一次` 是
 * 附加的可解析元数据行，排在后面以保持前三行连续。
 *
 * @param {object} input
 * @param {'修改中'|'异常'} input.status
 * @param {string} input.holder
 * @param {number | undefined} input.atMs
 * @param {number | undefined} input.deadlineMs
 * @param {boolean} [input.extended]
 * @param {string} [input.reason]
 * @returns {string}
 */
function render({ status, holder, atMs, deadlineMs, extended, reason }) {
  const lines = [
    `> **${status}** —— 持有者：${holder}`,
    `> 预计完成：${formatIso(/** @type {number} */ (deadlineMs))}`,
    '> 若超时未结束，本文件将被标记为 `异常` 并由收尾服务接管。',
  ]
  if (atMs !== undefined) lines.push(`> 开始：${formatIso(atMs)}`)
  if (reason !== undefined) lines.push(`> 原因：${reason}`)
  if (extended === true) lines.push('> 已延长一次')
  return `${lines.join('\n')}\n`
}

/**
 * 造一个「修改中」标记存储。
 *
 * @param {object} options
 * @param {() => number | Date} options.now 注入的时钟。**必须**提供：
 *   本模块不读真实时钟（否则 `isStale` 不可测、也不满足"用注入的 now()"）。
 * @returns {{
 *   begin: (input: { holder: string, ttlMs: number }) => { holder: string, at: string, deadline: string, text: string },
 *   parse: (text: string) => { holder: string, at: string | undefined, deadline: string | undefined, extended: boolean, status: '修改中' | '异常', reason: string | undefined } | undefined,
 *   strip: (text: string) => string,
 *   isStale: (marker: { deadline: string | number | Date }, at?: string | number | Date) => boolean,
 *   expire: (marker: Record<string, unknown>) => string,
 *   extend: (marker: Record<string, unknown>, extraMs: number) => string | { ok: false, reason: string },
 * }}
 */
export function createMarkerStore({ now }) {
  /**
   * 取当前时刻（毫秒）。
   *
   * 刻意不提供 `Date.now` 兜底：如果没有注入时钟就报错，而不是偷偷读真实
   * 时钟——偷偷读会让 `isStale` 在某些环境"看起来能用"，却不可复现。
   *
   * @returns {number}
   */
  function currentMs() {
    if (typeof now !== 'function') {
      throw new TypeError('createMarkerStore requires an injected now() clock; it never reads the real clock')
    }
    const ms = toMs(now())
    if (ms === undefined) throw new TypeError('injected now() must return a Date or a finite number')
    return ms
  }

  return {
    /**
     * 开始一次占用：产出标记文本与它的窗口信息。
     *
     * @param {{ holder: string, ttlMs: number }} input
     * @returns {{ holder: string, at: string, deadline: string, text: string }}
     */
    begin({ holder, ttlMs }) {
      if (typeof holder !== 'string' || holder.trim().length === 0) {
        throw new TypeError('marker holder must be a non-empty string')
      }
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new TypeError('marker ttlMs must be a positive finite number')
      }
      const atMs = currentMs()
      const deadlineMs = atMs + ttlMs
      const text = render({ status: STATUS_ACTIVE, holder, atMs, deadlineMs, extended: false })
      return { holder, at: formatIso(atMs), deadline: formatIso(deadlineMs), text }
    },

    /**
     * 从**完整文件文本**（strip 之前）里取回标记信息。
     *
     * 返回 `undefined` 表示该文件没有标记——这是正常状态，不是错误。
     *
     * @param {string} text
     * @returns {{ holder: string, at: string | undefined, deadline: string | undefined, extended: boolean, status: '修改中' | '异常', reason: string | undefined } | undefined}
     */
    parse(text) {
      const span = locateMarker(text)
      if (span === undefined) return undefined
      const lines = splitLines(text)
      const block = lines.slice(span.startLine, span.endLine + 1).map((line) => line.content)

      const header = block[0]
      const statusMatch = HEADER_RE.exec(header)
      if (statusMatch === null) return undefined
      const status = /** @type {'修改中' | '异常'} */ (statusMatch[1])

      const holderMatch = HOLDER_RE.exec(header)
      const holder = holderMatch === null ? '' : holderMatch[1].trim()

      /** @type {number | undefined} */
      let atMs
      /** @type {number | undefined} */
      let deadlineMs
      /** @type {string | undefined} */
      let reason
      let extended = false

      for (const line of block) {
        if (DEADLINE_PREFIX_RE.test(line)) deadlineMs = extractIsoMs(line)
        else if (START_PREFIX_RE.test(line)) atMs = extractIsoMs(line)
        else if (REASON_PREFIX_RE.test(line)) reason = line.replace(REASON_PREFIX_RE, '').trim()
        else if (EXTENDED_RE.test(line)) extended = true
      }

      return {
        holder,
        at: atMs === undefined ? undefined : formatIso(atMs),
        deadline: deadlineMs === undefined ? undefined : formatIso(deadlineMs),
        extended,
        status,
        reason,
      }
    },

    /**
     * 去掉标记块，其余字节原样保留。
     *
     * 幂等：没有标记时返回**同一个字符串**（不做任何规范化）。
     *
     * @param {string} text
     * @returns {string}
     */
    strip(text) {
      const span = locateMarker(text)
      if (span === undefined) return text
      return text.slice(0, span.start) + text.slice(span.end)
    },

    /**
     * 标记是否已超时。用注入时钟比较，绝不用真实时钟。
     *
     * 边界：`now >= deadline` 即视为到期（"预计完成时刻"到了就算到期，
     * 不额外给一个隐形的宽限期）。
     *
     * @param {{ deadline: string | number | Date }} marker
     * @param {string | number | Date} [at] 覆盖用的当前时刻（测试/回放用）。
     * @returns {boolean}
     */
    isStale(marker, at) {
      const deadlineMs = toMs(marker?.deadline)
      if (deadlineMs === undefined) throw new TypeError('marker.deadline must be a valid time')
      const nowMs = at === undefined ? currentMs() : toMs(at)
      if (nowMs === undefined) throw new TypeError('isStale() clock argument must be a valid time')
      return nowMs >= deadlineMs
    },

    /**
     * 把标记改成「异常」形态，保留持有者与原因。
     *
     * 这是 §8.3 的"延长后仍超时"台阶：标记不消失，而是升级为异常并等
     * 收尾服务接管——保留原文让人能看懂"谁卡住了、为什么"。
     *
     * @param {Record<string, unknown>} marker `parse` 或 `begin` 的结果。
     * @returns {string}
     */
    expire(marker) {
      if (marker === null || typeof marker !== 'object') throw new TypeError('expire() needs a marker object')
      const deadlineMs = toMs(marker.deadline)
      const atMs = toMs(marker.at)
      const reason = typeof marker.reason === 'string' && marker.reason.length > 0 ? marker.reason : '超时未结束'
      return render({
        status: STATUS_ABNORMAL,
        holder: String(marker.holder ?? ''),
        atMs,
        deadlineMs,
        extended: marker.extended === true,
        reason,
      })
    },

    /**
     * 延长一次截止时刻，返回新的标记文本。
     *
     * 成功返回**字符串**（新标记文本）；已延长过则返回 `{ ok: false, reason }`，
     * 而不是静默成功——静默成功会让"只允许一次"形同虚设，超时永远到不了
     * 异常台阶。
     *
     * @param {Record<string, unknown>} marker
     * @param {number} extraMs 追加的时长（毫秒）。
     * @returns {string | { ok: false, reason: string }}
     */
    extend(marker, extraMs) {
      if (marker === null || typeof marker !== 'object') throw new TypeError('extend() needs a marker object')
      if (marker.extended === true) {
        return { ok: false, reason: '该标记已延长过一次，不得再次延长（§8.3 只允许延长一次，再超时应标为异常）' }
      }
      if (!Number.isFinite(extraMs) || extraMs <= 0) {
        throw new TypeError('extend() extraMs must be a positive finite number')
      }
      const deadlineMs = toMs(marker.deadline)
      if (deadlineMs === undefined) throw new TypeError('marker.deadline must be a valid time')
      const atMs = toMs(marker.at)
      return render({
        status: /** @type {'修改中' | '异常'} */ (marker.status === STATUS_ABNORMAL ? STATUS_ABNORMAL : STATUS_ACTIVE),
        holder: String(marker.holder ?? ''),
        atMs,
        deadlineMs: deadlineMs + extraMs,
        extended: true,
        reason: typeof marker.reason === 'string' && marker.reason.length > 0 ? marker.reason : undefined,
      })
    },
  }
}
