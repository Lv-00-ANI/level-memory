/**
 * 文档层 —— 结构化正文，记忆是它的索引卡片。
 *
 * ## 为什么要有文档层
 *
 * 早先"一条记忆 = 一条孤立短句"。它有两个毛病：
 *
 * 1. **脱离上下文就没信息量**。一条"构建用 pnpm"脱离了它所在的
 *    《构建约定》，为什么这么定、有什么例外、跟谁协商过，全丢了；
 * 2. **无法表达一个完整知识点**。一条完整的约定需要几段话，
 *    而记忆是"一条一句"的形态。
 *
 * 文档层解决这个：真正的知识写在文档里，记忆变成指向文档某一段的
 * **索引卡片**。模型需要细节时翻文档，需要速览时看卡片。
 *
 * ## 修改只允许三种操作（结构上不可能删除）
 *
 * | 操作 | 做什么 | 为什么安全 |
 * |---|---|---|
 * | `append` | 追加新章节/段落 | 只增不减 |
 * | `annotate` | 在段落上挂注，原文不动 | 只增不减 |
 * | `supersede` | 标记某段【被新段取代】，原文保留 | 只增不减 |
 *
 * **没有 delete、没有 replace。** "不能删重要内容"不依赖模型自觉，
 * 而由结构保证：任何一次修改都只会让文档变长或变多标记。
 *
 * 这是用户明确要求的（"仅增量，后续 LLM 会调增量，防止模型删除重要记忆"）。
 *
 * ## 存储
 *
 * 与记忆层同样的纪律：**markdown 是真相**，索引可重建。
 *
 * ```
 * <home>/docs/<doc_id>.md          当前正文
 * <home>/docs/<doc_id>.v<N>.md     历史版本（与记忆层一致的版本策略）
 * ```
 *
 * @module docs/store
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ERR, MemoryError } from '../contract/errors.js'
import { sanitizeForWrite } from '../contract/sanitize.js'
import { hashPassage, resolveAnchor as resolveAnchorImpl, splitPassages } from './anchor.js'

/** 允许的修改操作（封闭集合）。 */
export const DOC_OPERATIONS = Object.freeze(['append', 'annotate', 'supersede'])

/**
 * 文档 id：按标题派生，稳定且可读。
 *
 * @param {string} title
 * @returns {string}
 */
export function docIdFromTitle(title) {
  const normalized = String(title ?? '').trim()
  if (normalized.length === 0) throw new MemoryError(ERR.INVALID_REQUEST, 'a document needs a title')
  const slug = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
  return `doc_${slug}`
}

/**
 * 文档的元信息（从正文的 frontmatter 风格头部解析）。
 *
 * 文档格式：
 *
 * ```markdown
 * ---
 * doc_id: doc_xxx
 * title: 构建约定
 * version: 3
 * created_at: …
 * updated_at: …
 * ---
 *
 * # 构建约定
 *
 * ## 包管理
 * …
 * ```
 *
 * @param {string} raw
 * @returns {{ meta: Record<string, string>, body: string }}
 */
export function parseDocText(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n')
  if (!text.startsWith('---\n')) return { meta: {}, body: text }
  const end = text.indexOf('\n---\n', 4)
  if (end < 0) return { meta: {}, body: text }

  /** @type {Record<string, string>} */
  const meta = {}
  for (const line of text.slice(4, end).split('\n')) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    meta[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return { meta, body: text.slice(end + 5) }
}

/**
 * 把元信息与正文渲染成文档文本。
 *
 * @param {Record<string, string | number>} meta
 * @param {string} body
 * @returns {string}
 */
export function renderDocText(meta, body) {
  const lines = ['---']
  for (const [key, value] of Object.entries(meta)) lines.push(`${key}: ${String(value)}`)
  lines.push('---', '')
  return `${lines.join('\n')}${String(body ?? '').replace(/^\n+/, '')}`
}

/**
 * 文档存储。
 */
export class DocStore {
  /**
   * @param {object} options
   * @param {string} options.root 文档根目录。
   * @param {() => string} [options.now]
   */
  constructor(options) {
    /** @type {string} */
    this.root = options.root
    /** @type {() => string} */
    this.now = options.now ?? (() => new Date().toISOString())
  }

  /** 确保目录存在。 */
  #ensure() {
    mkdirSync(this.root, { recursive: true })
  }

  /**
   * 一份文档的路径。
   *
   * @param {string} docId
   * @param {number} [version]
   * @returns {string}
   */
  #pathOf(docId, version) {
    return version === undefined
      ? join(this.root, `${docId}.md`)
      : join(this.root, `${docId}.v${version}.md`)
  }

  /**
   * 读一份文档。
   *
   * @param {string} docId
   * @returns {{ doc_id: string, title: string, version: number, body: string, created_at: string, updated_at: string, passages: { path: string[], text: string, line: number }[] } | undefined}
   */
  read(docId) {
    const path = this.#pathOf(docId)
    if (!existsSync(path)) return undefined
    const raw = readFileSync(path, 'utf8')
    const { meta, body } = parseDocText(raw)
    return {
      doc_id: docId,
      title: meta.title ?? '',
      version: Number(meta.version ?? 1),
      created_at: meta.created_at ?? '',
      updated_at: meta.updated_at ?? '',
      body,
      passages: splitPassages(body),
    }
  }

  /**
   * 列出全部文档（不含正文）。
   *
   * @returns {{ doc_id: string, title: string, version: number, updated_at: string }[]}
   */
  list() {
    this.#ensure()
    /** @type {{ doc_id: string, title: string, version: number, updated_at: string }[]} */
    const docs = []
    for (const name of readdirSync(this.root)) {
      // 只看当前版本文件：`<id>.md`，跳过 `<id>.v<N>.md`。
      if (!name.endsWith('.md') || /\.v\d+\.md$/.test(name)) continue
      const docId = name.slice(0, -3)
      const doc = this.read(docId)
      if (doc === undefined) continue
      docs.push({ doc_id: doc.doc_id, title: doc.title, version: doc.version, updated_at: doc.updated_at })
    }
    return docs.sort((a, b) => (a.doc_id < b.doc_id ? -1 : 1))
  }

  /**
   * 原子写。
   *
   * @param {string} docId
   * @param {Record<string, string | number>} meta
   * @param {string} body
   */
  /**
   * 原子写。
   *
   * **注意它只保证「不会写出半个文件」，不保证「不会覆盖别人的写」。**
   *
   * @unimplemented(U-PROM-03) 加上「并发写校验」：先重读比对 version，
   * 不符则抛 ERR.VERSION_CONFLICT 且不写任何东西。见 docs/未完成清单.md。
   */
  #write(docId, meta, body) {
    this.#ensure()
    const path = this.#pathOf(docId)
    const temp = `${path}.tmp`
    writeFileSync(temp, renderDocText(meta, body), 'utf8')
    renameSync(temp, path)
  }

  /**
   * 创建一份文档。
   *
   * @param {object} input
   * @param {string} input.title
   * @param {string} [input.body] 初始正文。
   * @returns {{ doc_id: string, title: string, version: number }}
   */
  create(input) {
    const title = String(input.title ?? '').trim()
    const docId = docIdFromTitle(title)
    if (existsSync(this.#pathOf(docId))) {
      throw new MemoryError(ERR.LABEL_CONFLICT, `a document titled ${JSON.stringify(title)} already exists`, { doc_id: docId })
    }
    const now = this.now()
    // 初始正文同样过脱敏——创建时带一个 key，与 append 时带，泄露后果一样。
    const initial = sanitizeForWrite(String(input.body ?? '').trim())
    if (initial.dropped) {
      throw new MemoryError(ERR.INVALID_REQUEST, 'the initial body contained nothing but credentials', {
        redacted: initial.hits,
      })
    }
    const body = `# ${title}\n\n${initial.body}\n`
    this.#write(docId, { doc_id: docId, title, version: 1, created_at: now, updated_at: now }, body)
    return { doc_id: docId, title, version: 1 }
  }

  /**
   * 应用一次修改。
   *
   * **只接受三种操作**，其他一律拒绝（`E_INVALID_OPERATION`）。
   *
   * @param {object} input
   * @param {string} input.doc_id
   * @param {'append' | 'annotate' | 'supersede'} input.operation
   * @param {object} input.payload
   *   - `append`: `{ path?: string[], text: string }` 追加到指定章节（缺省追加到文末）
   *   - `annotate`: `{ path: string[], hash?: string, note: string }` 在段落上挂注
   *   - `supersede`: `{ path: string[], hash?: string, replacement: string }` 标记被取代
   * @param {string} [input.actor] 谁改的（进历史与审计）。
   * @returns {{ doc_id: string, version: number, operation: string }}
   */
  mutate(input) {
    const operation = String(input.operation ?? '')
    if (!DOC_OPERATIONS.includes(/** @type {any} */ (operation))) {
      throw new MemoryError(
        ERR.INVALID_ENUM,
        `unsupported document operation ${JSON.stringify(operation)}; allowed: ${DOC_OPERATIONS.join(', ')}`,
        { allowed: [...DOC_OPERATIONS] },
      )
    }

    const doc = this.read(String(input.doc_id ?? ''))
    if (doc === undefined) {
      throw new MemoryError(ERR.NOT_FOUND, `no document with id ${input.doc_id}`, { doc_id: input.doc_id })
    }

    const payload = /** @type {Record<string, unknown>} */ (input.payload ?? {})

    // ── 文档写入同样要脱敏 ──
    //
    // 一个容易漏的地方：文档和记忆是**两个存储**，两边都要过脱敏。
    // 早先只给 `service.write()` 加了脱敏，于是：
    //
    //   memory_write  里的 key → 被过滤 ✅
    //   memory_doc_append 里的 key → 原文落盘 ❌
    //
    // 而文档的正文**也会**被注入（`compileCascade` 的片段）和读回，
    // 泄露路径与记忆完全一样。所以这里对每个 string 字段都过一遍。
    for (const key of ['text', 'note', 'replacement']) {
      if (typeof payload[key] !== 'string') continue
      const sanitized = sanitizeForWrite(/** @type {string} */ (payload[key]))
      if (sanitized.dropped) {
        throw new MemoryError(
          ERR.INVALID_REQUEST,
          `the "${key}" payload contained nothing but credentials (${sanitized.hits.join(', ')})`,
          { field: key, redacted: sanitized.hits },
        )
      }
      payload[key] = sanitized.body
      if (sanitized.hits.length > 0) payload.__redacted = sanitized.hits
    }

    const nextVersion = doc.version + 1
    const now = this.now()

    // 先把当前版本存成历史（与记忆层的版本策略一致）。
    this.#ensure()
    writeFileSync(this.#pathOf(doc.doc_id, doc.version), renderDocText(
      { doc_id: doc.doc_id, title: doc.title, version: doc.version, created_at: doc.created_at, updated_at: doc.updated_at },
      doc.body,
    ), 'utf8')

    /** @type {string} */
    let body = doc.body

    if (operation === 'append') {
      const text = String(payload.text ?? '').trim()
      if (text.length === 0) throw new MemoryError(ERR.INVALID_REQUEST, 'append needs a non-empty text')
      const path = Array.isArray(payload.path) ? payload.path.map(String) : []
      body = appendToSection(body, path, text)
    } else if (operation === 'annotate') {
      const note = String(payload.note ?? '').trim()
      if (note.length === 0) throw new MemoryError(ERR.INVALID_REQUEST, 'annotate needs a non-empty note')
      body = annotateSection(body, payload, note, String(input.actor ?? 'model'))
    } else {
      const replacement = String(payload.replacement ?? '').trim()
      if (replacement.length === 0) throw new MemoryError(ERR.INVALID_REQUEST, 'supersede needs a non-empty replacement')
      body = supersedeSection(body, payload, replacement, String(input.actor ?? 'model'))
    }

    this.#write(
      doc.doc_id,
      { doc_id: doc.doc_id, title: doc.title, version: nextVersion, created_at: doc.created_at, updated_at: now },
      body,
    )
    return { doc_id: doc.doc_id, version: nextVersion, operation }
  }

  /**
   * 定位一个锚点在这份文档里的位置。
   *
   * 定位逻辑只有一份实现，在 anchor.js 里（resolveAnchor）。早先这里另有
   * 一份副本，改了一处忘另一处 —— 那种不一致最难发现。
   *
   * @param {{ path: readonly string[], hash: string, line?: number }} anchor
   * @returns {{ state: string, passage: { path: string[], text: string, line: number } | undefined }}
   */
  resolve(anchor) {
    return resolveAnchorImpl(anchor, this.read(String(anchor.doc ?? ""))?.passages ?? [])
  }
}

// ──────────────────────────────────────────────────────────────────
// 三种操作的具体实现（独立函数，便于单独测试）
// ──────────────────────────────────────────────────────────────────

/**
 * 在指定章节末尾追加内容。
 *
 * 找不到章节时抛错（而不是默默追加到文末）：静默落到别处会让
 * 调用方以为写进了它想要的章节。
 *
 * @param {string} body
 * @param {readonly string[]} path
 * @param {string} text
 * @returns {string}
 */
export function appendToSection(body, path, text) {
  if (path.length === 0) {
    const trimmed = String(body).trimEnd()
    return `${trimmed}\n\n${text}\n`
  }

  const lines = String(body).split('\n')
  const target = [...path].join('\u0000')

  // 找目标章节的起始行与结束行（下一个同级或更高级标题）。
  /** @type {string[]} */
  let stack = []
  let start = -1
  let level = 0
  for (let index = 0; index < lines.length; index += 1) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[index])
    if (heading === null) continue
    const headingLevel = heading[1].length
    if (headingLevel === 1) {
      stack = []
      continue
    }
    stack = stack.slice(0, headingLevel - 2)
    stack.push(heading[2])

    if (start < 0) {
      if ([...stack].join('\u0000') === target) {
        start = index
        level = headingLevel
      }
      continue
    }
    // 之后遇到的同级或更高级标题 → 章节结束。
    if (headingLevel <= level) {
      const insertAt = index
      const before = lines.slice(0, insertAt).join('\n').trimEnd()
      const after = lines.slice(insertAt).join('\n')
      return `${before}\n\n${text}\n\n${after}`
    }
  }

  if (start < 0) {
    throw new MemoryError(ERR.NOT_FOUND, `no section with path ${JSON.stringify(path)}`, { path: [...path] })
  }
  // 是最后一节：追加到文末。
  const trimmed = String(body).trimEnd()
  return `${trimmed}\n\n${text}\n`
}

/**
 * 在段落上挂注。**原文不动**，注释以引用块追加在段落后面。
 *
 * @param {string} body
 * @param {Record<string, unknown>} payload
 * @param {string} note
 * @param {string} actor
 * @returns {string}
 */
export function annotateSection(body, payload, note, actor) {
  const passage = findPassageIn(body, payload)
  const block = `> **注（${actor}）**：${note}\n> _锚点: ${passage.hash}_`

  // 插在该段落之后（段落结束处）。
  const lines = String(body).split('\n')
  const insertAt = Math.min(lines.length, passage.line - 1 + passage.lines)
  const before = lines.slice(0, insertAt).join('\n').trimEnd()
  const after = lines.slice(insertAt).join('\n')
  return after.trim().length > 0 ? `${before}\n\n${block}\n\n${after}` : `${before}\n\n${block}\n`
}

/**
 * 标记某段被取代。**原文保留**，取而代之的是一段带标记的说明 + 新内容。
 *
 * @param {string} body
 * @param {Record<string, unknown>} payload
 * @param {string} replacement
 * @param {string} actor
 * @returns {string}
 */
export function supersedeSection(body, payload, replacement, actor) {
  const passage = findPassageIn(body, payload)
  const block = [
    `> **已被取代**（${actor}）`,
    `> 原文见上方，保留以备追溯。锚点: ${passage.hash}`,
    '',
    replacement,
  ].join('\n')

  const lines = String(body).split('\n')
  const insertAt = Math.min(lines.length, passage.line - 1 + passage.lines)
  const before = lines.slice(0, insertAt).join('\n').trimEnd()
  const after = lines.slice(insertAt).join('\n')
  return after.trim().length > 0 ? `${before}\n\n${block}\n\n${after}` : `${before}\n\n${block}\n`
}

/**
 * 在文档里找一段（按 path + 可选 hash）。
 *
 * @param {string} body
 * @param {Record<string, unknown>} payload
 * @returns {{ path: string[], text: string, line: number, lines: number, hash: string }}
 */
export function findPassageIn(body, payload) {
  const passages = splitPassages(body)
  const wantedPath = Array.isArray(payload.path) ? payload.path.map(String) : []
  const wantedHash = typeof payload.hash === 'string' ? payload.hash : undefined

  /** @type {{ path: string[], text: string, line: number } | undefined} */
  let match
  for (const passage of passages) {
    if (wantedPath.length > 0 && [...passage.path].join('\u0000') !== wantedPath.join('\u0000')) continue
    if (wantedHash !== undefined && hashPassage(passage.text) !== wantedHash) continue
    match = passage
    break
  }
  if (match === undefined) {
    throw new MemoryError(ERR.NOT_FOUND, `no passage matching ${JSON.stringify({ path: wantedPath, hash: wantedHash })}`, {
      path: wantedPath,
      ...(wantedHash === undefined ? {} : { hash: wantedHash }),
    })
  }
  return {
    ...match,
    lines: match.text.split('\n').length,
    hash: hashPassage(match.text),
  }
}