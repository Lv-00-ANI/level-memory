/**
 * 字节级窗口 —— 给"读一条记忆"这类工具做体积上限。
 *
 * ## 为什么需要它
 *
 * `memory_get` / `memory_read` 原来把整条记忆的正文原样返回。一条 10 KB 的
 * 记忆会**吃满上下文**，而且模型没有任何办法知道"还有多少没看到"。
 *
 * 修法不是简单地 `slice(0, 4096)`，有两个坑：
 *
 * 1. **UTF-8 截断会切碎多字节字符**。中文一个字 3 字节，切在中间就得到
 *    半个字符——输出会变成替换符 `�`，模型读到的是垃圾。必须切在
 *    **字符边界**上。
 * 2. **静默截断比截断本身更糟**。截了就必须说清楚：原文多长、截到哪、
 *    怎么继续读。所以这里的返回值带 `truncated` / `total_bytes` /
 *    `next_offset`，让调用方能如实报告。
 *
 * ## 为什么按字节而不是按字符
 *
 * 上限的目的是"别吃满上下文"，而上下文成本与**字节/token 数**相关，
 * 与字符数无关（一个 emoji 4 字节、一个字 3 字节、一个 ASCII 1 字节）。
 * 按字节定上限才与真实成本成正比。
 *
 * @module contract/bytes
 */

/** UTF-8 字符的高位标记掩码：`10xxxxxx` 是续字节。 */
const CONTINUATION_MASK = 0xc0
/** 续字节的标记值。 */
const CONTINUATION_BITS = 0x80

/**
 * 文本的 UTF-8 字节长度。
 *
 * @param {string} text
 * @returns {number}
 */
export function byteLength(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 判断缓冲区里的某个位置是否落在字符边界上。
 *
 * 位置 `index === buffer.length` 视为边界（末尾）。
 *
 * @param {Buffer} buffer
 * @param {number} index
 * @returns {boolean}
 */
function isCharBoundary(buffer, index) {
  if (index <= 0) return true
  if (index >= buffer.length) return true
  return (buffer[index] & CONTINUATION_MASK) !== CONTINUATION_BITS
}

/**
 * 把 `index` 向前推到最近的字符边界。
 *
 * 用在窗口起点：若调用方给的 offset 落在半个字符里，往后挪一点点，
 * 而不是把那个字符的前半截吐出去。
 *
 * @param {Buffer} buffer
 * @param {number} index
 * @returns {number}
 */
function alignForward(buffer, index) {
  let at = Math.max(0, Math.min(index, buffer.length))
  while (at < buffer.length && !isCharBoundary(buffer, at)) at += 1
  return at
}

/**
 * 把 `index` 向后退到最近的字符边界。
 *
 * 用在窗口终点：宁可少给一个字符，也不给出半个。
 *
 * @param {Buffer} buffer
 * @param {number} index
 * @returns {number}
 */
function alignBackward(buffer, index) {
  let at = Math.max(0, Math.min(index, buffer.length))
  while (at > 0 && !isCharBoundary(buffer, at)) at -= 1
  return at
}

/**
 * 在 UTF-8 边界上截断到 `maxBytes` 以内。
 *
 * 返回的字符串**不会**含半个字符；代价是最多丢掉一个字符（3–4 字节）。
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(text, maxBytes) {
  return sliceUtf8(text, 0, maxBytes).text
}

/**
 * 取一段字节窗口。
 *
 * ## 返回值的含义
 *
 * | 字段 | 含义 |
 * |---|---|
 * | `text` | 窗口内的文本（一定在字符边界上） |
 * | `offset` | 实际起点（可能因对齐而**大于**传入的 offset） |
 * | `next_offset` | 继续读时该传的 offset；`null` 表示已经读到末尾 |
 * | `truncated` | 是否还有内容没返回 |
 * | `total_bytes` | 全文的字节数（让调用方能说"看到 X / 共 Y"） |
 *
 * `offset` 与返回的 `offset` 可能不同——当传入的 offset 落在半个字符里时
 * 会往后对齐。调用方必须用**返回的** `offset` 和 `next_offset` 续读，
 * 不要自己算。
 *
 * @param {string} text
 * @param {number} [offset] 起始字节偏移（默认 0）。
 * @param {number} [maxBytes] 最多返回多少字节（默认 4096）。
 * @returns {{
 *   text: string,
 *   offset: number,
 *   next_offset: number | null,
 *   truncated: boolean,
 *   total_bytes: number,
 * }}
 */
export function sliceUtf8(text, offset, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  const buffer = Buffer.from(value, 'utf8')
  const total = buffer.length

  const limit = Number.isFinite(maxBytes) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : 4096
  const start = alignForward(buffer, Number.isFinite(offset) ? Math.floor(Number(offset)) : 0)
  const end = alignBackward(buffer, start + limit)

  const chunk = buffer.subarray(start, end).toString('utf8')
  const truncated = end < total

  return {
    text: chunk,
    offset: start,
    next_offset: truncated ? end : null,
    truncated,
    total_bytes: total,
  }
}

/**
 * 把一段窗口渲染成"给模型看"的续读提示。
 *
 * 只在真的截断时才该输出提示——没截断却说"还有更多"是撒谎。
 *
 * @param {{ offset: number, next_offset: number | null, truncated: boolean, total_bytes: number }} window
 * @returns {string} 空串表示不需要提示。
 */
export function describeWindow(window) {
  if (!window.truncated) return ''
  const seen = window.offset + (window.next_offset === null ? 0 : window.next_offset - window.offset)
  return (
    `[truncated] showing bytes ${window.offset}-${seen} of ${window.total_bytes}; ` +
    `continue with offset=${String(window.next_offset)}`
  )
}
