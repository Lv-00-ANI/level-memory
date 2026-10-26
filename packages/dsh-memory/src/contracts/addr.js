/**
 * 地址方案 —— `mem://<unit>/<local-id>`。
 *
 * 对齐 harness 规格 06-记忆系统 B6 的地址契约：
 *   `^mem://[A-Za-z0-9._\-]+/[A-Za-z0-9._\-]+$`
 *
 * 本插件的 `<unit>` 固定为 `dsh-plugin`，`<local-id>` 是 16 位小写 hex
 * （`sha256(kind NUL normBody)` 的前 16 位）。**内容寻址**带来一个关键性质：
 * 同一条记忆重复写入得到同一个地址，因此去重是**天然的**——不需要额外的
 * 去重表，也不需要随机 id，更不需要「先查再插」的竞态窗口。
 *
 * ## 为什么是内容寻址而不是自增 id
 *
 * 自增 id 依赖写入顺序，而写入顺序是并发的、可能非确定的；内容寻址让
 * 「同一条记忆」在任何进程、任何时序下都得到同一个身份。这直接支撑了
 * §4.6 的确定性契约：两个独立实现在同一批输入上得到同一组地址。
 *
 * 代价：**正文改了地址就变了**。这是刻意的——改正文应当产生一条新记忆，
 * 旧记忆由取代链保留，而不是原地改写（原地改写会让审计失效）。
 *
 * @module
 */

import { createHash } from 'node:crypto'

/** 本插件在 `mem://<unit>/` 这一层的固定 unit 名。 */
export const MEMORY_UNIT = 'dsh-plugin'

/** B6 的地址正则（逐字节照抄规格，不得放宽）。 */
const ADDR_RE = /^mem:\/\/[A-Za-z0-9._\-]+\/[A-Za-z0-9._\-]+$/

/** 本插件生成的地址正则：unit 固定、id 固定 16 hex，比 B6 更严。 */
const OWN_ADDR_RE = /^mem:\/\/dsh-plugin\/[0-9a-f]{16}$/

/** 地址中的 id 长度（hex 字符数）。 */
export const ADDR_ID_LENGTH = 16

/**
 * 判断一个值是否是 B6 合法的记忆地址。
 * @param {unknown} value
 * @returns {value is string}
 */
export function isMemoryAddr(value) {
  return typeof value === 'string' && ADDR_RE.test(value)
}

/**
 * 判断一个值是否是本插件生成的记忆地址。
 * @param {unknown} value
 * @returns {value is string}
 */
export function isOwnAddr(value) {
  return typeof value === 'string' && OWN_ADDR_RE.test(value)
}

/**
 * 由内容计算记忆地址。**纯函数**，同一输入恒得同一输出。
 *
 * 归一化只作用于 `normBody`，`body` 原文保留——这保证「同一句话多写了空格」
 * 会合并，而「两个语义相近但措辞不同」的句子不会。语义合并交给
 * `llmExtraction` 或人工，**绝不交给字符串归一化**：那是会在无人察觉时
 * 丢信息的做法，而「悄悄丢信息」正是记忆系统最不可接受的失效模式。
 *
 * 用 `NUL` 分隔 `kind` 与 `normBody`，消除拼接歧义：没有分隔符时
 * `('ab','c')` 与 `('a','bc')` 会算出同一个地址。这是一个真实存在过的
 * 哈希碰撞类型，必须显式排除。
 *
 * @param {string} kind 记忆类型。
 * @param {string} normBody 已归一化的正文。
 * @returns {string} `mem://dsh-plugin/<16hex>`
 */
export function addrOf(kind, normBody) {
  const digest = createHash('sha256')
    .update(kind, 'utf8')
    .update('\u0000', 'utf8')
    .update(normBody, 'utf8')
    .digest('hex')
  return `mem://${MEMORY_UNIT}/${digest.slice(0, ADDR_ID_LENGTH)}`
}

/**
 * 正文归一化 —— **幂等性与确定性必须成立**，可逆性不要求。
 *
 * 规则（顺序固定；任何改动都会改变地址，属于破坏性变更，须迁移）：
 *
 *   1. Unicode **NFC** 规范化。
 *      为什么是 NFC 而不是 NFKC：NFKC 会做兼容性折叠（比如把全角字母变成
 *      半角、把「①」变成「1」），那会改变内容本身。记忆系统不应改写用户
 *      写下的内容，只应消除「同一内容的不同编码」。
 *
 *   2. 所有空白字符折叠为单个半角空格。
 *      含全角空格 U+3000、不换行空格、制表、换行。`\s` 在 JS 里已覆盖
 *      这些（含 Unicode 空白），因此一次 `replace` 即可。
 *
 *   3. 去首尾空白。
 *
 *   4. **不折叠大小写**。中文无大小写；而对英文，`PATH` 与 `path` 在命令行
 *      语境里是两个不同的事实。折叠会误合并——误合并的代价是「一条记忆
 *      顶替了另一条」，比不合并严重得多。
 *
 * @param {string} body 原始正文。
 * @returns {string} 归一化后的正文。
 */
export function normalizeBody(body) {
  return body.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

/**
 * 取地址中的局部 id（`mem://dsh-plugin/<id>` -> `<id>`）。
 *
 * 只接受本插件格式；非本插件地址返回 `undefined` 而不是抛错——调用方
 * 可能拿到外部地址，抛错会让一次召回整个失败，而正确行为是「忽略它」。
 *
 * @param {string} addr
 * @returns {string | undefined}
 */
export function addrId(addr) {
  if (!isOwnAddr(addr)) return undefined
  return addr.slice(`mem://${MEMORY_UNIT}/`.length)
}
