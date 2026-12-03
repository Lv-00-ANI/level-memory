/**
 * 锚点 —— 记忆指向文档里某一段位置的坐标。
 *
 * ## 为什么不用行号
 *
 * 最直觉的做法是"第 42 行"。它有一个致命问题：**文档改一个字，后面所有
 * 行号全错**。一份 200 行的文档里挂 30 条记忆，作者在开头补一段，
 * 30 条指针同时失效——而且这种失效是**静默的**（指针还在，只是指错了地方）。
 *
 * ## 三段式锚点
 *
 * ```
 * { doc: 'doc_xxx', path: ['## 构建', '### 包管理'], hash: 'a1b2c3…', hint: 42 }
 * ```
 *
 * | 字段 | 作用 | 变了会怎样 |
 * |---|---|---|
 * | `doc` | 哪份文档 | 文档改名/删除 → 锚失效（明确的） |
 * | `path` | 章节标题路径 | 标题改了 → 按哈希重找 |
 * | `hash` | 该段正文的哈希 | 内容改了 → **漂移**而不是断掉 |
 * | `hint` | 行号，仅作提示 | 永远不作为定位依据 |
 *
 * ## 漂移（drift）而不是断裂
 *
 * 定位算法：
 *
 * 1. 按 `path` 找章节；
 * 2. 章节内按 `hash` 精确找段落 —— 命中即 `exact`；
 * 3. 找不到就用 `hint` 附近的相似段 —— 命中即 `drifted`（内容变了）；
 * 4. 都找不到 —— `missing`（该报告，不能装作找到了）。
 *
 * 三种状态都要如实返回：`exact` / `drifted` / `missing`。
 * **`drifted` 不能被当成 `exact`**——那会让"引用已过期"这件事静默消失。
 *
 * @module docs/anchor
 */

import { createHash } from 'node:crypto'

/**
 * 锚点状态。
 *
 * | 状态 | 含义 | 调用方该怎么做 |
 * |---|---|---|
 * | `exact` | 段落没变，且没有被取代 | 可以直接引用 |
 * | `superseded` | 段落没变，但**后面**跟着一个取代标记 | 引用时**必须**同时给出取代后的内容 |
 * | `drifted` | 章节还在但内容变了 | 引用时说明可能已过期 |
 * | `missing` | 找不到 | 只能给出记忆本身 |
 *
 * `superseded` 是后加的：早期只有 `exact`/`drifted`/`missing`，
 * 而"被取代"的段落在结构上**原文保留**（这是刻意的，见 `docs/store`），
 * 于是它的哈希不变、被判成 `exact`——模型会引用一段已作废的内容却不知道。
 * 这个状态就是为了让"已作废"可见。
 */
export const ANCHOR_STATES = Object.freeze(['exact', 'superseded', 'drifted', 'missing'])

/** 取代标记的识别串（与 `docs/store` 的 `supersedeSection` 一致）。 */
const SUPERSEDE_MARK = '**已被取代**'

/**
 * 撤回标记的识别串（与 `docs/store` 的 `retractSection` 一致）。
 *
 * ## 为什么撤回要用"标记"而不是"让段落消失"
 *
 * 段落凭空消失时，指向它的锚点会落到 `missing` —— 调用方只能知道"没了"，
 * 却不知道"是被撤回了"还是"文档被改坏了"。前者的正确处置是**不要引用**，
 * 后者是**去查出了什么事**。把它们混成一种状态，等于把可诊断性丢掉。
 *
 * 所以撤回在原文位置留下一块墓碑，锚点解析为 `superseded`（已作废），
 * 并把原段落的哈希写进墓碑 —— 这样即便原文已不在，也能按哈希对上。
 */
export const RETRACT_MARK = '**已撤回**'

/**
 * 从标记块里取出被记录的原始段落哈希。
 *
 * 兼容两种冒号（半角/全角）：这个串是人也会读的中文文本，用户手改时
 * 很可能打出全角冒号。
 */
const MARKER_HASH_RE = /锚点[:：]\s*([0-9a-f]{16})/

/**
 * 段落文本的规范化哈希。
 *
 * 规范化：去首尾空白、行内连续空白折叠成一个空格、统一换行符。
 * 为什么规范化：排版调整（多一个空格、换行符差异）不该让锚失效，
 * 只有**语义内容**变了才该漂移。
 *
 * @param {string} text
 * @returns {string} 16 位十六进制。
 */
export function hashPassage(text) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 造一个锚点。
 *
 * @param {object} input
 * @param {string} input.doc 文档 id。
 * @param {readonly string[]} input.path 章节标题路径（不含文档标题本身）。
 * @param {string} input.text 该段正文（用于算哈希）。
 * @param {number} [input.line] 行号提示（1 基）。
 * @returns {{ doc: string, path: string[], hash: string, line: number | undefined }}
 */
export function createAnchor(input) {
  return {
    doc: String(input.doc),
    path: [...input.path].map((segment) => String(segment)),
    hash: hashPassage(input.text),
    line: input.line,
  }
}

/**
 * 把文档切成带章节路径的段落。
 *
 * ## 粒度：段落级
 *
 * 每**一个自然段**是一个片段，路径是该段所在的章节标题栈。
 *
 * 早期用"每个标题下的全部正文"为一段。那个粒度对注入来说太粗：
 * 一个 `## 构建` 下面可能有三段完全不同的内容（包管理、产物目录、CI），
 * 而查询只关心其中一段——整段注入会把另外两段的预算也花掉。
 *
 * 改成段落级之后，`path` 相同、`text` 不同的多个片段共存。
 * 所以**路径本身不再是唯一键**，定位必须用路径 + 哈希
 * （`resolveAnchor` 已经是这么做的）。
 *
 * 段落数也可能很多，所以每段额外带一个 `ordinal`（本节内第几段），
 * 用于在同一节的多个候选中挑选"最接近原位置"的那个。
 *
 * @param {string} markdown
 * @returns {{ path: string[], text: string, line: number, ordinal: number }[]}
 */
export function splitPassages(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  /** @type {{ path: string[], text: string, line: number, ordinal: number }[]} */
  const passages = []

  /** @type {string[]} 当前标题栈。 */
  let stack = []
  /** @type {string[]} 当前自然段累积的行。 */
  let buffer = []
  /** @type {number} 当前自然段的起始行号。 */
  let startLine = 1
  /** @type {number} 本节内已产出的段落数（用于 `ordinal`）。 */
  let ordinal = 0

  /** 收尾当前自然段。 */
  const flush = () => {
    const text = buffer.join('\n').trim()
    if (text.length > 0) {
      passages.push({ path: [...stack], text, line: startLine, ordinal })
      ordinal += 1
    }
    buffer = []
  }

  /** 换节：收尾当前段，并重置节内计数。 */
  const newSection = (nextStack, headingLine) => {
    flush()
    stack = nextStack
    ordinal = 0
    startLine = headingLine
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)

    if (heading !== null) {
      const level = heading[1].length
      const title = heading[2]
      // 文档一级标题（`#`）不进路径：它是文档名，不是章节。
      const nextStack = level === 1 ? [] : [...stack.slice(0, level - 2), title]
      newSection(nextStack, index + 2)
      continue
    }

    // 空行是段落边界。
    if (line.trim().length === 0) {
      flush()
      startLine = index + 2
      continue
    }

    if (buffer.length === 0) startLine = index + 1
    buffer.push(line)
  }
  flush()

  return passages
}

/**
 * 在文档里定位一个锚点。
 *
 * @param {{ path: readonly string[], hash: string, line?: number }} anchor
 * @param {readonly { path: string[], text: string, line: number }[]} passages
 *   由 `splitPassages` 产出的段落列表。
 * @returns {{ state: 'exact' | 'drifted' | 'missing', passage: { path: string[], text: string, line: number } | undefined }}
 */
export function resolveAnchor(anchor, passages) {
  const wantedPath = [...anchor.path].join('\u0000')

  // ① 章节路径 + 哈希都命中：精确 —— 但要先看它**后面**有没有取代标记。
  for (let index = 0; index < passages.length; index += 1) {
    const passage = passages[index]
    if ([...passage.path].join('\u0000') !== wantedPath) continue
    if (hashPassage(passage.text) !== anchor.hash) continue
    // 紧跟着的段落（同路径）里有取代/撤回标记 → 这一段已作废。
    const next = passages[index + 1]
    if (
      next !== undefined &&
      [...next.path].join('\u0000') === wantedPath &&
      (next.text.includes(SUPERSEDE_MARK) || next.text.includes(RETRACT_MARK))
    ) {
      return { state: 'superseded', passage, replacement: passages[index + 2] }
    }
    return { state: 'exact', passage }
  }

  // ①b 段落已被**撤回**：原文不在正文里了，但墓碑带着它的哈希。
  //
  // 为什么要单独一轮而不是塞进 ①：`retract` 会把原段落**从正文移除**，
  // 所以按"路径 + 哈希"永远匹配不到原文。能对上的只剩墓碑里记的那个哈希 ——
  // 那是这条链上**唯一**还认识"原来这里是什么"的东西。
  //
  // 顺序也重要：先试精确匹配（原文可能还在，例如 `supersede`），
  // 再试墓碑。反过来的话，一份既被取代又被撤回的文档会优先报撤回。
  for (const passage of passages) {
    if (!passage.text.includes(RETRACT_MARK)) continue
    const match = MARKER_HASH_RE.exec(passage.text)
    if (match === null) continue
    if (match[1] !== anchor.hash) continue
    return { state: 'superseded', passage, withdrawn: true }
  }

  // ② 章节还在、内容变了：漂移。
  let driftedCandidate
  for (const passage of passages) {
    if ([...passage.path].join('\u0000') !== wantedPath) continue
    // 同一章节可能被切成多段；取行号最接近 `hint` 的那个。
    if (
      driftedCandidate === undefined ||
      Math.abs(passage.line - (anchor.line ?? passage.line)) < Math.abs(driftedCandidate.line - (anchor.line ?? driftedCandidate.line))
    ) {
      driftedCandidate = passage
    }
  }
  if (driftedCandidate !== undefined) return { state: 'drifted', passage: driftedCandidate }

  // ③ 章节没了：按哈希在全文档里找（可能只是标题被改了）。
  for (const passage of passages) {
    if (hashPassage(passage.text) === anchor.hash) return { state: 'drifted', passage }
  }

  return { state: 'missing', passage: undefined }
}

/**
 * 校验一个锚点对象的形状。
 *
 * @param {unknown} value
 * @returns {string[]} 违规描述；空数组 = 合法。
 */
export function validateAnchor(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['anchor must be an object']
  const anchor = /** @type {Record<string, unknown>} */ (value)
  /** @type {string[]} */
  const issues = []
  if (typeof anchor.doc !== 'string' || anchor.doc.length === 0) issues.push('anchor.doc must be a non-empty string')
  if (!Array.isArray(anchor.path) || anchor.path.some((segment) => typeof segment !== 'string')) {
    issues.push('anchor.path must be a string array')
  }
  if (typeof anchor.hash !== 'string' || !/^[0-9a-f]{16}$/.test(anchor.hash)) {
    issues.push('anchor.hash must be 16 lowercase hex characters')
  }
  if (anchor.line !== undefined && (typeof anchor.line !== 'number' || anchor.line < 0)) {
    issues.push('anchor.line must be a non-negative number when present')
  }
  return issues
}
