/**
 * 三部分文档形态的**纯函数层**：渲染与解析。
 *
 * 设计依据：`00-设计/文档形态与工作区存储-v1.0.md` §3 / §4。
 *
 * ## 形态
 *
 * ```
 * 文件头   内容简介 / 文档关系 / 编辑历史
 * 文件内容 正文
 * 文件尾部 元评论 / 文件状态
 * ```
 *
 * ## 两条硬约束（不是风格，是机械后果）
 *
 * ### 1. 文件头三块各必须压成**一个段落**
 *
 * `docs/anchor.js` 的 `splitPassages` **以空行分段**。若「编辑历史」写成 N 行列表
 * （每行独立、中间有空行），200 次编辑就产出 200 个片段 —— 它们会挤占检索名次与
 * 注入预算，把真正有内容的段落挤出去。
 *
 * 所以这里把每一块都渲染成**一个 markdown 表格**，且**表内不出现空行**：
 * 表格整体是一个自然段 ⇒ 恒定为 **1 个片段**。于是无论编辑多少次，文件头恒定只
 * 贡献 3 个片段（见 §4.2）。
 *
 * 代价：该段文本会变长、哈希每次都变 —— 但**没有锚点锚定文件头**，所以无人受影响。
 * 换来的是"片段数量恒定"，这笔买卖是划算的。
 *
 * 直接后果：单元格里的**换行必须转义**（本模块转成 `<br>`）。一个没转义的换行
 * 会在表格中间造出空行，把 1 个片段劈成 2 个 —— 约束就在这里被破坏。
 *
 * ### 2. 编辑历史**不记 commit SHA**
 *
 * 一份记着自己 commit SHA 的文档，无法包含"写下这条记录的那个 commit"的 SHA：
 * 写进去 → 内容变 → SHA 变 → 记录过期；`commit --amend` 又会再变一次。这是循环。
 *
 * 所以每条记录只有 `序号 / 时间 / 操作 / 改了什么`。SHA 由 `git log` 提供，
 * 两者靠 **`序号` ↔ 第 N 次触碰该文件的 commit** 对应（§4.3）。
 *
 * ## 解析的立场：宽容，但不装懂
 *
 * | 情况 | 返回 |
 * |---|---|
 * | 缺某一段 | 该字段 `''` / `[]`（不是 `undefined`） |
 * | **完全没有文件头**（无 `## 内容简介`） | **`undefined`** —— 告诉调用方"这不是新形态" |
 *
 * 区分这两者是刻意的：旧文档迁移需要"认不出就说不认识"，而不是把一份旧文档
 * 解析成一份"内容简介为空"的新文档。
 *
 * 本模块**不 import `docs/store.js`**（那是旧形态的渲染/解析）。frontmatter 的
 * 序列化复用 `content/frontmatter.js`，避免把引号/转义规则复制两套。
 *
 * @module docs/shape
 */

import { FRONTMATTER_FENCE, parseMemoryFile, serializeMemoryFile } from '../content/frontmatter.js'

/** 五个分段标题（`## ` 之后的文本）。写成常量，避免调用处拼错字符串。 */
export const SHAPE_SECTIONS = /** @type {const} */ ({
  SUMMARY: '内容简介',
  RELATIONS: '文档关系',
  HISTORY: '编辑历史',
  META: '元评论',
  STATUS: '文件状态',
})

/**
 * doc frontmatter 的推荐字段顺序。
 *
 * 顺序**固定**的理由与记忆文件相同：同样的元数据必须序列化成同样的字节，
 * 否则"内容变没变"会被键序抖动污染（git 化之后尤其致命）。
 *
 * 未列出的键按字典序追加（`serializeMemoryFile` 的规则）。
 */
export const DOC_FIELD_ORDER = Object.freeze([
  'doc_id',
  'version',
  'title',
  'kind',
  'created_at',
  'updated_at',
  'source_origin',
  'source_path',
  'source_url',
  'source_repo',
])

/** 三段文件头在文档里的先后顺序。渲染与解析共用，保证两边不跑偏。 */
const HEADER_ORDER = [SHAPE_SECTIONS.SUMMARY, SHAPE_SECTIONS.RELATIONS, SHAPE_SECTIONS.HISTORY]

/** 空的表格占位文本。用它而不是空表，是为了"这一段仍有 1 个片段"且不造假数据行。 */
const EMPTY_PLACEHOLDER = '（无）'

/**
 * 单元格转义。
 *
 * 两件事，都必须做：
 *
 * 1. **换行 → `<br>`**：换行会在表格里造出空行，直接破坏"单段落"约束；
 * 2. **`|` → `\|`、`\` → `\\`**：`|` 是列分隔符，不转义会把一格劈成两格。
 *    反斜杠要先转，否则会把用户写的 `\|` 变成 `\\|`（转义两次）。
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeCell(value) {
  const text = value === undefined || value === null ? '' : String(value)
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>')
    .trim()
}

/**
 * 单元格还原（`escapeCell` 的逆）。
 *
 * `<br>` → 换行的代价：note 里若**本来就写着**字面 `<br>`，会被解析成换行。
 * 这是刻意接受的损失 —— 表格里没有别的写法能在不引入空行的前提下表达换行，
 * 而"字面 `<br>`"在这类元数据里几乎不会出现。已在测试里钉住该行为。
 *
 * @param {string} text
 * @returns {string}
 */
function unescapeCell(text) {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\\|/g, '|')
    .replace(/\\\\/g, '\\')
    .trim()
}

/**
 * 把一行表格行切成单元格（尊重 `\|` 转义）。
 *
 * 不用 `split('|')`：那会把 note 里的转义竖线也切开。
 *
 * @param {string} line
 * @returns {string[]}
 */
function splitRow(line) {
  const trimmed = line.trim()
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed
  const withoutTrailing = inner.endsWith('|') ? inner.slice(0, -1) : inner

  /** @type {string[]} */
  const cells = []
  let current = ''
  for (let index = 0; index < withoutTrailing.length; index += 1) {
    const char = withoutTrailing[index]
    if (char === '\\' && withoutTrailing[index + 1] === '|') {
      current += '\\|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current)
      current = ''
      continue
    }
    current += char
  }
  cells.push(current)
  return cells.map((cell) => unescapeCell(cell))
}

/**
 * 渲染一行编辑历史。
 *
 * **不记 SHA** —— 理由见模块头（循环）。
 *
 * @param {{ index: number, at: string, op: string, note: string }} row
 * @returns {string} 一行表格行（不以换行结尾）。
 */
export function renderHistoryRow(row) {
  return `| ${escapeCell(row.index)} | ${escapeCell(row.at)} | ${escapeCell(row.op)} | ${escapeCell(row.note)} |`
}

/**
 * 解析编辑历史表格。
 *
 * 宽容策略：**首列不是整数就跳过该行**（表头、分隔行、以及手写坏行都会被跳过）。
 * 不抛错的理由：解析一份文档不该因为一行写坏就整体失败 —— 那会让"能读"变成"读不了"，
 * 而调用方更需要能读到其余 99 行。
 *
 * @param {string} table 表格文本（可以带前后空行/杂行）。
 * @returns {{ index: number, at: string, op: string, note: string }[]}
 */
export function parseHistoryRows(table) {
  /** @type {{ index: number, at: string, op: string, note: string }[]} */
  const rows = []
  for (const line of String(table ?? '').split('\n')) {
    if (!line.trim().startsWith('|')) continue
    const cells = splitRow(line)
    if (cells.length < 4) continue
    const index = Number.parseInt(cells[0], 10)
    if (!Number.isInteger(index)) continue
    rows.push({ index, at: cells[1] ?? '', op: cells[2] ?? '', note: cells[3] ?? '' })
  }
  return rows
}

/**
 * 渲染「文档关系」表格。
 *
 * 空关系时输出 `（无）`（而不是空表）：既保住"这一段仍是 1 个片段"，
 * 又不造一行假数据去污染解析。
 *
 * @param {{ kind: string, target: string, note: string }[]} relations
 * @returns {string[]} 行数组（**不含空行** —— 这是"单段落"约束的直接体现）。
 */
function renderRelationsTable(relations) {
  if (relations.length === 0) return [EMPTY_PLACEHOLDER]
  const lines = ['| 关系 | 目标 | 说明 |', '|---|---|---|']
  for (const relation of relations) {
    lines.push(`| ${escapeCell(relation.kind)} | ${escapeCell(relation.target)} | ${escapeCell(relation.note)} |`)
  }
  return lines
}

/**
 * 渲染「编辑历史」表格。
 *
 * @param {{ index: number, at: string, op: string, note: string }[]} history
 * @returns {string[]} 行数组（**不含空行**）。
 */
function renderHistoryTable(history) {
  if (history.length === 0) return [EMPTY_PLACEHOLDER]
  const lines = ['| # | 时间 | 操作 | 改了什么 |', '|---|---|---|---|']
  for (const row of history) lines.push(renderHistoryRow(row))
  return lines
}

/**
 * 解析「文档关系」表格。
 *
 * 只认 `| 关系 | 目标 | 说明 |` 这个三列形状。`（无）` 与空文本都返回 `[]`。
 *
 * @param {string} table
 * @returns {{ kind: string, target: string, note: string }[]}
 */
function parseRelationsRows(table) {
  /** @type {{ kind: string, target: string, note: string }[]} */
  const relations = []
  for (const line of String(table ?? '').split('\n')) {
    if (!line.trim().startsWith('|')) continue
    const cells = splitRow(line)
    if (cells.length < 3) continue
    // 表头与分隔行：第一格是「关系」或全是 `-`。
    if (cells[0] === '关系' || /^-+$/.test(cells[0])) continue
    if (cells[0].length === 0) continue
    relations.push({ kind: cells[0], target: cells[1] ?? '', note: cells[2] ?? '' })
  }
  return relations
}

/**
 * 渲染一份完整的三部分文档。
 *
 * ## 输入
 *
 * ```js
 * {
 *   meta: { doc_id, version, title, ... },   // 进 YAML frontmatter，扁平键值
 *   summary: string,                          // 内容简介（单段）
 *   relations: [{ kind, target, note }],
 *   history: [{ index, at, op, note }],       // 调用方按"新→旧"给；本函数不排序
 *   body: string,                             // 正文（可含任意 markdown）
 *   metaComment: string,                      // 元评论（可用 markdown 列表）
 *   status: string                            // active|draft|stale|superseded|archived
 * }
 * ```
 *
 * **不校验 `status` 的取值**：那是校验层的职责。渲染层只负责"原样写出"，
 * 这样 round-trip 才可能逐字相等（把非法值悄悄改成 `active` 会让往返失真）。
 *
 * ## 布局
 *
 * ```
 * ---                               ← frontmatter
 * 键: 值
 * ---
 *
 * ## 内容简介
 *
 * <summary>
 *
 * ## 文档关系
 *
 * | 关系 | 目标 | 说明 |
 * |---|---|---|
 * ...
 *
 * ## 编辑历史
 *
 * | # | 时间 | 操作 | 改了什么 |
 * |---|---|---|---|
 * ...
 *
 * <body>                            ← 正文紧跟表格块之后（中间没有 `---`）
 *
 * ## 元评论
 *
 * <metaComment>
 *
 * ## 文件状态
 *
 * <status>
 * ```
 *
 * **正文前没有 `---` 分隔线**。设计样张（§3）里画了那条线，但它与 §4.2 的
 * "头部恒定 3 个片段"是矛盾的 —— 单独一行的 `---` 会在「编辑历史」路径下**再产出
 * 一个片段**。以约束为准，视觉分隔由 `## 元评论` 标题提供。
 *
 * 这条是测试逼出来的，不是先想好的（见下方 `parts.push(body)` 处的注释）。
 *
 * 正文里可以有自己的 `---`、代码块、任意 markdown：解析靠"表格块结束"定位正文，
 * 不靠分隔线。
 *
 * @param {object} input
 * @param {Record<string, unknown>} [input.meta]
 * @param {string} [input.summary]
 * @param {{ kind: string, target: string, note: string }[]} [input.relations]
 * @param {{ index: number, at: string, op: string, note: string }[]} [input.history]
 * @param {string} [input.body]
 * @param {string} [input.metaComment]
 * @param {string} [input.status]
 * @returns {string} 完整文件文本（以换行结尾）。
 */
export function renderShapedDoc(input) {
  const meta = input.meta ?? {}
  const summary = String(input.summary ?? '').trim()
  const relations = Array.isArray(input.relations) ? input.relations : []
  const history = Array.isArray(input.history) ? input.history : []
  const body = String(input.body ?? '').replace(/\r\n?/g, '\n').trim()
  const metaComment = String(input.metaComment ?? '').replace(/\r\n?/g, '\n').trim()
  const status = String(input.status ?? '').trim()

  // frontmatter 复用记忆文件那套序列化：引号、转义、键序只有一份实现。
  const frontmatter = serializeMemoryFile(meta, '', DOC_FIELD_ORDER).trimEnd()

  /** @type {string[]} */
  const parts = [frontmatter, '']

  // ── 文件头：三段，每段一个段落 ──
  const headerBlocks = [
    [SHAPE_SECTIONS.SUMMARY, summary.length > 0 ? [summary] : [EMPTY_PLACEHOLDER]],
    [SHAPE_SECTIONS.RELATIONS, renderRelationsTable(relations)],
    [SHAPE_SECTIONS.HISTORY, renderHistoryTable(history)],
  ]
  for (const [title, lines] of headerBlocks) {
    parts.push(`## ${title}`, '', .../** @type {string[]} */ (lines), '')
  }

  // ── 文件内容：正文 ──
  //
  // **正文前不写 `---` 分隔线。** 这是被测试逼出来的一个真缺陷：
  // `splitPassages` 里，单独一行的 `---` 会在前一个标题路径下**再产出一个片段** ——
  // 于是「编辑历史」变成 2 个片段，正是 §4.2 要防的事。
  //
  // 设计示例（§3 的样张）画了那条线，但样张与 §4.2 的"头部恒定 3 个片段"是矛盾的。
  // 以约束为准：正文由「编辑历史表格结束 + 空行」定位（见 `parseShapedDoc`），
  // 视觉上的分隔由 `## 元评论` 标题本身提供。
  if (body.length > 0) parts.push(body, '')

  // ── 文件尾部 ──
  parts.push(`## ${SHAPE_SECTIONS.META}`, '', metaComment.length > 0 ? metaComment : EMPTY_PLACEHOLDER, '')
  parts.push(`## ${SHAPE_SECTIONS.STATUS}`, '', status.length > 0 ? status : EMPTY_PLACEHOLDER, '')

  // 不再做"全局压缩空行"（曾经写过 `replace(/\n{3,}/g, '\n\n')`）：
  // 那会**悄悄改写正文里连续的空行**，破坏 round-trip。上面的 parts 组装本身
  // 只在块之间各插一个空行，结构上不会产出三连换行。
  return parts.join('\n').trimEnd() + '\n'
}

/**
 * 找出一行是否是指定标题（`## 标题`，允许前后空白）。
 *
 * @param {string} line
 * @param {string} title
 * @returns {boolean}
 */
function isHeading(line, title) {
  const match = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/.exec(line)
  if (match === null) return false
  return match[1].length === 2 && match[2] === title
}

/**
 * 取"从某标题开始、到下一个二级标题为止"的正文。
 *
 * @param {string[]} lines
 * @param {number} startIndex 标题所在行下标。
 * @returns {{ text: string, endIndex: number }}
 */
function sectionBody(lines, startIndex) {
  let index = startIndex + 1
  /** @type {string[]} */
  const collected = []
  while (index < lines.length) {
    if (/^\s{0,3}#{1,6}\s+/.test(lines[index])) break
    collected.push(lines[index])
    index += 1
  }
  return { text: collected.join('\n'), endIndex: index }
}

/**
 * 解析一份三部分文档。
 *
 * ## 返回
 *
 * ```js
 * { meta, summary, relations, history, body, metaComment, status }
 * ```
 *
 * - `meta`：frontmatter 的键值（解析失败给 `{}`，不抛）
 * - `summary` / `body` / `metaComment` / `status`：字符串（缺段给 `''`）
 * - `relations` / `history`：数组（缺段给 `[]`）
 * - **没有 `## 内容简介`** → `undefined`（"这不是新形态"，供旧文档迁移判定）
 *
 * ## 解析靠标题与表格结构，不靠 `---`
 *
 * 正文里允许出现 `---`，所以不能靠分隔线切正文。做法是：
 *
 * 1. 先定位**最后**一个 `## 元评论`（正文里若有同名代码块，取最后一个才安全）；
 * 2. 尾部其余部分归「文件状态」；
 * 3. 剩下的是"头 + 正文"；正文起点 = **「编辑历史」的表格块结束之后**（跳过空行、
 *    吃掉 `|` 开头的行、再跳过空行）。
 *
 * ## 已知边界（诚实登记）
 *
 * | 边界 | 后果 |
 * |---|---|
 * | 正文里出现二级标题且**名字**恰好是这五个之一 | 会被当成结构标题 |
 * | 没有「编辑历史」段 | 正文解析为 `''`（无法定位起点） |
 * | 正文第一行就是表格，且与历史表之间**没有**空行 | 会被吞进历史表 |
 *
 * 前者是"用标题当结构"的固有代价；换成"靠 `---` 定位"代价更大（正文里就能有 `---`）。
 * 后两者由渲染层保证不会发生（渲染总有那个空行）。
 *
 * @param {string} text
 * @returns {{ meta: Record<string, unknown>, summary: string, relations: { kind: string, target: string, note: string }[], history: { index: number, at: string, op: string, note: string }[], body: string, metaComment: string, status: string } | undefined}
 */
export function parseShapedDoc(text) {
  const normalized = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

  /** @type {Record<string, unknown>} */
  let meta = {}
  let rest = normalized
  if (normalized.startsWith(`${FRONTMATTER_FENCE}\n`)) {
    try {
      const parsed = parseMemoryFile(normalized)
      meta = parsed.frontmatter
      rest = parsed.body
    } catch {
      // frontmatter 坏了：不装懂，当没有元数据继续解析正文结构。
      meta = {}
      rest = normalized
    }
  }

  const lines = rest.split('\n')

  // 「没有文件头」= 认不出这是新形态。必须在任何宽容之前判断。
  if (!lines.some((line) => isHeading(line, SHAPE_SECTIONS.SUMMARY))) return undefined

  // ── 1. 尾部起点：最后一个「元评论」标题 ──
  let metaIndex = -1
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isHeading(lines[index], SHAPE_SECTIONS.META)) {
      metaIndex = index
      break
    }
  }

  let headAndBody = lines
  let metaComment = ''
  let status = ''

  if (metaIndex >= 0) {
    headAndBody = lines.slice(0, metaIndex)
    const metaSection = sectionBody(lines, metaIndex)
    metaComment = normalizePlaceholder(metaSection.text)

    // 「文件状态」在元评论之后；找不到就留空。
    let statusIndex = -1
    for (let index = metaSection.endIndex; index < lines.length; index += 1) {
      if (isHeading(lines[index], SHAPE_SECTIONS.STATUS)) {
        statusIndex = index
        break
      }
    }
    if (statusIndex >= 0) status = normalizePlaceholder(sectionBody(lines, statusIndex).text)
  }

  // ── 2. 文件头三段 ──
  /** @type {Record<string, string>} */
  const headerTexts = {}
  for (const title of HEADER_ORDER) {
    const headingIndex = headAndBody.findIndex((line) => isHeading(line, title))
    if (headingIndex < 0) {
      headerTexts[title] = ''
      continue
    }
    headerTexts[title] = sectionBody(headAndBody, headingIndex).text
  }

  // ── 3. 正文：紧跟在「编辑历史」的表格块之后 ──
  //
  // 判据是**结构性的**，不是"找某一行的样子"：
  // 跳过一个可选的空行 → 吃掉所有 `|` 开头的行（表格）→ 跳过空行 → 剩下就是正文。
  //
  // 这样即使正文自己以表格开头也不会被误吞（中间那行空行是终止信号）。
  let body = ''
  const historyHeadingInHead = headAndBody.findIndex((line) => isHeading(line, SHAPE_SECTIONS.HISTORY))
  if (historyHeadingInHead >= 0) {
    let index = historyHeadingInHead + 1
    while (index < headAndBody.length && headAndBody[index].trim().length === 0) index += 1
    // 空历史渲染成占位符 `（无）`，它属于文件头，**不能算正文开头**。
    // （这个 bug 是"空 history + 非空 body"这一组合暴露出来的。）
    if (index < headAndBody.length && headAndBody[index].trim() === EMPTY_PLACEHOLDER) {
      index += 1
      while (index < headAndBody.length && headAndBody[index].trim().length === 0) index += 1
    }
    while (index < headAndBody.length && headAndBody[index].trim().startsWith('|')) index += 1
    while (index < headAndBody.length && headAndBody[index].trim().length === 0) index += 1
    body = headAndBody.slice(index).join('\n').trim()
  }

  return {
    meta,
    summary: normalizePlaceholder(headerTexts[SHAPE_SECTIONS.SUMMARY] ?? ''),
    relations: parseRelationsRows(headerTexts[SHAPE_SECTIONS.RELATIONS] ?? ''),
    history: parseHistoryRows(headerTexts[SHAPE_SECTIONS.HISTORY] ?? ''),
    body,
    metaComment,
    status,
  }
}

/**
 * 把占位文本 `（无）` 归一成空串。
 *
 * 渲染时用占位符保持"这一段仍有内容"（1 个片段），解析时还原成"确实没有"。
 * 这是渲染与解析之间唯一的一处非逐字对应，必须成对出现 —— 所以两侧都走这个函数。
 *
 * @param {string} text
 * @returns {string}
 */
function normalizePlaceholder(text) {
  const trimmed = String(text ?? '').trim()
  return trimmed === EMPTY_PLACEHOLDER ? '' : trimmed
}