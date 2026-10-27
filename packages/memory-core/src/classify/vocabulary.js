/**
 * 词汇表整理 —— 让 LLM 归并长尾原子，使词表**收敛**而不是膨胀。
 *
 * ## 问题
 *
 * facets 是自由标注的。LLM 每次写入都可能造一个新原子：`临时:调试`、
 * `临时:排查`、`临时:定位问题`。三个意思一样、各只出现一次。
 *
 * 后果不在存储（多几行不碍事），而在**概念格**：
 *
 * - 每个只覆盖一条记忆的原子会造出一个"只包含一条"的概念；
 * - 概念数从 20 涨到几百，绝大多数没有分类价值；
 * - 检索时"这个概念的同类记忆"永远是那一条——等于没有分类。
 *
 * ## 解法：归并，而不是限制
 *
 * 早先的做法是"限制原子数量/长度"，那会把长文本挡在门外（见 `shape/classify`
 * 的说明）。这里换成**事后归并**：
 *
 * 1. 统计每个原子的出现次数（长尾 = 只出现 1~2 次）；
 * 2. 让 LLM 判断哪些长尾原子与已有原子**同义**；
 * 3. 把同义的记成一条**归并记忆**（`facets: ['ns:merge']`），正文写
 *    `目标原子 ← 源原子 | 源原子`；
 * 4. 分类时先做归并映射，再构建格。
 *
 * 归并本身也是记忆：可审计、可回滚（废除一条归并记忆就恢复）、
 * 可解释（"为什么这两个原子被合并"有记录）。
 *
 * ## 与别名表的区别
 *
 * | | 别名（`ns:alias`） | 归并（`ns:merge`） |
 * |---|---|---|
 * | 映射的是 | 自然语言**说法** → 属性值 | 属性**原子** → 属性原子 |
 * | 用在 | 查询路由（`matchText`） | 概念构建（`ClassificationEngine.build`） |
 * | 例子 | "包管理器" → `pnpm` | `临时:排查` → `task:debug` |
 *
 * 两者都是"把相似的东西收敛到一个"，但作用在不同的层：
 * 别名让**查询**找得到，归并让**格**不碎。
 *
 * @module classify/vocabulary
 */

import { normalizeFacets } from '../contract/types.js'

/** 归并记忆的标记 facet。 */
export const MERGE_FACET = 'ns:merge'

/** 一个原子出现几次以上算"常见"（不参与归并建议）。 */
export const FREQUENT_THRESHOLD = 3

const TARGET_SEPARATOR = '←'
const SOURCE_SEPARATOR = '|'

/**
 * 统计原子的出现次数。
 *
 * @param {readonly Record<string, unknown>[]} records
 * @returns {Map<string, number>}
 */
export function countAtoms(records) {
  /** @type {Map<string, number>} */
  const counts = new Map()
  for (const record of records) {
    if (String(record.status ?? 'active') !== 'active') continue
    const facets = Array.isArray(record.facets) ? normalizeFacets(record.facets.map(String)) : []
    for (const atom of facets) counts.set(atom, (counts.get(atom) ?? 0) + 1)
  }
  return counts
}

/**
 * 挑出"长尾"原子（出现次数少于阈值）。
 *
 * 只有长尾才值得归并：一个出现了 20 次的原子是用户词汇的真实组成部分，
 * 把它并进别处会丢失区分度。
 *
 * @param {Map<string, number>} counts
 * @param {number} [threshold]
 * @returns {{ atom: string, count: number }[]} 按 count 升序、atom 升序。
 */
export function longTailAtoms(counts, threshold = FREQUENT_THRESHOLD) {
  /** @type {{ atom: string, count: number }[]} */
  const tail = []
  for (const [atom, count] of counts) {
    if (count < threshold) tail.push({ atom, count })
  }
  return tail.sort((a, b) => (a.count !== b.count ? a.count - b.count : a.atom < b.atom ? -1 : 1))
}

/**
 * 解析归并记忆的正文。
 *
 * 语法：`<目标原子> ← <源原子1> | <源原子2>`
 *
 * @param {string} body
 * @returns {{ target: string, sources: string[] } | undefined}
 */
export function parseMergeBody(body) {
  const text = String(body ?? '').trim()
  if (text.length === 0) return undefined
  const at = text.indexOf(TARGET_SEPARATOR)
  if (at <= 0) return undefined

  const target = text.slice(0, at).trim()
  if (target.length === 0) return undefined

  const sources = text
    .slice(at + TARGET_SEPARATOR.length)
    .split(SOURCE_SEPARATOR)
    .map((source) => source.trim())
    .filter((source) => source.length > 0)

  if (sources.length === 0) return undefined
  // 目标不能把自己并进去（会造出自环）。
  return { target, sources: sources.filter((source) => source !== target) }
}

/**
 * 渲染归并记忆的正文。
 *
 * @param {string} target
 * @param {readonly string[]} sources
 * @returns {string}
 */
export function renderMergeBody(target, sources) {
  const clean = [...new Set(sources.map((source) => String(source).trim()).filter((source) => source.length > 0))]
  const effective = clean.filter((source) => source !== target)
  if (effective.length === 0) throw new TypeError('a merge entry needs at least one source distinct from the target')
  return `${String(target).trim()} ${TARGET_SEPARATOR} ${effective.join(` ${SOURCE_SEPARATOR} `)}`
}

/**
 * 从记录里构建归并映射（源原子 → 目标原子）。
 *
 * **处理链式归并**：如果 `a → b` 且 `b → c`，那么 `a` 应当映射到 `c`。
 * 用路径压缩 + 环检测（`a → b` 且 `b → a` 是非法数据，取其中一个并停止）。
 *
 * @param {readonly Record<string, unknown>[]} records
 * @returns {Map<string, string>}
 */
export function mergesFromRecords(records) {
  /** @type {Map<string, string>} */
  const direct = new Map()

  for (const record of records) {
    const facets = Array.isArray(record.facets) ? normalizeFacets(record.facets.map(String)) : []
    if (!facets.includes(MERGE_FACET)) continue
    if (String(record.status ?? 'active') !== 'active') continue

    const parsed = parseMergeBody(String(record.body ?? ''))
    if (parsed === undefined) continue
    for (const source of parsed.sources) {
      // 第一条生效：后写的同源归并不覆盖先写的（避免"整理两次结果不同"）。
      if (!direct.has(source)) direct.set(source, parsed.target)
    }
  }

  // 路径压缩：跟到底，遇环即停。
  /** @type {Map<string, string>} */
  const resolved = new Map()
  for (const start of direct.keys()) {
    let current = start
    /** @type {Set<string>} */
    const seen = new Set([start])
    for (;;) {
      const next = direct.get(current)
      if (next === undefined || seen.has(next)) break
      seen.add(next)
      current = next
    }
    if (current !== start) resolved.set(start, current)
  }
  return resolved
}

/**
 * 把归并映射应用到一组 facets 上。
 *
 * 归并后可能产生重复（`a` 与 `b` 都归到 `c`），去重；顺序保持稳定。
 *
 * @param {readonly string[]} facets
 * @param {Map<string, string>} merges
 * @returns {string[]}
 */
export function applyMerges(facets, merges) {
  if (merges.size === 0) return [...facets]
  /** @type {Set<string>} */
  const out = new Set()
  for (const facet of facets) out.add(merges.get(facet) ?? facet)
  return [...out]
}

/**
 * 构造给 LLM 的归并建议提示词。
 *
 * 只喂**长尾原子**与**常见原子**（后者作为归并目标候选）。
 * 不喂全部记忆正文——那太贵，而且判断同义只需要原子本身。
 *
 * @param {object} input
 * @param {{ atom: string, count: number }[]} input.tail 长尾原子。
 * @param {{ atom: string, count: number }[]} input.common 常见原子（归并目标候选）。
 * @returns {string}
 */
export function buildMergePrompt(input) {
  const tailLines = input.tail.map((entry) => `- ${entry.atom} (出现 ${entry.count} 次)`)
  const commonLines = input.common.map((entry) => `- ${entry.atom} (出现 ${entry.count} 次)`)

  return [
    '你在整理一个记忆系统的属性词表（facets）。',
    '',
    '## 问题',
    '',
    'facets 是自由标注的，久而久之会出现大量"意思相同但写法不同"的原子，',
    '比如 `临时:调试`、`临时:排查`、`临时:定位问题`。',
    '每个只出现一两次的原子会造出一个只包含一条记忆的概念，让分类失去意义。',
    '',
    '## 长尾原子（出现次数少，是归并的**候选来源**）',
    '',
    ...(tailLines.length > 0 ? tailLines : ['（无）']),
    '',
    '## 常见原子（出现次数多，是归并的**目标**）',
    '',
    ...(commonLines.length > 0 ? commonLines : ['（无）']),
    '',
    '## 你要做的事',
    '',
    '找出上面长尾原子里**与已有常见原子同义**的那些，给出归并建议。',
    '',
    '规则：',
    '1. 只在**确实同义**时归并。宁可少并，不要错并——错并会让检索丢区分度。',
    '2. 目标必须是上面"常见原子"列表里已有的原子，不要造新原子。',
    '3. 一个长尾原子最多归并到一个目标。',
    '4. 如果看不出哪个同义，就不要提这条建议。',
    '5. 完全没有可归并的，返回空数组。',
    '',
    '## 输出格式',
    '',
    '只输出**一行 JSON**，不要 markdown 代码块，不要解释：',
    '`[{"source": "临时:排查", "target": "task:debug", "reason": "都是定位问题的意思"}]`',
  ].join('\n')
}

/**
 * 解析模型给出的归并建议。
 *
 * 严格校验：目标必须是已知的常见原子（不让模型造新原子），
 * 源不能是目标本身。
 *
 * @param {string} text 模型输出。
 * @param {ReadonlySet<string>} allowedTargets 允许作为目标的原子集合。
 * @returns {{ source: string, target: string, reason: string }[]}
 */
export function parseMergeSuggestions(text, allowedTargets) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return []

  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)
  const candidate = fenced !== null ? fenced[1].trim() : raw

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('[')
    const end = candidate.lastIndexOf(']')
    if (start < 0 || end <= start) return []
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1))
    } catch {
      return []
    }
  }

  if (!Array.isArray(parsed)) return []

  /** @type {{ source: string, target: string, reason: string }[]} */
  const out = []
  /** @type {Set<string>} */
  const seenSources = new Set()
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const source = typeof entry.source === 'string' ? entry.source.trim() : ''
    const target = typeof entry.target === 'string' ? entry.target.trim() : ''
    if (source.length === 0 || target.length === 0) continue
    if (source === target) continue
    // 目标必须已存在：不让模型借整理之名造新原子。
    if (!allowedTargets.has(target)) continue
    // 一个源只能归并到一个目标。
    if (seenSources.has(source)) continue
    seenSources.add(source)
    out.push({ source, target, reason: typeof entry.reason === 'string' ? entry.reason.trim() : '' })
  }
  return out
}
