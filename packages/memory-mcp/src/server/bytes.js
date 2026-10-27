/**
 * 字节级窗口 —— `memory-core/src/contract/bytes.js` 的**镜像**（MCP 侧）。
 *
 * ## 为什么这里是复制而不是 import
 *
 * `memory-mcp` 对 core 的解析是**动态**的：`src/core-module.js` 要兼容三种布局
 * （开发期相对路径 / npm 安装后包名 / **根本没有 core**）。而工具表必须在
 * core 尚未解析出来时就能被构造——那是参数校验单测的前提。
 *
 * 静态 import `@level0000x/memory-core` 会破坏那条兼容性：顶层 import 在
 * "没有 core"的布局下会让整个 MCP 服务起不来。这正是缺陷 42 的形态
 * （"装上等于没装"）。
 *
 * ## 代价与守卫
 *
 * 代价是同一语义有两份实现。这是本项目最常出现的结构性缺陷
 * （"同一语义两处实现"），标准处理方式是 **允许复制，但必须有一条测试
 * 把两份钉在一起**：`test/bytes-mirror.spec.js` 逐输入比对
 * 两个实现对同一输入的输出。
 *
 * ## 实现要点（与 core 版必须一致）
 *
 * 1. UTF-8 截断必须切在**字符边界**上，否则会吐出 `�`
 * 2. 返回值带 `truncated` / `total_bytes` / `next_offset`，让调用方能
 *    如实报告"还有多少没看到"
 *
 * @module server/bytes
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
 * 把 `index` 向前推到最近的字符边界（用于窗口起点）。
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
 * 把 `index` 向后退到最近的字符边界（用于窗口终点）。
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
 * 只在真的截断时才输出——没截断却说"还有更多"是撒谎。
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
