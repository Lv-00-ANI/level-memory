/**
 * 内容层 —— markdown + frontmatter 是**唯一真相**。
 *
 * ## 为什么这一层是 K1 的核心
 *
 * 统一设计把存储真相从"sqlite 单文件"改成"文本文件 + 可丢弃索引"，理由只有一条：
 * 旧的形态里，**删掉 `memory.db` 就是删掉全部记忆**。那是不可接受的单点。
 *
 * 所以这一层的契约是：
 * 1. 每条记忆是一个 `.md` 文件，frontmatter 存结构化字段，正文是内容；
 * 2. 文件能独立解析出完整记录（不依赖索引）；
 * 3. 写文件必须**原子**（临时文件 + rename），断电不会留下半个文件；
 * 4. 索引只从文件派生，随时可重建。
 *
 * ## frontmatter 格式
 *
 * 刻意用一个**极小的 YAML 子集**（`key: value`、`key: [a, b]`、`key: |` 多行），
 * 而不是引一个 YAML 库——零依赖是硬约束（设计 C2）。
 * 解析器只认这个子集，认不出来就**报错而不是猜**：静默解析错会让记忆内容
 * 在无人察觉的情况下损坏，那比直接报错危险得多。
 *
 * @module content/frontmatter
 */

import { normalizeFacets } from '../contract/types.js'

/** frontmatter 分隔符。 */
export const FRONTMATTER_FENCE = '---'

/**
 * 一条记忆的文件表示。
 *
 * @typedef {object} MemoryFile
 * @property {Record<string, unknown>} frontmatter 结构化字段（已解析）。
 * @property {string} body 正文（不含 frontmatter）。
 */

/**
 * 把值序列化成 frontmatter 里的一行。
 *
 * 规则：
 * - 字符串：含特殊字符时用双引号并转义；
 * - 数字 / 布尔：原样；
 * - 数组：`[a, b]`，元素按字符串规则处理；
 * - `undefined` / `null`：**不输出**（frontmatter 是稀疏的，没值就不写行）。
 *
 * @param {unknown} value
 * @returns {string | undefined} 序列化后的值文本；`undefined` 表示不输出。
 */
function serializeValue(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`frontmatter cannot store non-finite number ${String(value)}`)
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    const parts = value.map((item) => {
      if (typeof item !== 'string') throw new TypeError(`frontmatter arrays must hold strings, got ${typeof item}`)
      return quoteIfNeeded(item)
    })
    return `[${parts.join(', ')}]`
  }
  if (typeof value === 'string') return quoteIfNeeded(value)
  // 对象不写进 frontmatter：需要结构化数据时用多条扁平字段，避免实现半个 YAML。
  throw new TypeError(`frontmatter cannot store ${typeof value}; flatten it or use a separate file`)
}

/**
 * 需要加引号的字符串就加引号。
 *
 * 判据：空串、首尾空白、含 `#`/`:`/`[`/`]`/`,`/引号/换行、或看起来像布尔/数字。
 *
 * @param {string} text
 * @returns {string}
 */
function quoteIfNeeded(text) {
  if (text.length === 0) return '""'
  const needsQuote =
    /^\s|\s$/.test(text) ||
    /[#:[\]{},"'\n\r\t]/.test(text) ||
    /^(true|false|null|~)$/i.test(text) ||
    /^-?\d+(\.\d+)?$/.test(text)
  if (!needsQuote) return text
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}

/**
 * 序列化整个文件。
 *
 * 字段顺序**固定**：固定顺序让"内容是否变化"的比较不因键序抖动而误判，
 * 这对 Git 事件层（内容寻址）尤其重要——同样的记录必须序列化成同样的字节。
 *
 * @param {Record<string, unknown>} frontmatter
 * @param {string} body
 * @param {readonly string[]} [fieldOrder] 键顺序；未列出的键按字典序追加。
 * @returns {string} 完整文件文本（以换行结尾）。
 */
export function serializeMemoryFile(frontmatter, body, fieldOrder) {
  const order = fieldOrder ?? DEFAULT_FIELD_ORDER
  const keys = Object.keys(frontmatter)
  const ordered = [
    ...order.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !order.includes(key)).sort(),
  ]

  const lines = [FRONTMATTER_FENCE]
  for (const key of ordered) {
    const text = serializeValue(frontmatter[key])
    if (text === undefined) continue
    lines.push(`${key}: ${text}`)
  }
  lines.push(FRONTMATTER_FENCE)

  const trimmedBody = body.endsWith('\n') ? body : `${body}\n`
  return `${lines.join('\n')}\n${trimmedBody}`
}

/**
 * 默认字段顺序：人工可读性最高的顺序。
 *
 * 身份在前、生命周期次之、检索分类再次、元数据最后。
 */
export const DEFAULT_FIELD_ORDER = Object.freeze([
  'memory_id',
  'version',
  'content_hash',
  'kind',
  'status',
  'valid_from',
  'valid_until',
  'believed_at',
  'forgotten_reason',
  'facets',
  'gaze',
  'concept_id',
  'label',
  'scope',
  'scope_key',
  'superseded_by',
  'weight',
  'reinforce_count',
  'pin',
  'sensitive',
  'tags',
  'related',
  'source_session',
  'created_turn',
  'created_at',
  'updated_at',
  // 形态档：随记录落盘，索引重建时可原样恢复（不必重算——LLM 修正过的档位
  // 可能与确定性初判不同，重算会丢掉模型判断）。
  'length_tier',
  'structure_tier',
  'body_tokens',
  // 来源位点：这条记忆指向哪份文档的哪一段（文档层的索引卡片）。
  // 空 = 这是一条独立记忆（没有文档可指向），仍然是合法状态。
  'source_doc',
  'source_anchor',
])

/**
 * 解析一个记忆文件。
 *
 * 严格：认不出来就抛错。理由见模块头——猜错的代价远大于报错。
 *
 * @param {string} text 文件全文。
 * @returns {MemoryFile}
 * @throws {TypeError} frontmatter 不合法。
 */
export function parseMemoryFile(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith(`${FRONTMATTER_FENCE}\n`)) {
    throw new TypeError('memory file must start with a "---" frontmatter fence')
  }
  const rest = normalized.slice(FRONTMATTER_FENCE.length + 1)
  const closing = rest.indexOf(`\n${FRONTMATTER_FENCE}`)
  if (closing < 0) {
    throw new TypeError('memory file has no closing frontmatter fence')
  }
  const block = rest.slice(0, closing)
  const body = rest.slice(closing + FRONTMATTER_FENCE.length + 1).replace(/^\n/, '')

  /** @type {Record<string, unknown>} */
  const frontmatter = {}
  for (const line of block.split('\n')) {
    if (line.trim().length === 0) continue
    const colon = line.indexOf(':')
    if (colon <= 0) throw new TypeError(`malformed frontmatter line: ${JSON.stringify(line)}`)
    const key = line.slice(0, colon).trim()
    const raw = line.slice(colon + 1).trim()
    frontmatter[key] = parseValue(key, raw)
  }

  return { frontmatter, body }
}

/**
 * 解析一个值。
 * @param {string} key 用于错误消息定位。
 * @param {string} raw
 * @returns {string | number | boolean | string[]}
 */
function parseValue(key, raw) {
  if (raw.startsWith('[')) {
    if (!raw.endsWith(']')) throw new TypeError(`frontmatter "${key}" has an unclosed array`)
    const inner = raw.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitArray(inner, key).map((item) => unquote(item))
  }
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) throw new TypeError(`frontmatter "${key}" has an unclosed quote`)
    return unquote(raw)
  }
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10)
  if (/^-?\d+\.\d+$/.test(raw)) return Number.parseFloat(raw)
  return raw
}

/**
 * 按逗号切分数组，但尊重引号内的逗号。
 * @param {string} inner
 * @param {string} key
 * @returns {string[]}
 */
function splitArray(inner, key) {
  /** @type {string[]} */
  const parts = []
  let current = ''
  let inQuote = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && inQuote) {
      current += ch
      current += inner[i + 1] ?? ''
      i += 1
      continue
    }
    if (ch === '"') {
      inQuote = !inQuote
      current += ch
      continue
    }
    if (ch === ',' && !inQuote) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (inQuote) throw new TypeError(`frontmatter "${key}" array has an unclosed quote`)
  if (current.trim().length > 0) parts.push(current.trim())
  return parts
}

/**
 * 去掉引号并反转义。
 * @param {string} text
 * @returns {string}
 */
function unquote(text) {
  if (!text.startsWith('"')) return text
  const inner = text.slice(1, -1)
  return inner
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
}

/**
 * 把 frontmatter 归一成一条**记录元数据**（不含正文）。
 *
 * 这一步做两件事：
 * 1. 补齐默认值（老文件缺字段时不让上层到处判空）；
 * 2. 校验关键字段（`memory_id` / `kind` / `facets` 与 `gaze` 的一致性）。
 *
 * @param {Record<string, unknown>} frontmatter
 * @returns {Record<string, unknown>}
 * @throws {TypeError}
 */
export function normalizeFrontmatter(frontmatter) {
  const memoryId = frontmatter.memory_id
  if (typeof memoryId !== 'string' || !memoryId.startsWith('mem_')) {
    throw new TypeError(`frontmatter.memory_id must look like "mem_...", got ${JSON.stringify(memoryId)}`)
  }

  const version = frontmatter.version
  if (!Number.isInteger(version) || /** @type {number} */ (version) < 1) {
    throw new TypeError(`frontmatter.version must be a positive integer, got ${JSON.stringify(version)}`)
  }

  const facets = normalizeFacets(/** @type {string[]} */ (Array.isArray(frontmatter.facets) ? frontmatter.facets : []))

  // gaze 与 facets 必须一致：有 facets 才可能"入格"，没 facets 就是要素。
  const declaredGaze = frontmatter.gaze
  const expectedGaze = facets.length > 0 ? 'up' : 'none'
  if (declaredGaze !== undefined && declaredGaze !== expectedGaze) {
    throw new TypeError(
      `frontmatter.gaze is "${String(declaredGaze)}" but facets imply "${expectedGaze}"; ` +
        'gaze must follow facets (an element without facets cannot be captured as a concept)',
    )
  }

  return {
    ...frontmatter,
    facets,
    gaze: expectedGaze,
    tags: normalizeFacets(/** @type {string[]} */ (Array.isArray(frontmatter.tags) ? frontmatter.tags : [])),
    related: Array.isArray(frontmatter.related) ? frontmatter.related.filter((x) => typeof x === 'string') : [],
    weight: typeof frontmatter.weight === 'number' ? frontmatter.weight : 1,
    reinforce_count: typeof frontmatter.reinforce_count === 'number' ? frontmatter.reinforce_count : 0,
    pin: frontmatter.pin === true,
    sensitive: frontmatter.sensitive === true,
    created_turn: typeof frontmatter.created_turn === 'number' ? frontmatter.created_turn : 0,
  }
}
