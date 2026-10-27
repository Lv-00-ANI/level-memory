/**
 * 别名记忆 —— 把"哪些说法指同一个东西"存成记忆库里的内容，由 LLM 维护。
 *
 * ## 为什么别名该是记忆而不是代码常量
 *
 * 早先 `DEFAULT_ALIASES` 是写死在代码里的对象。它有两个没法解决的毛病：
 *
 * 1. **永远覆盖不全**：每出现一种新说法就要改一次代码、发一次版本；
 * 2. **不知道用户的词汇**：代码作者不知道用户管"装依赖"叫"拉包"还是"装库"。
 *
 * 而这两点正是 LLM 擅长的：它能看到记忆库里**实际出现过什么说法**，
 * 也能判断两种说法是不是同一个意思。
 *
 * 把别名存成记忆之后，它自动获得了这个系统已有的全部保障：
 *
 * | 保障 | 怎么来的 |
 * |---|---|
 * | 写入闸门 | 别名也过四态，垃圾别名进不来（`bypassGate` 只给整理路径用） |
 * | 版本与历史 | 改别名产生新版本，旧版本文件保留 |
 * | 审计 | 谁在什么时候加的、加的什么，都进事件与闸门审计 |
 * | 可重建 | 索引删了，从 markdown 重算即可 |
 *
 * ## 存储形态
 *
 * 一条别名记忆 = 一个**目标值**及其全部说法：
 *
 * ```
 * kind: fact
 * facets: [ns:alias]
 * 正文: pnpm ← 包管理器 | 装依赖 | 依赖管理 | 拉包
 * ```
 *
 * `facets: ['ns:alias']` 让所有别名记忆聚在同一个小概念下，
 * 一次查询就能全取出来（也便于"列出全部别名"这种维护操作）。
 *
 * ## 与代码内别名表的关系
 *
 * **两者合并使用**：代码内的是"出厂默认"（常见说法，装了就能用），
 * 记忆里的是"运行期补充"（这个用户的实际说法）。
 * 合并时**记忆优先**——它是针对这个用户校准过的。
 *
 * @module classify/aliases
 */

import { normalizeFacets } from '../contract/types.js'
import { DEFAULT_ALIASES } from './atoms.js'

/** 别名记忆的标记 facet。 */
export const ALIAS_FACET = 'ns:alias'

/** 别名条目的分隔符（正文语法）。 */
const TARGET_SEPARATOR = '←'
const PHRASE_SEPARATOR = '|'

/**
 * 把一条别名记忆的正文解析成 `{ target, phrases }`。
 *
 * 语法：`<目标值> ← <说法1> | <说法2> | ...`
 *
 * @param {string} body
 * @returns {{ target: string, phrases: string[] } | undefined}
 *   `undefined` 表示正文不是别名格式（调用方应忽略它）。
 */
export function parseAliasBody(body) {
  const text = String(body ?? '').trim()
  if (text.length === 0) return undefined
  const at = text.indexOf(TARGET_SEPARATOR)
  if (at <= 0) return undefined

  const target = text.slice(0, at).trim()
  if (target.length === 0) return undefined

  const phrases = text
    .slice(at + TARGET_SEPARATOR.length)
    .split(PHRASE_SEPARATOR)
    .map((phrase) => phrase.trim())
    .filter((phrase) => phrase.length > 0)

  if (phrases.length === 0) return undefined
  return { target, phrases }
}

/**
 * 把别名渲染成正文。
 *
 * @param {string} target
 * @param {readonly string[]} phrases
 * @returns {string}
 */
export function renderAliasBody(target, phrases) {
  const clean = [...new Set(phrases.map((phrase) => String(phrase).trim()).filter((phrase) => phrase.length > 0))]
  if (clean.length === 0) throw new TypeError('an alias entry needs at least one phrase')
  return `${String(target).trim()} ${TARGET_SEPARATOR} ${clean.join(` ${PHRASE_SEPARATOR} `)}`
}

/**
 * 从一组记忆记录里构建别名表。
 *
 * 只接受 `facets` 含 `ns:alias` 的记录；正文不是别名格式的**跳过**
 * （用户可能真的记了一条关于别名的普通事实，不该被误当语法）。
 *
 * @param {readonly Record<string, unknown>[]} records
 * @returns {Record<string, string[]>} 目标值 → 说法列表（去重升序）。
 */
export function aliasesFromRecords(records) {
  /** @type {Map<string, Set<string>>} */
  const table = new Map()

  for (const record of records) {
    const facets = normalizeFacets(Array.isArray(record.facets) ? record.facets.map(String) : [])
    if (!facets.includes(ALIAS_FACET)) continue
    // 只有活跃的别名才生效：被取代/遗忘的别名应当立刻失效。
    if (String(record.status ?? 'active') !== 'active') continue

    const parsed = parseAliasBody(String(record.body ?? ''))
    if (parsed === undefined) continue

    const bucket = table.get(parsed.target)
    if (bucket === undefined) table.set(parsed.target, new Set(parsed.phrases))
    else for (const phrase of parsed.phrases) bucket.add(phrase)
  }

  /** @type {Record<string, string[]>} */
  const out = {}
  for (const [target, phrases] of table) out[target] = [...phrases].sort()
  return out
}

/**
 * 合并代码内默认别名与记忆里的运行期别名。
 *
 * **记忆优先**：它是针对这个用户校准过的。合并规则是**并集**而不是覆盖——
 * 出厂默认里的常见说法（"包管理器"）不该因为用户加了一条别名就失效。
 *
 * @param {Record<string, readonly string[]>} [base] 代码内默认。
 * @param {Record<string, readonly string[]>} [mine] 记忆里的。
 * @returns {Record<string, string[]>}
 */
export function mergeAliases(base = DEFAULT_ALIASES, mine = {}) {
  /** @type {Map<string, Set<string>>} */
  const table = new Map()

  // 代码内的是"说法 → 目标"的反向形式（`{'包管理器': ['pnpm']}`），
  // 先展开成"目标 → 说法"以避免混淆。
  for (const [phrase, targets] of Object.entries(base)) {
    for (const target of targets) {
      const bucket = table.get(target)
      if (bucket === undefined) table.set(target, new Set([phrase]))
      else bucket.add(phrase)
    }
  }
  for (const [target, phrases] of Object.entries(mine)) {
    const bucket = table.get(target)
    if (bucket === undefined) table.set(target, new Set(phrases))
    else for (const phrase of phrases) bucket.add(phrase)
  }

  /** @type {Record<string, string[]>} */
  const out = {}
  for (const [target, phrases] of table) out[target] = [...phrases].sort()
  return out
}

/**
 * 把合并后的别名表**反转**成 `atomsMentionedIn` 需要的形状（说法 → 目标列表）。
 *
 * `atomsMentionedIn` 的输入是 `Record<说法, 目标[]>`，而
 * `mergeAliases` 的产物是 `Record<目标, 说法[]>`。这个函数负责转回去。
 *
 * @param {Record<string, readonly string[]>} table
 * @returns {Record<string, string[]>}
 */
export function toPhraseIndex(table) {
  /** @type {Map<string, Set<string>>} */
  const index = new Map()
  for (const [target, phrases] of Object.entries(table)) {
    for (const phrase of phrases) {
      const bucket = index.get(phrase)
      if (bucket === undefined) index.set(phrase, new Set([target]))
      else bucket.add(target)
    }
  }
  /** @type {Record<string, string[]>} */
  const out = {}
  for (const [phrase, targets] of index) out[phrase] = [...targets].sort()
  return out
}
