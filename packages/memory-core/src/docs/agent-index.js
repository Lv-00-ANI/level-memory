/**
 * `.agent.md` 文档索引节的**纯字符串**维护：渲染索引表格 + 原地替换该节。
 *
 * 设计依据：
 *
 * - `00-设计/文档工作区与自主整理设计-v1.0.md` §10 —— `.agent.md` 的章节组成，
 *   「文档索引」必须自动维护，且受 §10.2 的预算约束（只列「使用」层与顶层文档）。
 * - `00-设计/文档形态与工作区存储-v1.0.md` §3.2 —— 表格必须压成**单段**、表内不得有空行；
 *   §7.1 —— 该文件位于 `<workspace>/.level-memory/.agent.md`。
 *
 * 责任边界（§2.2）：本模块只负责「索引节」那一段。`## 文档索引` 之外的所有字节
 * 由文档整理服务负责，本模块**一个字节都不碰**。
 *
 * 本模块**不读盘、不写盘**：输入是文本、输出是文本。磁盘 I/O 由 `docs/agent.js`
 * 等上层完成。纯函数让"同样的输入必然得到同样的输出"可被直接测试。
 *
 * ## 三条硬约束及其理由
 *
 * ### 1. 索引表格必须是一个段落（表内不得有空行）
 *
 * `docs/anchor.js` 的 `splitPassages` **以空行分段**。整份 `.agent.md` 是「整篇注入」
 * 的（§7.2），若索引写成"每篇文档之间空一行"，N 篇文档就切出 N 个片段——它们会
 * 挤占检索名次与注入预算，把真正有内容的段落挤出去。
 *
 * 所以整张表**内部不得出现空行**：它恒定只贡献 **1 个片段**。
 * 直接后果：单元格里的换行**必须转义**（本模块转成 `<br>`）。一个未转义的换行
 * 会在表格中间造出空行，把 1 个段落劈成 2 个——约束就在那里被破坏。
 *
 * ### 2. 替换必须幂等（连续调用字节不再变化）
 *
 * 索引会被**反复刷新**：文档新增、改名、归档，每次都要重算索引节。若替换不是幂等的
 * （例如每次都多插一个空行、或把标题重新拼一遍产生细微差异），刷新 N 次后文件就会
 * 漂移出噪音 diff，git 历史被无意义提交污染，且"内容到底有没有变"变得不可判断。
 *
 * 因此替换逻辑走**同一条规范化路径**：无论旧节长什么样，都用"一个空行 + 表格 +
 * 一个空行"这一固定形状重建该节。同样的输入重复调用，输出必然逐字节相同。
 *
 * ### 3. 截断必须确定性（同样输入给同样输出）
 *
 * §10.2 要求索引只列预算内的文档，超出的截断。若排序依赖 `Array.prototype.sort` 的
 * 稳定性之外的'插入顺序'，同样的文档集合在不同调用时机（遍历顺序不同）会产出不同
 * 的列表——索引就会无故抖动。所以这里定义**全序**：`active` 优先 → 标题字典序 →
 * 路径 → 完整快照兜底。任何输入顺序都得到相同的 `selected` 顺序与 `omitted`。
 *
 * @module docs/agent-index
 */

import { ERR, memoryError } from '../contract/errors.js'

/** 「文档索引」节的二级标题文本（`## 文档索引`）。 */
export const DOC_INDEX_HEADING = '文档索引'

/**
 * 插入时的定位锚点，**按优先级排列**（需求判据 #4）。
 *
 * 没有「文档索引」节时，先找「工作区内容介绍」；没有它再找「内容简介」；
 * 两者都没有就报错，**不猜位置**——猜错位置会把索引塞进正文，比不写更糟。
 */
const INSERT_ANCHORS = Object.freeze(['工作区内容介绍', '内容简介'])

/** 表格三列的固定表头（与 §10.1 的「文档、一句话说明、状态」一致）。 */
const TABLE_HEADER = '| 文档 | 一句话 | 状态 |'
const TABLE_DIVIDER = '|---|---|---|'

/** §10.2 的默认预算：最多列多少篇。 */
const DEFAULT_MAX_ITEMS = 40

/** 视为「使用」层的 `layer` 值（技能·使用，§6.1）。 */
const USE_LAYERS = new Set(['使用', 'use'])
/** 视为「顶层文档」的 `layer` 值。 */
const TOP_LAYERS = new Set(['顶层', 'top'])

// ══════════════════════════════════════════════════════════════════
// 单元格转义
// ══════════════════════════════════════════════════════════════════

/**
 * 单元格转义。
 *
 * 三件事，缺一不可：
 *
 * 1. **换行 → `<br>`**：换行会在表格里造出空行，直接破坏"单段落"约束（硬约束 1）；
 * 2. **`|` → `\|`、`\` → `\\`**：`|` 是列分隔符，不转义会把一格劈成两格；反斜杠
 *    要先转，否则会把用户写的 `\|` 变成 `\\|`（转义两次）。
 * 3. **`\r\n` / `\r` 先归一成 `\n`**：否则残留的 `\r` 也是控制字符。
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
 * 把路径包成 markdown 链接目标。
 *
 * 用尖括号包裹（`[text](<path with spaces>)`），这样路径含空格也不会把链接截断；
 * 同时把尖括号本身编码掉，避免提前闭合。路径里的换行压成空格（路径不该有换行）。
 *
 * @param {string} path
 * @returns {string}
 */
function linkTarget(path) {
  const text = String(path ?? '').replace(/\r?\n/g, ' ')
  return `<${text.replace(/</g, '%3C').replace(/>/g, '%3E')}>`
}

// ══════════════════════════════════════════════════════════════════
// 选择：过滤 + 确定性排序 + 截断
// ══════════════════════════════════════════════════════════════════

/**
 * 归一化一篇文档的 `layer`。
 *
 * `layer` 缺省（`undefined` / `null` / 空串）一律视为**顶层文档**——默认文档就是
 * 顶层主题文档，只有技能等才显式标注层级。
 *
 * @param {{ layer?: unknown }} doc
 * @returns {string}
 */
function normalizeLayer(doc) {
  const layer = doc?.layer
  if (layer === undefined || layer === null) return '顶层'
  const text = String(layer).trim()
  return text.length === 0 ? '顶层' : text
}

/**
 * 这篇文档是否该进索引（§10.2：只列「使用」层与顶层文档）。
 *
 * 「暂存」「归档」等层级明确不注入（§2.1），自然也不进索引。
 *
 * @param {{ layer?: unknown }} doc
 * @returns {boolean}
 */
function isIndexable(doc) {
  const layer = normalizeLayer(doc)
  return TOP_LAYERS.has(layer) || USE_LAYERS.has(layer)
}

/**
 * 状态档位：`active` 优先，其余一档。
 *
 * @param {unknown} status
 * @returns {number}
 */
function statusRank(status) {
  return String(status ?? '').trim() === 'active' ? 0 : 1
}

/**
 * 无本地化依赖的字符串比较（UTF-16 码元序）。
 *
 * 刻意**不用** `localeCompare`：它受 ICU / 区域设置影响，换台机器可能给出不同顺序，
 * 那样"同样输入给同样输出"就不成立了。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareText(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * 完整快照：当标题、路径、状态都相同，用它给出最后一级全序，
 * 保证排序结果与输入顺序无关（硬约束 3）。
 *
 * @param {object} doc
 * @returns {string}
 */
function snapshot(doc) {
  return JSON.stringify({
    title: doc?.title ?? '',
    path: doc?.path ?? '',
    status: doc?.status ?? '',
    layer: doc?.layer ?? '',
  })
}

/**
 * 文档的全序比较器：`active` 优先 → 标题字典序 → 路径 → 完整快照。
 *
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
function compareDocs(a, b) {
  const rankDiff = statusRank(a.status) - statusRank(b.status)
  if (rankDiff !== 0) return rankDiff

  const titleDiff = compareText(String(a.title ?? ''), String(b.title ?? ''))
  if (titleDiff !== 0) return titleDiff

  const pathDiff = compareText(String(a.path ?? ''), String(b.path ?? ''))
  if (pathDiff !== 0) return pathDiff

  return compareText(snapshot(a), snapshot(b))
}

/**
 * 按 §10.2 的预算挑选要列进索引的文档。
 *
 * @param {object} input
 * @param {{ title?: unknown, path?: unknown, status?: unknown, layer?: unknown }[]} [input.docs]
 * @param {number} [input.maxItems] 最多列多少篇；缺省或非法时用 40。
 * @returns {{ selected: object[], omitted: number }}
 *   `selected` 是已排序、已截断的**新数组**（不改动入参）；`omitted > 0` 表示还有
 *   多少篇被预算挡在外面。
 */
export function selectIndexedDocs({ docs, maxItems = DEFAULT_MAX_ITEMS } = {}) {
  const list = Array.isArray(docs) ? docs.filter((doc) => doc !== null && typeof doc === 'object') : []
  const eligible = list.filter(isIndexable)
  // 先复制再排序：不污染调用方传进来的数组（纯函数应有的礼貌）。
  const sorted = [...eligible].sort(compareDocs)

  const limit = Number.isInteger(maxItems) && maxItems >= 0 ? maxItems : DEFAULT_MAX_ITEMS
  const selected = sorted.slice(0, limit)
  const omitted = sorted.length - selected.length
  return { selected, omitted }
}

// ══════════════════════════════════════════════════════════════════
// 渲染：把选中的文档画成一张单段表格
// ══════════════════════════════════════════════════════════════════

/**
 * 渲染一行文档。
 *
 * 列映射（输入字段恰好三枚，与三列一一对应）：
 *
 * | 列 | 取值 | 说明 |
 * |---|---|---|
 * | 文档 | `path`（渲染为链接；缺 `path` 时退化为 `title`） | 文档在哪 |
 * | 一句话 | `title`（若显式提供 `summary` 则优先用它） | 文档讲什么 |
 * | 状态 | `status` | 文件状态（§3.3） |
 *
 * @param {{ title?: unknown, path?: unknown, status?: unknown, summary?: unknown }} doc
 * @returns {string} 一行表格行（不以换行结尾）。
 */
function renderDocRow(doc) {
  const path = doc.path === undefined || doc.path === null ? '' : String(doc.path).trim()
  const title = doc.title
  const summaryText =
    doc.summary !== undefined && doc.summary !== null && String(doc.summary).trim().length > 0
      ? doc.summary
      : title

  const docCell = path.length > 0 ? `[${escapeCell(path)}](${linkTarget(path)})` : escapeCell(title)
  return `| ${docCell} | ${escapeCell(summaryText)} | ${escapeCell(doc.status)} |`
}

/**
 * 渲染「文档索引」表格（**不含**周围空行，内部**不含**空行）。
 *
 * 内部会先经过 {@link selectIndexedDocs} 的预算挑选，因此传进来的可以是全量文档；
 * 超出 `maxItems` 的部分会被截断，并在表格末尾补一行提示。
 *
 * @param {object} input
 * @param {{ title?: unknown, path?: unknown, status?: unknown, layer?: unknown, summary?: unknown }[]} [input.docs]
 * @param {number} [input.maxItems]
 * @returns {string} 一个 markdown 表格；行与行之间只有一个 `\n`，绝无空行。
 */
export function renderDocIndex({ docs, maxItems = DEFAULT_MAX_ITEMS } = {}) {
  const { selected, omitted } = selectIndexedDocs({ docs, maxItems })

  /** @type {string[]} */
  const lines = [TABLE_HEADER, TABLE_DIVIDER]
  for (const doc of selected) lines.push(renderDocRow(doc))

  if (omitted > 0) {
    // 提示行也走表格行，**不另起段落**——否则又会在表格后造出一个片段。
    lines.push(`| （另有 ${omitted} 篇未列出，请用文档查询工具） |  |  |`)
  }

  return lines.join('\n')
}

// ══════════════════════════════════════════════════════════════════
// 替换：定位 `## 文档索引` 节并原地重建
// ══════════════════════════════════════════════════════════════════

/** 匹配一行标题（允许 0–3 个前导空格）。 */
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/

/**
 * 解析一行标题。
 *
 * @param {string} line
 * @returns {{ level: number, text: string } | undefined}
 */
function headingOf(line) {
  const match = HEADING_RE.exec(line)
  if (match === null) return undefined
  return { level: match[1].length, text: match[2] }
}

/**
 * 找某个二级标题所在行下标；找不到返回 `-1`。
 *
 * 只认**二级**标题（`## `）且文本**完全相等**——`## 文档索引服务` 这种不算命中。
 *
 * @param {string[]} lines
 * @param {string} title
 * @returns {number}
 */
function findSectionHeading(lines, title) {
  for (let index = 0; index < lines.length; index += 1) {
    const heading = headingOf(lines[index])
    if (heading !== undefined && heading.level === 2 && heading.text === title) return index
  }
  return -1
}

/**
 * 求某节正文的结束位置（下一个一级/二级标题的下标，或文件末尾）。
 *
 * 用 `level <= 2` 作为边界：节正文里允许出现 `###` 子标题，它属于本节；
 * `##` 及以上才是下一节的开始。
 *
 * @param {string[]} lines
 * @param {number} headingIndex
 * @returns {number}
 */
function sectionEnd(lines, headingIndex) {
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const heading = headingOf(lines[index])
    if (heading !== undefined && heading.level <= 2) return index
  }
  return lines.length
}

/**
 * 把外部传入的 `indexTable` 规范化成"无空行"的表格行数组。
 *
 * 目的有二：一是强制满足"表格内部不得有空行"（即便调用方手滑塞了空行，也会被抹掉）；
 * 二是让替换走固定形状，从而保证幂等。空输入退化为一张只有表头与分隔线的空表。
 *
 * @param {unknown} indexTable
 * @returns {string[]}
 */
function normalizeTableLines(indexTable) {
  const normalized = String(indexTable ?? '').replace(/\r\n?/g, '\n')
  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0)
  return lines.length > 0 ? lines : [TABLE_HEADER, TABLE_DIVIDER]
}

/**
 * 把 `.agent.md` 的 `## 文档索引` 一节整体替换为 `indexTable`。
 *
 * ## 行为
 *
 * - **存在该节**：只替换标题行之后、下一个 `##` 标题之前的内容；标题行及其余各节
 *   的字节**原样保留**。
 * - **不存在该节**：先找 `## 工作区内容介绍`；没有则找 `## 内容简介`；插到该节正文
 *   之后、下一个标题之前。两者都没有则抛 `E_INVALID_REQUEST`——**不猜位置**。
 * - **幂等**：无论旧节长什么样，都重建成「一个空行 + 表格 + 一个空行」的固定形状，
 *   所以同样输入重复调用，输出逐字节相同。
 *
 * 换行风格跟随输入（CRLF 输入仍输出 CRLF），以免"其它字节不变"被破坏。
 *
 * @param {object} input
 * @param {unknown} [input.text] `.agent.md` 的完整文本。
 * @param {unknown} [input.indexTable] {@link renderDocIndex} 产出的表格。
 * @returns {string} 替换后的完整文本。
 * @throws {import('../contract/errors.js').MemoryError} 定位不到插入锚点时抛 `E_INVALID_REQUEST`。
 */
export function replaceDocIndexSection({ text, indexTable } = {}) {
  const raw = String(text ?? '')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  // 统一成 `\n` 处理；最后再按原风格拼回去。
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const tableLines = normalizeTableLines(indexTable)

  const existing = findSectionHeading(lines, DOC_INDEX_HEADING)
  if (existing >= 0) {
    const end = sectionEnd(lines, existing)
    // 固定形状：标题行 → 空行 → 表格 → 空行 → 下一节标题。
    const body = ['', ...tableLines, '']
    const next = [...lines.slice(0, existing + 1), ...body, ...lines.slice(end)]
    return next.join(eol)
  }

  // ── 插入：按优先级找定位锚点 ──
  let anchor = -1
  for (const title of INSERT_ANCHORS) {
    anchor = findSectionHeading(lines, title)
    if (anchor >= 0) break
  }
  if (anchor < 0) {
    const wanted = INSERT_ANCHORS.map((title) => `「${title}」`).join(' 或 ')
    throw memoryError(
      ERR.INVALID_REQUEST,
      `无法确定「${DOC_INDEX_HEADING}」节的插入位置：缺少 ${wanted} 节，拒绝猜测位置。`,
    )
  }

  const insertAt = sectionEnd(lines, anchor)
  /** @type {string[]} */
  const block = [`## ${DOC_INDEX_HEADING}`, '', ...tableLines, '']
  // 保证插入块与上一节之间恰有一个空行：上一行不是空行时补一个。
  if (insertAt > 0 && lines[insertAt - 1].trim() !== '') block.unshift('')

  const next = [...lines.slice(0, insertAt), ...block, ...lines.slice(insertAt)]
  return next.join(eol)
}
