/**
 * `memory_get` 的返回载荷 —— 把"读一条记忆"的截断逻辑从工具闭包里抽出来。
 *
 * ## 为什么单独一个模块
 *
 * 逻辑写在工具的 `execute()` 里就只能通过"起一个完整宿主"来测，
 * 而本项目的宿主夹具（`makeFaithfulCtx`）没有写入路径 —— 于是那段截断
 * 代码会永远没有直接测试。**没有测试的代码路径就是会坏的那条。**
 *
 * 抽成纯函数之后，`test/host/memory-get.spec.js` 可以直接喂一个假记录，
 * 逐字节断言它的行为。
 *
 * @module host/memory-get
 */

import { describeWindow, sliceUtf8 } from '../core/bytes.js'

/**
 * `memory_get` 单次返回的字节上限（P1-4）。
 *
 * 为什么不是无限：一条 10 KB 的记忆会**吃满上下文**，而模型没有任何办法
 * 知道"还有多少没看到"。4 KB 约等于 1300 汉字，足够覆盖绝大多数单条记忆；
 * 超出的部分可以按 `offset` 续读。
 */
export const MEMORY_GET_MAX_BYTES = 4096

/** 硬上限：再大就不是"读一条记忆"而是"导数据"了。 */
export const MEMORY_GET_HARD_MAX_BYTES = 65536

/**
 * 把一个记忆记录转成 `memory_get` 的返回载荷。
 *
 * ## 必须如实
 *
 * 截断了就要说清楚三件事：还有多少没看到（`body_bytes`）、看到哪里了
 * （`offset`）、怎么继续（`next_offset`）。**静默截断比截断本身更糟**——
 * 模型会以为自己掌握了全貌，然后基于半条记忆下结论。
 *
 * @param {{ kind?: unknown, body?: unknown, status?: unknown }} hit
 * @param {{ offset?: unknown, max_bytes?: unknown }} [args]
 * @returns {{
 *   found: boolean,
 *   kind?: string,
 *   body?: string,
 *   status?: string,
 *   truncated?: boolean,
 *   body_bytes?: number,
 *   offset?: number,
 *   next_offset?: number,
 * }}
 */
export function memoryGetPayload(hit, args = {}) {
  if (hit === undefined || hit === null) return { found: false }

  const requested = Number(args.max_bytes)
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(Math.floor(requested), MEMORY_GET_HARD_MAX_BYTES))
    : MEMORY_GET_MAX_BYTES
  const offsetInput = Number(args.offset)
  const offset = Number.isFinite(offsetInput) ? Math.floor(offsetInput) : 0

  const window = sliceUtf8(String(hit.body ?? ''), offset, limit)

  return {
    found: true,
    kind: String(hit.kind),
    body: window.text,
    status: String(hit.status),
    truncated: window.truncated,
    body_bytes: window.total_bytes,
    offset: window.offset,
    ...(window.next_offset === null ? {} : { next_offset: window.next_offset }),
  }
}

/**
 * 把载荷渲染成给模型看的文本。
 *
 * 续读提示只在真的截断时出现 —— 没截断却说"还有更多"是撒谎。
 *
 * @param {ReturnType<typeof memoryGetPayload>} value
 * @returns {string}
 */
export function renderMemoryGet(value) {
  if (value.found !== true) return 'No memory exists at that address.'
  const note = describeWindow({
    offset: Number(value.offset ?? 0),
    next_offset: value.next_offset === undefined ? null : Number(value.next_offset),
    truncated: value.truncated === true,
    total_bytes: Number(value.body_bytes ?? 0),
  })
  const head = `[${value.kind}] ${value.body}`
  const tail = note.length === 0 ? `(status: ${value.status})` : `(status: ${value.status}; ${note})`
  return `${head}\n\n${tail}`
}
