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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import { ERR, MemoryError } from '../contract/errors.js'
import { sanitizeForWrite } from '../contract/sanitize.js'
import { hashPassage, resolveAnchor as resolveAnchorImpl, splitPassages } from './anchor.js'
import { createDocRepo } from './git.js'
import { DOCS_DIR_SEGMENT, createLayout, logicalOf, physicalRelOf } from './layout.js'
import { acquireLock } from './lock.js'
import { SHAPE_SECTIONS, parseShapedDoc, renderShapedDoc } from './shape.js'

/** 允许的修改操作（封闭集合）。 */
export const DOC_OPERATIONS = Object.freeze(['append', 'annotate', 'supersede', 'retract'])

/**
 * 正文所在段的标题。
 *
 * ## 它为什么必须存在（不是排版偏好）
 *
 * `anchor.js` 的 `splitPassages` 按标题维护**路径栈**：一个片段属于哪个章节，
 * 由它前面最近的标题决定。文件头最后一段是「编辑历史」，如果正文径直跟在
 * 它后面而不重开一个标题，**正文第一段会被归到「编辑历史」路径下** ——
 * 于是"在编辑历史里追加了一行"和"在正文里写了第一段"变成同一个路径下的
 * 两个片段，锚点解析会把它们混起来。
 *
 * 这个标题把路径栈重置到「文件内容」，使正文与头部结构上分家。
 *
 * 顺带一个好处：人打开文件能一眼看出三部分的边界。
 */
export const CONTENT_SECTION = '文件内容'

/**
 * 把正文渲染进文件时的前缀（标题 + 一个空行）。
 *
 * 单独抽出来，是为了让"写入时加、读取时剥"这两处**用同一个常量** ——
 * 两处各写一遍字符串，改一处忘另一处就会让 `body` 多出/少掉一行标题。
 */
const CONTENT_PREFIX = `## ${CONTENT_SECTION}\n\n`

/**
 * 文档工作区目录的前缀写法（`.level-memory/`）。
 *
 * 引用有两种合法写法：文档根相对（`a/A.md`）与项目根相对（`.level-memory/a/A.md`）。
 * 这个常量只用来**识别**后一种，绝不擅自把前者改写成后者。
 * 取自 `docs/layout.js`，不在这里另写一份字符串 —— 两处各写一遍，
 * 改一处忘另一处就会出现"某个写法认不出来"的静默失败。
 */
const DOCS_DIR_PREFIX = `${DOCS_DIR_SEGMENT}/`

/**
 * 剥掉正文前面的 `## 文件内容` 标题。
 *
 * 为什么读出来要剥：`body` 的语义是"用户写的内容"，而那个标题是我们为了
 * 片段路径加的**结构标记**。把它混进 `body`，会让 `appendToSection(body, [], text)`
 * 之类的操作把内容追加到结构标记后面，也让调用方看到不属于自己的东西。
 *
 * @param {string} body
 * @returns {string}
 */
function stripContentHeading(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n')
  const match = /^\s*##\s+文件内容\s*(?:\n|$)/.exec(text)
  if (match === null) return text
  return text.slice(match[0].length).replace(/^\n+/, '')
}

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
  // **先归一换行**。`startsWith('---\n')` 对 CRLF 文件永远为假，于是整篇
  // frontmatter 会被当成正文 —— 后果是 meta 为空、`version` 读不出来，
  // 而 `#onDiskVersion` 会把这种文件判成 `null`（"存在但读不出"），
  // 于是每次写入都抛 `VERSION_CONFLICT`，看起来像"别人一直在改"。
  //
  // 谁会产生 CRLF？用户在 Windows 上手工编辑过、或别的工具重写过。
  // 这不是假想：迁移工具第一次跑实测就撞上了。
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
   * @param {(kind: string, error: Error) => void} [options.degrade]
   *   降级上报回调。文档写入成功但 git 提交失败时调用 —— 见 `#commitDoc`。
   * @param {string} [options.gitBin] git 可执行文件（测试降级路径用）。
   * @param {boolean} [options.allowGitFallback] 是否允许试探 Windows 默认安装位置。
   */
  constructor(options) {
    /** @type {string} */
    this.root = options.root
    /** @type {() => string} */
    this.now = options.now ?? (() => new Date().toISOString())
    /** @type {((kind: string, error: Error) => void) | undefined} */
    this.degrade = options.degrade
    /**
     * 去掉「修改中标记」的纯函数（规范 §2.1：标记不得进入片段，且算锚点必须排除）。
     *
     * ## 为什么由外部注入而不是在这里实现
     *
     * 标记的文本形态与解析规则只有一份实现（`docs/marker.js`）。若 store 里再写一份
     * 正则，两处必然漂移 —— 而这类漂移的症状是"某类标记没被排除"，很难发现。
     *
     * 默认恒等：不注入时行为与之前完全一致。
     * @type {(text: string) => string}
     */
    this.stripMarker = options.stripMarker ?? ((text) => text)
    /**
     * 项目根（`U-DOC-03` 的 `move` 需要）。
     *
     * ## 为什么 store 需要知道"项目根"
     *
     * 文档之间的引用写成**从项目根算起的路径**（设计 §5.1），例如
     * `.level-memory/build/工具链.md`。`move` 要改写入边，就必须能判断
     * "这条 `target` 指向的是不是我要移动的那份文档"。
     *
     * 而文档根（`root`）通常**不等于**项目根：`root` 是 `<项目根>/.level-memory`。
     * 两者差一层，所以 `root` 无法推出项目根。
     *
     * ## 拿不到就拒绝，不猜
     *
     * 没有 `projectRoot` 时 `move` **直接报错**。猜一个"大概是上一层"的路径，
     * 在用户把文档根放到别处（显式 `docsRoot`、或回退到 `<home>/docs`）时
     * 会改错文件 —— 而改错别人的入边是不可逆的（它的原文我们没有备份）。
     * @type {string | undefined}
     */
    this.projectRoot = typeof options.projectRoot === 'string' && options.projectRoot.trim().length > 0
      ? options.projectRoot.trim()
      : undefined
    /**
     * 文档仓库句柄（`U-DOC-01`，「删除可恢复」的实现）。
     *
     * 句柄本身**惰性**探测 git（`docs/git.js` 里 `gitBin()` 第一次调用才动手），
     * 所以在这里构造不会有任何 IO —— 构造时期文档目录可能还不存在。
     */
    this.repo = createDocRepo({
      root: options.root,
      now: this.now,
      ...(options.gitBin === undefined ? {} : { gitBin: options.gitBin }),
      ...(options.allowGitFallback === undefined ? {} : { allowGitFallback: options.allowGitFallback }),
    })
    /**
     * 最近一次提交的结果。
     *
     * 为什么留成**可读状态**而不是只在失败时喊一声：降级必须可诊断
     * （I6：不静默降级）。上层 `memory_stats` 直接读这个字段，
     * 不需要我们额外维护一份计数。
     * @type {{ committed: boolean, sha?: string, reason?: string, at: string } | undefined}
     */
    this.lastCommit = undefined
    /**
     * 最近一次 git 降级的痕迹（提交失败 / 初始化失败）。
     * @type {{ kind: string, reason: string, at: string } | undefined}
     */
    this.lastGitDegrade = undefined
    /**
     * 语义目录布局（`U-DOC-06`）：`doc_id ↔ 磁盘位置` 的映射。
     *
     * 为什么需要一层映射：文件名由 `path` 决定，而 `path` 在文件**内容**里 ——
     * 先有鸡还是先有蛋。细节与三个候选方案的取舍见 `docs/layout.js` 模块注释。
     *
     * 关键性质：**清单是缓存，能从目录树重建**。所以删掉 `.layout.json`
     * 不会让文档消失（这一点由 `test/contract/docs-layout.spec.js` 钉住）。
     */
    this.layout = createLayout({ root: options.root })
  }

  /** 确保目录存在。 */
  #ensure() {
    mkdirSync(this.root, { recursive: true })
  }

  /**
   * 一份文档的磁盘路径。
   *
   * ## 三道查找顺序
   *
   * 1. 调用方给了**逻辑路径**（`create` / `move` 知道"要写到哪"）⇒ 直接算出来；
   * 2. 布局清单 / 根下的平铺旧位置；
   * 3. 都没有 ⇒ 扫目录重建清单再试一次（`layout.pathOfDoc` 内部完成）。
   *
   * ## 为什么返回值可能是 `undefined`
   *
   * 平铺时代这个函数**总是**给得出一条路径（`<root>/<docId>.md`），
   * 因为位置只由 id 决定。语义布局之后位置由 `path` 决定，所以"不知道在哪"
   * 是一个**真实存在的状态** —— 调用方必须区分"不存在"与"不知道在哪"。
   * 两者对读操作都意味着 `undefined`，但 `#writeLocked` 对前者的处置不同。
   *
   * @param {string} docId
   * @param {number} [version] 取版本快照时传。
   * @param {string} [logicalPath] 已知的逻辑路径（写新位置时用）。
   * @returns {string | undefined}
   */
  #pathOf(docId, version, logicalPath) {
    const current = this.layout.pathOfDoc(docId, logicalPath)
    if (current === undefined) return undefined
    if (version === undefined) return current
    // 快照与当前版本**同目录**：`<dir>/<basename>.v<N>.md`。
    // 撒到根目录会让"语义目录视图"重新退化成一堆文件。
    const base = current.slice(0, -3) // 去掉 `.md`
    return `${base}.v${version}.md`
  }

  /**
   * 把绝对路径转成"相对 root 的物理路径"（清单里存的形式）。
   *
   * @param {string} abs
   * @returns {string}
   */
  #relOf(abs) {
    return relative(this.root, abs).split(sep).join('/')
  }

  /**
   * 一份文档当前版本的**磁盘路径**（公开只读入口）。
   *
   * 语义目录布局之后，"文档对应哪个文件"不再是 `join(root, docId + '.md')`
   * —— 位置由 `path` 决定。调用方（工具层、测试、迁移脚本）想知道文件在哪，
   * 都应该走这里，而不是自己拼路径。自己拼的后果是：文档带路径创建之后，
   * 那些拼出来的路径**全部指空**。
   *
   * @param {string} docId
   * @returns {string | undefined}
   */
  pathOf(docId) {
    return this.#pathOf(docId)
  }

  /**
   * 读一份文档。
   *
   * @param {string} docId
   * @returns {{ doc_id: string, title: string, version: number, body: string, created_at: string, updated_at: string, passages: { path: string[], text: string, line: number }[] } | undefined}
   */
  read(docId) {
    const path = this.#pathOf(docId)
    if (path === undefined || !existsSync(path)) return undefined
    const raw = readFileSync(path, 'utf8')

    // ── 新形态（三部分）──
    const shaped = parseShapedDoc(raw)
    if (shaped !== undefined) {
      return {
        doc_id: docId,
        title: String(shaped.meta.title ?? ''),
        version: Number(shaped.meta.version ?? 1),
        created_at: String(shaped.meta.created_at ?? ''),
        updated_at: String(shaped.meta.updated_at ?? ''),
        body: stripContentHeading(shaped.body),
        passages: this.passagesOf(raw),
        /** 形态标记：调用方据此知道 `body` 是否经过结构化剥离。 */
        shape: /** @type {'shaped'} */ ('shaped'),
        /** 整文件原文（`body` 只是其中一段，meta 在 frontmatter 里）。 */
        text: raw,
        /** 解析结果（摘要 / 关系 / 历史 / 元评论 / 状态）。 */
        shaped,
      }
    }

    // ── 旧形态（扁平）：保持原行为，**不**在读取时"顺手升级" ──
    //
    // 读取时改写用户文件是越界的：读操作必须无副作用，否则一次 `memory_docs`
    // 查询就会改动磁盘、产生提交。升级只由显式的迁移工具做
    // （`scripts/migrate-docs-shape.mjs`）。
    const { meta, body } = parseDocText(raw)
    return {
      doc_id: docId,
      title: meta.title ?? '',
      version: Number(meta.version ?? 1),
      created_at: meta.created_at ?? '',
      updated_at: meta.updated_at ?? '',
      body,
      passages: splitPassages(body),
      shape: /** @type {'legacy'} */ ('legacy'),
      text: raw,
      shaped: undefined,
    }
  }

  /**
   * 按**段**切出一份文档的片段，`line` 是文件绝对行号。
   *
   * ## 为什么不能对整文件调 `splitPassages`
   *
   * `splitPassages` 从文件第 1 行开始维护路径栈与行号。直接喂整文件有两个坑：
   *
   * 1. **frontmatter 会变成一个"路径为空"的片段** —— 它是一段独立的 YAML，
   *    前后都有空行，于是被当成一个自然段。它既不是正文，也不该参与检索。
   * 2. **正文首段会继承「编辑历史」的路径** —— 除非正文有自己的标题
   *    （`## 文件内容`，见 `CONTENT_SECTION`）。
   *
   * 所以做法是：切掉 frontmatter 再整体切，然后**把行号加回去**。
   * 加回去这一步是必要的 —— `resolveAnchor` 把 `line` 当作"同路径下的漂移候选"
   * 的排序提示；若给的是相对行号（每个文件都从 1 开始），提示就失真，
   * 多版本快照之间更容易挑错候选。
   *
   * ## 旧形态怎么办
   *
   * 旧文档没有结构段可分，退回整文件切分（历史行为）。这条分支必须保留：
   * 存量的旧文档还要能读，直到用户跑迁移工具。
   *
   * ## ⚠️ 这里**不**带锚点状态
   *
   * 返回的片段只有 `{ path, text, line, ordinal }` —— **没有 `state` 字段**。
   *
   * 状态（`exact` / `superseded` / `drifted` / `missing`）需要**一个锚点**才能判定：
   * 同一个片段对锚点 A 是 `exact`、对锚点 B 可能是 `drifted`。所以它不属于片段，
   * 而属于"片段 × 锚点"这一对。要状态请调 `resolve(anchor)`
   * （或直接用 `anchor.js` 的 `resolveAnchor`）。
   *
   * 写在这里是因为它已经被误用一次：接线的人看到 `passages` 是个数组，
   * 很自然以为 `passages[i].state` 可用，而它是 `undefined` —— 那种 `undefined`
   * 不报错，只会让"已作废"的分支永远不生效。
   *
   * @param {string} text 整文件文本。
   * @returns {{ path: string[], text: string, line: number, ordinal: number }[]}
   */
  passagesOf(text) {
    // 先剥掉修改中标记再切片段（规范 §2.1）：标记是临时占用声明，不是文档内容。
    // 若留在文本里，它会自成片段并污染检索与注入。
    const normalized = this.stripMarker(String(text ?? ''))
    const raw = normalized.replace(/\r\n?/g, '\n')
    if (parseShapedDoc(raw) === undefined) return splitPassages(raw)

    const lines = raw.split('\n')
    let frontmatterEnd = -1
    if (lines[0] === '---') {
      for (let index = 1; index < lines.length; index += 1) {
        if (lines[index] === '---') {
          frontmatterEnd = index
          break
        }
      }
    }
    // frontmatterEnd 是闭合 `---` 的下标（0 基）。切掉它及之前所有行，
    // 剩下的第一行在原文件里的 1 基行号就是 frontmatterEnd + 2。
    const offset = frontmatterEnd + 1
    const sliced = lines.slice(offset).join('\n')
    return splitPassages(sliced).map((passage) => ({ ...passage, line: passage.line + offset }))
  }

  /**
   * 列出全部文档（不含正文）。
   *
   * ## 为什么不再 `readdirSync(root)`
   *
   * 语义目录布局（`U-DOC-06`）之后，文档散落在任意深度的子目录里
   * （`build/构建约定.md`）。扫根目录一层会**漏掉所有带路径的文档** ——
   * 而那恰好是新文档的默认形态。
   *
   * 所以改成走布局清单（`layout.docs()`）：它知道每份文档在哪，
   * 并且**空了会自动扫目录重建**，于是全新目录、被删清单、损坏清单
   * 三种情形下 `list()` 都能工作。
   *
   * 仍然跳过的两类：`README.md`（给人看的）与点开头的 `.agent.md`
   * （自带语义与注入路径）。这两条现在是布局扫描的职责（见 `layout.js`），
   * 这里再判一次是**第二道保险** —— 清单被手改时还有兜底。
   *
   * @returns {{ doc_id: string, title: string, version: number, updated_at: string, path: string }[]}
   */
  list() {
    this.#ensure()
    /** @type {{ doc_id: string, title: string, version: number, updated_at: string, path: string }[]} */
    const docs = []
    for (const [docId, rel] of this.layout.docs()) {
      if (rel.startsWith('.') || rel === 'README.md' || rel.endsWith('/README.md')) continue
      const doc = this.read(docId)
      if (doc === undefined) continue
      // 没有 frontmatter 的 `.md` 被 `parseDocText` 读成 `title: ''`。
      // 我们的文档一定有标题（`create` 强制要求），所以空的就不是我们的。
      if (doc.title.length === 0) continue
      /**
       * 逻辑路径：优先取 frontmatter 里的 `path`（那是权威）。
       *
       * 没有 `path` 时用物理位置**反推**成项目根相对的形式（`logicalOf`），
       * 而不是直接给物理路径 —— 因为 `path` 的坐标系是**项目根**，
       * 而 `rel` 是**文档根**相对。两者差一层 `.level-memory/`，
       * 混着用会让"按 path 找文档"的人找不到。
       */
      const logical = String(doc.shaped?.meta?.path ?? '').trim()
      // `status` 取自文件尾部的 `## 文件状态`（形态层 §3.3）。
      //
      // 缺省按 `active`：没有状态段的文档都是早期文档，它们当时只有"正常"一种状态。
      // 把空串原样返回会让调用方各自猜（索引会显示空状态列），所以在这里归一。
      const status = String(doc.shaped?.status ?? '').trim() || 'active'
      docs.push({
        doc_id: doc.doc_id,
        title: doc.title,
        version: doc.version,
        updated_at: doc.updated_at,
        status,
        path: logical.length > 0 ? logical : logicalOf(rel),
      })
    }
    return docs.sort((a, b) => (a.doc_id < b.doc_id ? -1 : 1))
  }

  /**
   * 写一份文档。
   *
   * ## 它保证什么
   *
   * 1. **不会写出半个文件**：先写临时文件再 `rename`（同目录 rename 在
   *    POSIX 与 NTFS 上都是原子的）。
   * 2. **不会静默覆盖别人的写**：给了 `expectedVersion` 就先重读盘上的
   *    version，不符则抛 `VERSION_CONFLICT` 且**什么都不写**。
   *
   * 3. **不会有两个写者同时处在临界区内**：`acquireLock` 用独占创建
   *    （`open(..., 'wx')`）做互斥，把"重读 → 校验 → rename"整段包起来。
   *
   * 4. **落盘之后尝试提交到文档仓库**（`U-DOC-01`）：这次提交让"删除可恢复"
   *    成为可能。它**失败只降级**（`lastGitDegrade` 可读）—— 文件写成功就是
   *    成功，历史是派生物。
   *
   * ## 为什么第 3 条必要（而不是"乐观控制就够了"）
   *
   * 版本校验只能**缩小**覆盖窗口，关不掉它：
   *
   * ```
   *   A: 重读 version → 3
   *   B: 重读 version → 3      ← A 还没 rename
   *   A: 算出 4，rename         ← 成功
   *   B: 算出 4，rename         ← 覆盖了 A，且版本号相同
   * ```
   *
   * B 的校验会通过（那时盘上确实是 3），于是**静默覆盖**前写者的增量。
   * 加上互斥后 B 会等到 A 释放，重读时看到 4，正确地抛 `VERSION_CONFLICT`。
   *
   * 锁用独占创建而不是 `flock` / `LockFileEx`：后者要原生模块，违背零依赖。
   * 陈旧锁（持锁进程崩了）由 `staleMs` 抢回，见 `docs/lock.js`。
   *
   * @param {string} docId
   * @param {Record<string, string | number>} meta
   * @param {string} body
   * @param {{ expectedVersion?: number, commitMessage?: string, commitPaths?: string[], op?: string, historyNote?: string, summary?: string, recordHistory?: boolean, lockTimeoutMs?: number, lockStaleMs?: number }} [options]
   *   `expectedVersion`：期望的当前版本。`0` 表示"期望文件不存在"。
   *   不给则不做校验（仅供内部无条件写入使用）。
   *   commitMessage：这次写入在文档仓库里的提交消息。缺省 doc: update。
   *   commitPaths：除主文件外，本次还产出的路径（如版本快照）。
   */
  #write(docId, meta, body, options = {}) {
    this.#ensure()
    /**
     * 写到哪：
     *
     * - meta 里有 `path`（`create` 给了逻辑路径、`move` 正在改地址）⇒ 按它算；
     * - 否则按清单/平铺旧位置找；
     * - 都没有 ⇒ 落到根下的平铺旧位置（**向后兼容**：没有逻辑路径的文档
     *   一直是这么存的，不能因为引入布局就把它们的写路径改掉）。
     */
    const logical = typeof meta.path === 'string' ? String(meta.path) : undefined
    const path = this.#pathOf(docId, undefined, logical) ?? join(this.root, `${docId}.md`)

    // 互斥（U-CAP-03 / U-ERR-06）：把整个"重读 → 校验 → rename"包起来。
    // 必须在 try/finally 里 —— 任何一步抛错（版本冲突、磁盘满）都不能把锁留下，
    // 否则那份文档会被永久锁死。
    const lock = acquireLock(this.root, {
      ...(options.lockTimeoutMs === undefined ? {} : { timeoutMs: options.lockTimeoutMs }),
      ...(options.lockStaleMs === undefined ? {} : { staleMs: options.lockStaleMs }),
    })

    try {
      return this.#writeLocked(docId, meta, body, path, options)
    } finally {
      lock.release()
    }
  }

  /**
   * 把元信息 + 正文渲染成**三部分形态**的完整文件文本。
   *
   * ## 为什么渲染要读一遍旧文件
   *
   * 三部分里有几段**不是由本次写入产生的**，却必须原样保留：
   *
   * | 段 | 谁写的 | 渲染时怎么办 |
   * |---|---|---|
   * | 内容简介 | 调用方（可选） | 没给就沿用旧的；都没有就留空 |
   * | 文档关系 | 将来的关系维护逻辑 / 人 | **沿用旧的** |
   * | 编辑历史 | 本 store 自己追加 | 读旧 + 追加一行 |
   * | 元评论 | 人或审核服务 | **沿用旧的** |
   * | 文件状态 | 人或流程 | **沿用旧的**，缺省 `active` |
   *
   * 如果每写一次就把这几段重置成空，那么"往文档里追加一段"就会顺手抹掉
   * 它的元评论与状态 —— 那是最难被发现的数据丢失：文件还在，内容没了，
   * 而且没有任何报错。
   *
   * ## 编辑历史为什么不记 commit SHA
   *
   * 记了自己 SHA 的文本无法包含"写下这条记录的那个提交"的 SHA：写进去 →
   * 内容变 → SHA 变 → 记录立刻过期；`commit --amend` 又会再变一次。
   * 所以只记 `#序号 / 时间 / 操作 / 改了什么`，与提交的对应靠
   * **`#序号` ↔ 第 N 次触碰该文件的 commit**（设计 §4.3）。
   *
   * @param {Record<string, string | number | boolean | string[]>} meta
   * @param {string} body 用户正文（不含 `## 文件内容` 标题）。
   * @param {{ op?: string, historyNote?: string, summary?: string, recordHistory?: boolean, relations?: { kind: string, target: string, note: string }[] }} [options]
   * @returns {string}
   * @private
   */
  #render(meta, body, options = {}) {
    const docId = String(meta.doc_id ?? '')
    const logical = typeof meta.path === 'string' ? String(meta.path) : undefined
    const path = this.#pathOf(docId, undefined, logical)
    /** @type {ReturnType<typeof parseShapedDoc>} */
    let previous
    if (docId.length > 0 && path !== undefined && existsSync(path)) {
      previous = parseShapedDoc(readFileSync(path, 'utf8'))
    }

    const previousHistory = previous?.history ?? []
    /** @type {{ index: number, at: string, op: string, note: string }[]} */
    let history = previousHistory
    if (options.recordHistory !== false) {
      const nextIndex = previousHistory.reduce((max, row) => Math.max(max, Number(row.index) || 0), 0) + 1
      history = [
        {
          index: nextIndex,
          at: String(meta.updated_at ?? meta.created_at ?? this.now()),
          op: String(options.op ?? 'update'),
          note: String(options.historyNote ?? ''),
        },
        ...previousHistory,
      ]
    }

    const summary = options.summary ?? previous?.summary ?? ''
    const text = String(body ?? '').replace(/^\n+/, '')

    return renderShapedDoc({
      meta,
      summary,
      /**
       * 文档关系：默认沿用旧的（普通写入不该动关系）。
       *
       * `options.relations` 是给 `move` 用的覆盖口 —— 移动必须改写入边，
       * 而"改写入边"与"写正文"要在**同一次渲染**里完成，否则会多出一个
       * 只改了关系的中间版本。
       */
      relations: options.relations ?? previous?.relations ?? [],
      history,
      body: `${CONTENT_PREFIX}${text}`,
      metaComment: previous?.metaComment ?? '',
      status: previous?.status !== undefined && previous.status.length > 0 ? previous.status : 'active',
    })
  }

  /**
   * 拿到锁之后的实际写入。
   *
   * 抽出来是为了让 `#write` 的锁范围**一眼可见**：从这个方法进来就一定
   * 已经持锁，`finally` 一定释放。若把几十行校验混在 try 里，
   * "锁有没有覆盖到 rename"要靠逐行数，很容易看漏。
   *
   * @param {string} docId
   * @param {Record<string, string | number>} meta
   * @param {string} body
   * @param {string} path
   * @param {{ expectedVersion?: number, commitMessage?: string, commitPaths?: string[], op?: string, historyNote?: string, summary?: string, recordHistory?: boolean, lockTimeoutMs?: number, lockStaleMs?: number }} options
   */
  #writeLocked(docId, meta, body, path, options) {
    const expected = options.expectedVersion
    if (expected !== undefined) {
      /**
       * 版本号必须是非负整数。
       *
       * 挡在 store 层而不是工具层，因为这个函数是**唯一权威**：任何前端
       * （MCP 工具、插件、将来的别的东西）都经过这里。若让一个 `1.5` 或
       * `'3'` 进来，比较会静默失配 → 每次都冲突，而错误信息看起来像
       * "别人改了" —— 那会把一个输入错误伪装成并发冲突，很难查。
       */
      if (!Number.isInteger(expected) || expected < 0) {
        throw new MemoryError(
          ERR.INVALID_REQUEST,
          `expected_version must be a non-negative integer, got ${JSON.stringify(expected)}`,
          { expected_version: expected },
        )
      }
      const actual = this.#onDiskVersion(path)
      if (actual !== expected) {
        throw new MemoryError(
          ERR.VERSION_CONFLICT,
          actual === null
            ? `document ${JSON.stringify(docId)} already exists but its version cannot be read; refusing to overwrite it blindly`
            : `document ${JSON.stringify(docId)} is at version ${actual}, expected ${expected}; ` +
              'another writer changed it (re-read the document and retry)',
          { doc_id: docId, expected_version: expected, actual_version: actual },
        )
      }
    }

    // 临时文件名必须**每次唯一**。
    //
    // 原先是固定的 `${path}.tmp` —— 并发写同一份文档时两个写者会写同一个
    // 临时文件，然后抢着 rename 它：后一个会得到 `EPERM`（Windows 上把
    // 已被移走的文件再 rename）或把对方的正文覆盖掉再 rename 成同一份。
    //
    // 这是并发测试用大文档把窗口撑宽之后**当场暴露**的：4 个写者全部
    // `EPERM`，而 `conflicts` 是 0 —— 说明它们连版本冲突都没走到，
    // 全卡在 rename 上。
    //
    // pid + 单调计数器足够区分同进程的多实例与不同进程；不需要随机数。
    this.tempCounter = (this.tempCounter ?? 0) + 1
    const temp = `${path}.${process.pid}.${this.tempCounter}.tmp`
    // 目标目录按需创建：语义目录布局下第一次写 `build/x.md` 时
    // `<root>/build/` 还不存在。不建就会 ENOENT —— 而那个错误信息长得
    // 像"路径写错了"，其实只是差一层目录。
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(temp, this.#render(meta, body, options), 'utf8')
    try {
      renameSync(temp, path)
    } catch (error) {
      // rename 失败（磁盘满、目标被占用）时清掉临时文件，否则它会一直
      // 堆在文档目录里，而目录里的 `.md` 会被 listDocs 当成文档读 ——
      // 一个残留的 .tmp 不会被当成 .md，但会占空间且让排障困惑。
      try {
        rmSync(temp, { force: true })
      } catch {
        // 清理失败不该掩盖真正的错误。
      }
      throw error
    }

    // 登记位置（`U-DOC-06`）：清单是"这份文档在哪个文件"的索引。
    //
    // 必须在 rename **之后**登记 —— 否则清单会短暂指向一个不存在的文件；
    // 而 `read` 对"清单说在这、实际不在"的处理是丢掉这条再重建，
    // 于是那个短暂的错误状态会让下一次读多扫一遍全树。
    this.layout.record(docId, this.#relOf(path))

    // ── 落盘成功之后立刻提交（`U-DOC-01`）──
    //
    // ## 为什么提交放在**锁内**（就是这里，`#writeLocked` 里）
    //
    // 两个选择都有代价，逐个算过：
    //
    // | 放在哪 | 好处 | 代价 |
    // |---|---|---|
    // | **锁内**（现在） | 每个 commit 的树内容与该次写入**严格对应**；两次提交不会交错 | 持锁时间多出一次 git spawn（Windows 上实测几十毫秒） |
    // | 锁外 | 持锁时间保持纯文件写入那么短 | 两个进程可能同时 `git add`/`commit`，撞上 git 自己的 `index.lock` → 其中一个失败；失败方那条变更留在工作区未提交，若该文档此后再不被触碰，它就**永远不进历史** |
    //
    // 选锁内，理由是**后者的失败是静默丢历史**，而前者的代价只是吞吐：
    // 锁的默认超时是 2 秒，一次提交几十毫秒，意味着单目录仍有几十次写/秒的
    // 上限 —— 对"文档层"这个量级完全够用。而"历史里少了一次变更"是不可逆的，
    // 且要到用户想恢复时才会发现。
    //
    // 另外：锁内提交顺带让 git 的 `index.lock` 与我们的 `.write.lock` 覆盖同一
    // 临界区，两个锁不会互相竞争 —— 只有一把锁在管事。
    this.#commitDoc(path, options, meta)
  }

  /**
   * 提交一次文档变更。**失败只降级，绝不抛错。**
   *
   * 为什么不能抛：文件已经写成功了。设计与本项目的一条硬规则是同构的 ——
   * **markdown 是真相，git 只是历史**。因为历史写不下去就让"保存一份文档"失败，
   * 是把可重建的派生数据提到了真相之上。
   *
   * 缺失的历史由下一次提交补上：`git add` 暂存的是**文件的当前内容**，
   * 所以即使这次提交失败，下次对该路径的提交会把这份内容一起带进历史。
   *
   * ## 为什么路径是显式给的，而不是 `git add --all`
   *
   * `--all` 会把**同一时刻别人刚写、还没轮到提交的文件**一并卷进这次提交。
   * 那不会丢数据，但会让历史把别人的改动记在我们的提交消息下 ——
   * 而"这次提交改了什么"是这条历史唯一的价值。所以只提交本次确实碰过的路径。
   *
   * 顺带一个必须显式列的点：`mutate` 会先写一份 `docId.v<旧版本>.md` 快照
   * （保留旧版正文），它也是本次的产物。漏了它，快照会永久显示为未跟踪，
   * 而且历史里少一份 —— 靠 `#write` 的 `commitPaths` 传进来。
   *
   * @param {string} path 本次写入的文件绝对路径。
   * @param {{ commitMessage?: string, commitPaths?: string[] }} options
   * @param {Record<string, string | number>} meta
   * @private
   */
  #commitDoc(path, options, meta) {
    const at = String(meta.updated_at ?? meta.created_at ?? this.now())
    const message = options.commitMessage ?? 'doc: update'

    // 只提交**此刻真实存在**的路径：快照可能因并发被别的写者先提交掉，
    // 让 `git add` 去报一个不存在的路径会白白失败一次。
    const paths = [path, ...(options.commitPaths ?? [])].filter((candidate) => existsSync(candidate))

    const current = this.repo.status()

    // git 跑不起来：不是错误。文档照写，历史缺席，状态可读。
    if (current.state === 'unavailable') {
      this.#recordGitDegrade('docs-git-unavailable', current.reason ?? 'git is unavailable')
      return
    }

    // 目录存在但还不是仓库：**自动初始化**，用户不必手动。
    // 设计上这是必要的 —— 否则每个用户都要在自己项目里先跑一遍
    // `git init`，而"文档层需要 git"这件事本身不该由用户承担。
    if (current.state === 'absent') {
      const initialised = this.repo.init()
      if (!initialised.ok) {
        this.#recordGitDegrade('docs-git-init', initialised.reason ?? 'git init failed')
        return
      }
      /**
       * `init()` 刚写完 `.gitignore`（只在文件不存在时写，不覆盖用户的修改），
       * 而布局清单 `.layout.json` 是**派生缓存**，不该进历史。
       *
       * 时机在这里是刻意的：`init()` 之前在 `#writeLocked` 里已经写过一次清单，
       * 那时 `.gitignore` 还不存在，`ensureIgnored` 会什么都不做（它不自己创建，
       * 免得漏掉 `git.js` 那几条 `*.tmp` / `.write.lock`）。所以要在 init 之后补一次。
       */
      this.layout.ensureIgnored()
    } else {
      // 已经是仓库：清单可能是在 init 之前写的，这里再确保一次（幂等）。
      this.layout.ensureIgnored()
    }

    /**
     * `.gitignore` 要跟着一起提交。
     *
     * 原因：`layout.ensureIgnored()` 会往 `.gitignore` 追加 `.layout.json`，
     * 而这一步常常发生在**提交之后**（init 刚写完文件时）—— 于是工作区留下
     * 一个 `M .gitignore`，`git status --porcelain` 就不干净了，
     * 而"每 N 次写入恰好 N 次提交 + 工作区干净"是 `docs-git.spec.js` 钉住的
     * 不变量。把它纳入本次提交，那条不变量继续成立。
     *
     * 代价：每次提交都带上 `.gitignore`，但内容没变时 git 不会记为变更。
     */
    const ignorePath = join(this.root, '.gitignore')
    const commitPaths = existsSync(ignorePath) ? [...paths, ignorePath] : paths

    const result = this.repo.commit({ paths: commitPaths, message, at })
    this.lastCommit = {
      committed: result.committed,
      ...(result.sha === undefined ? {} : { sha: result.sha }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      at,
    }

    // "nothing to commit" 不是失败：同内容重复写入时 git 本来就没有变更。
    if (!result.committed && result.reason !== 'nothing to commit') {
      this.#recordGitDegrade('docs-git-commit', result.reason ?? 'commit failed')
    }
  }

  /**
   * 记一条 git 降级。
   *
   * 三处都写：内存状态（`lastGitDegrade`，给 `memory_stats` 读）、
   * 注入回调（给插件侧汇总）、不抛错（因为调用它的路径已经成功写盘了）。
   *
   * @param {string} kind
   * @param {string} reason
   * @private
   */
  #recordGitDegrade(kind, reason) {
    const at = this.now()
    this.lastGitDegrade = { kind, reason, at }
    try {
      this.degrade?.(kind, new Error(reason))
    } catch {
      // 上报本身失败不该改变"文档写成功了"这个事实。这里刻意吞掉，
      // 且**不**再记一条降级 —— 否则上报失败会递归地需要上报。
      // 诊断价值已由 `lastGitDegrade` 保全。
    }
  }

  /**
   * git 层状态（给 `memory_stats` 与测试读）。
   *
   * @returns {{ repo: { state: string, reason?: string, bin?: string }, lastCommit: { committed: boolean, sha?: string, reason?: string, at: string } | undefined, lastDegrade: { kind: string, reason: string, at: string } | undefined }}
   */
  gitStatus() {
    return {
      repo: this.repo.status(),
      lastCommit: this.lastCommit,
      lastDegrade: this.lastGitDegrade,
    }
  }

  /**
   * 读盘上某份文档的 version。
   *
   * `0` 表示文件不存在（"还没有任何版本"），`null` 表示文件存在但读不出来
   * ——这两种在并发校验里含义不同：前者对 `expectedVersion: 0` 是**匹配**的，
   * 后者永远是冲突（宁可报错，也不盲改一个看不懂的文件）。
   *
   * @param {string} path
   * @returns {number | null}
   */
  #onDiskVersion(path) {
    if (!existsSync(path)) return 0
    try {
      const { meta } = parseDocText(readFileSync(path, 'utf8'))
      /**
       * 只有**带完整 frontmatter** 的文件才算"读得出版本"。
       *
       * 这是个刻意的严格判定：`parseDocText` 本身很宽松（没有 frontmatter
       * 就当空 meta + 全文正文），于是"缺 version 的 .md 文件"会被读成
       * version 1。如果这里也宽松，一份被外部改坏/手写的文件就会被当成
       * version 1 然后**静默覆盖**——正是要防的那个事。
       *
       * `doc_id` 与 `version` 都在，才认为这是我们写出的文档。
       */
      if (typeof meta.version !== 'string' || typeof meta.doc_id !== 'string') return null
      const version = Number(meta.version)
      return Number.isFinite(version) ? version : null
    } catch {
      return null
    }
  }

  /**
   * 创建一份文档。
   *
   * @param {object} input
   * @param {string} input.title
   * @param {string} [input.body] 初始正文。
   * @param {string} [input.summary] 内容简介（一句话）。不给就留空 ——
   *   **不要替调用方编一句**：摘要写错了比没有更糟，它会被注入给模型当依据。
   * @param {string} [input.path] 逻辑路径（**项目根相对**），例如
   *   `build/构建约定.md`。它决定"文档之间的关系怎么写"以及 `move` 能不能追踪它。
   *
   *   | 传什么 | 结果 |
   *   |---|---|
   *   | 不传 | 文档没有逻辑路径（**合法**，老文档都这样）；此时 `move` 会拒绝 |
   *   | 合法相对路径 | 归一化后写进 frontmatter 的 `path` |
   *   | 绝对路径 / 含 `..` / 空串 | 抛 `E_INVALID_REQUEST`（原因见 `validateLogicalPath`） |
   * @returns {{ doc_id: string, title: string, version: number }}
   */
  create(input) {
    const title = String(input.title ?? '').trim()
    const docId = docIdFromTitle(title)
    // 先校验逻辑路径：**在写任何东西之前**失败。
    // 校验放在这里而不是 `#write` 里，是为了让"参数不合法"这一类错误
    // 与"文档已存在"这类错误处在同一个阶段 —— 都不留下半成品。
    const logicalPath = validateLogicalPath(input.path)
    /** 目标磁盘位置（给了 `path` 就是它，否则按已有位置 / 平铺旧位置找）。 */
    const targetPath = this.#pathOf(docId, undefined, logicalPath)
    if (targetPath !== undefined && existsSync(targetPath)) {
      throw new MemoryError(ERR.LABEL_CONFLICT, `a document titled ${JSON.stringify(title)} already exists`, { doc_id: docId })
    }
    /**
     * 逻辑路径的**占用冲突**（`U-DOC-06`）。
     *
     * 两份文档不能指向同一个文件。这里查**清单**里的占用者：
     * 清单登记了但文件已被手工删掉的情形，也要拒绝 —— 否则两份文档会
     * 争同一个未来位置，谁后写谁赢，而"谁赢了"取决于时序。
     *
     * 磁盘上已有文件的情形由上面那条 `existsSync(targetPath)` 覆盖
     * （给了 `path` 时 `targetPath` 就是这条逻辑路径的磁盘位置）。
     * **不要**在这里再判一次 —— 那会是一段永远走不到的死代码，
     * 而"删掉它也不会让任何测试变红"正是死代码的判据（本目录的变异验证
     * 就是这么发现它的）。
     */
    if (logicalPath !== undefined) {
      const rel = physicalRelOf(logicalPath)
      if (rel !== undefined) {
        const holder = this.layout.findByRel(rel)
        if (holder !== undefined && holder !== docId) {
          throw new MemoryError(
            ERR.LABEL_CONFLICT,
            `logical path ${JSON.stringify(logicalPath)} is already used by document ${holder}`,
            { path: logicalPath, holder },
          )
        }
      }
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
    // `expectedVersion: 0` = 期望"还没有当前版本"。
    // 两个创建者同时进来时，后一个会拿到 VERSION_CONFLICT，而不是静默覆盖前一个。
    this.#write(
      docId,
      {
        doc_id: docId,
        title,
        version: 1,
        created_at: now,
        updated_at: now,
        // 逻辑路径（项目根相对）。必须进 **meta**（第二个参数，写进 frontmatter），
        // 不是 options —— 放错位置的后果很隐蔽：`path` 会被静默忽略，
        // 直到有人调 `move` 才报"这份文档没有逻辑路径"，而那时已经写了一堆文档。
        ...(logicalPath === undefined ? {} : { path: logicalPath }),
      },
      body,
      {
        expectedVersion: 0,
        commitMessage: `doc: create ${title}`,
        op: 'create',
        historyNote: '建立本文',
        ...(typeof input.summary === 'string' && input.summary.trim().length > 0
          ? { summary: input.summary.trim() }
          : {}),
      },
    )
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
    //
    // 快照也渲染成三部分形态：它是"这一版的完整样子"，形态不一致会让
    // 恢复出来的旧版读不出正文段。但**不追加历史行** —— 快照记录的是
    // 已经发生过的那一版，历史表里已经有对应条目了。
    this.#ensure()
    writeFileSync(
      this.#pathOf(doc.doc_id, doc.version),
      this.#render(
        { doc_id: doc.doc_id, title: doc.title, version: doc.version, created_at: doc.created_at, updated_at: doc.updated_at },
        doc.body,
        { recordHistory: false },
      ),
      'utf8',
    )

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
    } else if (operation === 'retract') {
      // 撤回：从**当前正文**移除该段，原位留墓碑（见 `retractSection`）。
      // 与 `supersede` 的区别只有一句：原文留不留。留 = 取代，走 = 撤回。
      body = retractSection(body, payload, String(payload.reason ?? ''), String(input.actor ?? 'model'))
    } else {
      const replacement = String(payload.replacement ?? '').trim()
      if (replacement.length === 0) throw new MemoryError(ERR.INVALID_REQUEST, 'supersede needs a non-empty replacement')
      body = supersedeSection(body, payload, replacement, String(input.actor ?? 'model'))
    }

    // 乐观并发：期望盘上还是我们刚读到的那个版本。
    // 若另一个写者在这期间改了它，这里会抛 VERSION_CONFLICT 且不写任何东西——
    // 比"后写者赢"好，因为后者会让前一个写者的增量**无声消失**。
    //
    // 调用方也可以自己传 `expected_version`（跨更长的窗口做校验）：
    // 比如模型读了文档、想了三步、再来追加，那三步里文档可能已经变了。
    // 传了就以调用方的为准 —— 那是更严格的断言。
    const expectedVersion =
      input.expected_version === undefined ? doc.version : Number(input.expected_version)
    this.#write(
      doc.doc_id,
      { doc_id: doc.doc_id, title: doc.title, version: nextVersion, created_at: doc.created_at, updated_at: now },
      body,
      {
        expectedVersion,
        commitMessage: `doc: ${operation} ${doc.title}`,
        // 快照是本次产物：不带上它就永久未跟踪，且历史里缺一版。
        commitPaths: [this.#pathOf(doc.doc_id, doc.version)],
        op: operation,
        historyNote: historyNoteOf(operation, payload),
      },
    )
    return { doc_id: doc.doc_id, version: nextVersion, operation }
  }

  /**
   * 移动一份文档的**逻辑地址**，并在**同一个提交**里改完所有入边。
   *
   * ## 为什么移动必须是一个原子操作（设计 §5.2）
   *
   * 引用是路径 ⇒ 移动一篇文档会让所有指向它的路径失效。若"先移了再说"，
   * 中间状态是一个**没有入边的孤儿**：别处的「文档关系」还指着老地址，
   * 而那些地址已经不存在了。这种断链不会报错，只会在某天有人顺着链接
   * 找不到东西时才发现。
   *
   * 所以这里一次做完三件事，且只提交一次：
   *
   * 1. 被移动文档：`meta.path` 改成新地址 + 追加一条编辑历史；
   * 2. 每个入边被改写的文档：改 `文档关系` 的 `target` + 追加一条编辑历史；
   * 3. 一次 `repo.commit`。
   *
   * ## 物理文件不动
   *
   * 当前存储是**按 `doc_id` 平铺**（`<root>/<doc_id>.md`），还没有语义目录布局。
   * 所以这次移动动的是**逻辑地址**（`meta.path` 与所有引用），不是磁盘路径。
   * 这不是偷懒：在平铺布局下"把文件挪到语义目录"会同时破坏 `#pathOf` 的
   * 全部调用点与所有既有测试，属于另一件事（存储布局），不该混进 `move`。
   *
   * 因此 `move` 现在**不会**让任何文件改名。它的价值在于：**引用不断链**。
   *
   * ## 不做的事（留给 service 层）
   *
   * 记忆里的 `source_anchor` 也带路径。store 看不到记忆库，所以这里**不碰**，
   * 而是把受影响的地址作为 `pendingMemoryUpdates` 返回，由 `service` 处理。
   * 越界去改记忆会让"文档层"反向依赖"记忆层"，依赖方向就反了。
   *
   * @param {object} input
   * @param {string} input.doc_id
   * @param {string} input.to 新地址（项目根相对）。
   * @param {string} [input.actor]
   * @param {number} [input.lockTimeoutMs]
   * @returns {{ doc_id: string, from: string, to: string, rewroteInbound: number, commit?: string, pendingMemoryUpdates: { doc_id: string, from: string, to: string }[], degraded?: string }}
   */
  move(input) {
    const docId = String(input.doc_id ?? '')
    const to = normalizeRef(String(input.to ?? ''))
    if (to.length === 0) {
      throw new MemoryError(ERR.INVALID_REQUEST, 'move needs a non-empty destination path', { doc_id: docId })
    }
    if (this.projectRoot === undefined) {
      throw new MemoryError(
        ERR.INVALID_REQUEST,
        'refusing to move: this DocStore was created without `projectRoot`, so project-root-relative ' +
          'references cannot be resolved. Pass `projectRoot` when constructing DocStore instead of guessing.',
        { doc_id: docId, to },
      )
    }

    const doc = this.read(docId)
    if (doc === undefined) {
      throw new MemoryError(ERR.NOT_FOUND, `no document with id ${docId}`, { doc_id: docId })
    }
    if (doc.shape !== 'shaped') {
      throw new MemoryError(
        ERR.INVALID_REQUEST,
        'only shaped documents have a logical path; migrate this document first ' +
          '(scripts/migrate-docs-shape.mjs), or pass `path` when creating new documents',
        { doc_id: docId, shape: doc.shape },
      )
    }

    const from = normalizeRef(String(doc.shaped?.meta?.path ?? ''))
    if (from.length === 0) {
      throw new MemoryError(
        ERR.INVALID_REQUEST,
        'this document has no logical path (`path` in frontmatter), so there is nothing for inbound ' +
          'references to have pointed at; set `path` first',
        { doc_id: docId },
      )
    }
    /**
     * 规范形式：剥掉 `.level-memory/` 前缀、归一化反斜杠后的**物理相对路径**。
     *
     * 提前算，因为"是不是同一个地址"也要按规范形式判：
     * `from === to` 用字符串比会漏掉 `a/A.md` vs `.level-memory/a/A.md`
     * 这种"其实是同一处"的移动 —— 那会白跑一遍，还会留下一次没必要的提交。
     */
    const fromKey = physicalRelOf(from)
    const toKey = physicalRelOf(to)
    if (fromKey !== undefined && toKey !== undefined && fromKey === toKey) {
      return { doc_id: docId, from, to, rewroteInbound: 0, rewroteDocuments: 0, pendingMemoryUpdates: [] }
    }

    // ── 扫全部入边（读操作，不持锁）──
    //
    // ## 比较必须走**规范形式**，不能直接比字符串
    //
    // 入边有两种合法写法，指的是同一份文档：
    //
    // | 写法 | 谁在用 |
    // |---|---|
    // | `a/A.md` | 文档根相对（本项目早期测试与部分调用方） |
    // | `.level-memory/a/A.md` | **项目根相对 —— 设计 §5.1 的规定写法，`list()` 返回的形式** |
    //
    // 早先这里用 `normalizeRef(target) !== from` 直接比，于是**符合我们自己规范的
    // 那一种写法一个都改不动**：`rewroteInbound: 0`、无异常、无降级 —— 用户以为
    // 移动完了，链接其实已经断了。这正是 `move` 要防的事，却是静默发生的。
    //
    // 现在两边都过 `physicalRelOf`，只要落到同一个物理位置就算同一目标。
    // 写回时**保留调用方原来的写法**（见 `restyleRef`）。
    /** @type {{ docId: string, meta: Record<string, unknown>, body: string, relations: { kind: string, target: string, note: string }[] }[]} */
    const affected = []
    /** 被改写的**入边条数**（一份文档可能有多条指向同一目标）。 */
    let rewrittenRelations = 0
    for (const entry of this.list()) {
      if (entry.doc_id === docId) continue
      const other = this.read(entry.doc_id)
      if (other === undefined || other.shape !== 'shaped') continue
      const relations = other.shaped?.relations ?? []
      let changed = false
      const nextRelations = relations.map((relation) => {
        const targetKey = physicalRelOf(relation.target)
        // 认不出（外链、非 markdown、非法写法）就原样保留 —— 不猜。
        if (targetKey === undefined || fromKey === undefined || targetKey !== fromKey) return relation
        changed = true
        rewrittenRelations += 1
        return { ...relation, target: restyleRef(relation.target, toKey, to) }
      })
      if (changed) {
        affected.push({
          docId: entry.doc_id,
          meta: /** @type {Record<string, unknown>} */ (other.shaped?.meta ?? {}),
          body: other.body,
          relations: nextRelations,
        })
      }
    }

    // ── 写：全在一个锁里，最后只提交一次 ──
    const lock = acquireLock(this.root, {
      ...(input.lockTimeoutMs === undefined ? {} : { timeoutMs: input.lockTimeoutMs }),
    })
    /** @type {Map<string, string>} 回滚用的原文（路径 → 内容） */
    const originals = new Map()

    /**
     * 物理搬家（`U-DOC-06`）。
     *
     * ## 目标位置怎么算
     *
     * 新位置 = `physicalRelOf(to)` 相对文档根。**冲突先查后写**：目标已被
     * 另一份文档占着（清单/磁盘任一处）就拒绝 —— 覆盖别人的文件不可逆，
     * 而报错可恢复。
     *
     * ## 回滚要恢复**三样**东西
     *
     * 1. 被移动文档的原文（可能已写到新位置）→ 写回旧位置并删掉新位置；
     * 2. 每个入边被改写文档的原文；
     * 3. 清单（`doc_id → 位置`）。
     *
     * 少恢复第 3 样，回滚后清单会指向新位置而文件在旧位置 —— 于是
     * `read` 会走"清单说在这、实际不在"的分支丢掉条目再重建，
     * 看着能自愈，但那一次重建会掩盖"刚才失败过一次"这件事。
     */
    const oldPath = this.#pathOf(docId)
    if (oldPath === undefined || !existsSync(oldPath)) {
      throw new MemoryError(ERR.NOT_FOUND, `the file for document ${docId} cannot be located`, { doc_id: docId })
    }
    const newRel = physicalRelOf(to)
    if (newRel === undefined) {
      throw new MemoryError(ERR.INVALID_REQUEST, `invalid destination path: ${JSON.stringify(to)}`, {
        doc_id: docId,
        to,
      })
    }
    const newPath = join(this.root, newRel.split('/').join(sep))
    if (newPath !== oldPath) {
      const holder = this.layout.findByRel(newRel)
      if (holder !== undefined && holder !== docId) {
        throw new MemoryError(
          ERR.LABEL_CONFLICT,
          `destination ${JSON.stringify(to)} is already used by document ${holder}`,
          { doc_id: docId, to, holder },
        )
      }
      if (existsSync(newPath)) {
        throw new MemoryError(
          ERR.LABEL_CONFLICT,
          `a file already exists at ${JSON.stringify(to)}; refusing to overwrite it`,
          { doc_id: docId, to },
        )
      }
    }
    const previousRel = this.#relOf(oldPath)

    try {
      originals.set(oldPath, readFileSync(oldPath, 'utf8'))
      mkdirSync(dirname(newPath), { recursive: true })
      writeFileSync(
        newPath,
        this.#render(
          { .../** @type {Record<string, any>} */ (doc.shaped?.meta ?? {}), path: to, updated_at: this.now() },
          doc.body,
          { op: 'move', historyNote: `移动：${from} → ${to}` },
        ),
        'utf8',
      )
      if (newPath !== oldPath) {
        rmSync(oldPath, { force: true })
        this.layout.record(docId, newRel)
      }

      for (const item of affected) {
        const path = this.#pathOf(item.docId)
        if (path === undefined) continue
        originals.set(path, readFileSync(path, 'utf8'))
        writeFileSync(
          path,
          this.#render(
            { .../** @type {Record<string, any>} */ (item.meta), updated_at: this.now() },
            item.body,
            { op: 'move-inbound', historyNote: `入边改写：${from} → ${to}`, relations: item.relations },
          ),
          'utf8',
        )
      }

      // 一次提交：新位置 + **旧位置**（让 git 记成 rename）+ 每个被改写的入边。
      //
      // 旧位置的文件已经从磁盘删掉了，`git add -- <已删除的受跟踪文件>`
      // 仍然退出 0 并把删除暂存 —— 实测确认过。所以不需要 `git add --all`
      // （那会把别人在途的改动卷进这次提交，让提交消息失真）。
      const committed = this.repo.commit({
        paths: [oldPath, newPath, ...originals.keys()],
        message: `doc: move ${from} -> ${to}`,
        at: this.now(),
      })
      this.lastCommit = { ...committed, at: this.now() }
      if (committed.committed !== true) {
        this.#recordGitDegrade('docs-git-commit', String(committed.reason ?? 'commit failed'))
      }

      // 旧目录空了就顺手清掉，免得留下空壳目录让人以为还有东西。
      // 失败无所谓（可能非空、可能是根的上一层）。
      try {
        if (newPath !== oldPath) rmdirIfEmpty(dirname(oldPath), this.root)
      } catch {
        // 清理空目录是整洁性优化，不影响正确性。
      }

      return {
        doc_id: docId,
        from,
        to,
        /**
         * 被改写的**入边条数**。
         *
         * 注意它是"条"不是"份"：同一份文档的「文档关系」表里可以有多条指向
         * 同一目标（例如既写"依赖"又写"被引用"）。早先给的是 `affected.length`
         * （文档数），当一份文档里出现两种写法时，那个数会小于实际改动条数，
         * 于是读数看起来像"少改了一条"。分成两个字段，各自含义明确。
         */
        rewroteInbound: rewrittenRelations,
        /** 被改写的**文档份数**。 */
        rewroteDocuments: affected.length,
        fromPath: previousRel,
        toPath: newRel,
        ...(committed.sha === undefined ? {} : { commit: committed.sha }),
        pendingMemoryUpdates: [{ doc_id: docId, from, to }],
        ...(committed.committed === true ? {} : { degraded: String(committed.reason ?? 'commit failed') }),
      }
    } catch (error) {
      // 任何一步失败 → 把已经写过的全部恢复。移动是原子的：
      // 宁可什么都不发生，也不要留下"改了一半的入边"。
      for (const [path, raw] of originals) {
        try {
          writeFileSync(path, raw, 'utf8')
        } catch {
          // 恢复也失败时，只能把原始错误抛出去 —— 掩盖它更糟。
        }
      }
      // 新位置若已写出，删掉；清单恢复成旧位置。
      if (newPath !== oldPath) {
        try {
          rmSync(newPath, { force: true })
        } catch {
          // 同上。
        }
        this.layout.record(docId, previousRel)
      }
      throw error
    } finally {
      lock.release()
    }
  }

  /**
   * 从**历史**里真删除一段内容（`U-DOC-04`）。
   *
   * ## 与 `retract` 的根本区别
   *
   * | | `retract` | `purge`（这里） |
   * |---|---|---|
   * | 从哪移除 | 当前正文 | **全部历史** |
   * | 可恢复 | `git checkout` 能捞回来 | **不能** |
   * | 审计 | 普通记录 | **required**：写不下去就拒绝执行 |
   *
   * ## 为什么"历史没改写就不能算成功"
   *
   * 一个"正文删了、历史里还在"的实现**比不做更危险**：用户以为删了，
   * 实际没删，还可能到处转述"已经删了"。所以这里把历史改写当成**前置条件**
   * —— 改写不成功就抛错、一个字节都不改。宁可拒绝，绝不撒谎。
   *
   * ## 六处级联（设计 §6.1）在本函数里的落点
   *
   * | # | 级联项 | 这里怎么办 |
   * |---|---|---|
   * | 1 | 正文里的锚点串 | `#scrubAnchorReferences` 把 `锚点: <hash>` 改成"已真删除" |
   * | 2 | 记忆 `source_anchor` | **不在这里**：store 看不到记忆库，由 `service.purgeDoc` 级联 |
   * | 3 | 记忆 `content_hash` | 记忆正文没变 ⇒ 不用改 |
   * | 4 | 记忆 id | **不重算**（设计裁决）。`remappedMemoryIds` 恒 0 |
   * | 5 | 文档 version / 正文 hash | `#writeLocked` 递增版本 |
   * | 6 | commit SHA | `redactHistory` 返回 `changedShas` |
   *
   * ## 为什么"不重算 id"不会破坏判重
   *
   * 判重已改为按 `content_hash` 查索引（`index.findByContentHash`，见
   * `test/contract/content-hash-index.spec.js`），不再依赖
   * `memory_id === memoryIdFromContent(content_hash)` 这个等式。所以即使
   * 某条记忆的 id 与内容的派生值不一致，同样的内容仍然会被合并成一条。
   * 换句话说：那条裁决的前提**已经偿还**，不是空口承诺。
   *
   * @param {object} input
   * @param {string} input.doc_id
   * @param {{ path?: string[], hash?: string }} input.target 要真删除的那一段。
   * @param {string} [input.reason]
   * @param {string} [input.actor]
   * @param {(record: Record<string, unknown>) => void} input.audit **必需**的审计写入器。
   * @param {number} [input.lockTimeoutMs]
   * @returns {{ doc_id: string, purged: boolean, rewrittenCommits: number, changedShas: { from: string, to: string }[], rehashedAnchors: number, recoverable: false, warned?: string }}
   */
  purge(input) {
    const docId = String(input.doc_id ?? '')
    const doc = this.read(docId)
    if (doc === undefined) {
      throw new MemoryError(ERR.NOT_FOUND, `no document with id ${docId}`, { doc_id: docId })
    }

    const passage = findPassageIn(doc.body, /** @type {Record<string, unknown>} */ (input.target ?? {}))
    const needle = String(passage.text ?? '')
    if (needle.trim().length === 0) {
      throw new MemoryError(ERR.INVALID_REQUEST, 'refusing to purge an empty passage')
    }

    // 审计 required —— 先写，写不下去就一个字节都不改。
    //
    // 为什么把审计放在最前面而不是"顺手记一下"：真删除是不可逆的，
    // 事后唯一能回答"谁在什么时候删了什么"的就是这条记录。没有它，
    // 一次误删将永远无法追溯。
    if (typeof input.audit !== 'function') {
      throw new MemoryError(
        ERR.INVALID_REQUEST,
        'purge requires an audit writer; refusing to delete without a record of it',
      )
    }
    input.audit({
      type: 'doc.purge',
      doc_id: docId,
      title: doc.title,
      hash: passage.hash,
      reason: String(input.reason ?? ''),
      actor: String(input.actor ?? 'model'),
      at: this.now(),
      required: true,
    })

    this.#ensure()
    // 整个 purge 在一把锁里做完：改写历史、清理正文、清理锚点引用。
    //
    // 内部一律用 `#writeLocked`（不重新取锁）—— `#write` 会再取一次
    // `.write.lock`，同一进程内重复取锁会直接 LOCKED，那是我第一版的坑。
    const lock = acquireLock(this.root, {
      ...(input.lockTimeoutMs === undefined ? {} : { timeoutMs: input.lockTimeoutMs }),
    })

    try {
      const redaction = this.repo.redactHistory({ needle })
      if (!redaction.ok) {
        throw new MemoryError(
          ERR.STORAGE_UNAVAILABLE,
          'could not rewrite the document history: ' +
            `${redaction.reason ?? 'unknown error'}. The content may still be in the git history, ` +
            'so nothing was purged.',
          { doc_id: docId, reason: redaction.reason ?? 'unknown' },
        )
      }

      const now = this.now()

      // **必须重读**：`redactHistory` 内部会 `reset --hard` 到改写后的 HEAD，
      // 于是盘上内容已经变成"含这段文本的版本被抹掉之后"的样子，版本号也
      // 可能和我们进入函数时读到的不一样。用旧快照去写会直接 VERSION_CONFLICT
      // —— 那是我第一版的坑，而且错误信息看起来像"别人改了"，很难查。
      const current = this.read(docId) ?? doc
      const cleaned = String(current.body ?? '').split(needle).join('')
      const nextVersion = current.version + 1
      this.#writeLocked(
        docId,
        {
          doc_id: doc.doc_id,
          title: doc.title,
          version: nextVersion,
          created_at: doc.created_at,
          updated_at: now,
        },
        cleaned,
        this.#pathOf(docId),
        {
          expectedVersion: current.version,
          commitMessage: `doc: purge ${doc.title}`,
          commitPaths: [this.#pathOf(docId, doc.version)],
          op: 'purge',
          historyNote: '真删除一段：历史已改写',
        },
      )

      const rehashedAnchors = this.#scrubAnchorReferences(passage.hash, now)
      const pruned = this.repo.pruneHistory()

      return {
        doc_id: docId,
        // 被真删除那段的哈希：服务层要按它做记忆级联。
        hash: passage.hash,
        purged: true,
        rewrittenCommits: redaction.rewrittenCommits,
        changedShas: redaction.changedShas,
        rehashedAnchors,
        // 恒为 false：让调用方**不可能**把它误解成"还能恢复"。
        recoverable: /** @type {const} */ (false),
        ...(pruned.ok
          ? {}
          : {
              warned:
                'history was rewritten but old objects may still be in the object database ' +
                `(${pruned.reason ?? 'unknown'}); the old content could be recoverable by SHA until git gc runs`,
            }),
      }
    } finally {
      lock.release()
    }
  }

  /**
   * 把文档里指向"已被真删除的内容"的锚点串清理掉。
   *
   * 只改一种确定的模式：`锚点: <hash>`。别的写法（用户手写的说明文字里恰好
   * 出现该 hash）**不动** —— 猜着改用户正文比不改更糟。
   *
   * 返回被改写的锚点串**个数**（不是文档数）：一个文档里可能有多处引用同一段。
   *
   * @param {string} hash 被真删除那段的内容哈希。
   * @param {string} now
   * @returns {number}
   * @private
   */
  #scrubAnchorReferences(hash, now) {
    if (typeof hash !== 'string' || hash.length === 0) return 0
    const marker = `锚点: ${hash}`
    let changed = 0

    for (const entry of this.list()) {
      const docId = String(entry.doc_id ?? '')
      if (docId.length === 0) continue
      const doc = this.read(docId)
      if (doc === undefined) continue
      if (!doc.body.includes(marker)) continue

      const occurrences = doc.body.split(marker).length - 1
      const body = doc.body.split(marker).join('锚点: （已真删除）')
      this.#writeLocked(
        docId,
        {
          doc_id: doc.doc_id,
          title: doc.title,
          version: doc.version + 1,
          created_at: doc.created_at,
          updated_at: now,
        },
        body,
        this.#pathOf(docId),
        {
          expectedVersion: doc.version,
          commitMessage: `doc: purge anchor cleanup ${doc.title}`,
          op: 'purge',
          historyNote: '清理指向已真删除内容的锚点',
        },
      )
      changed += occurrences
    }

    return changed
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

/** 编辑历史里一条 note 的最大显示长度。 */
const HISTORY_NOTE_MAX = 40

/**
 * 引用路径的规范化形式，用于**比较**。
 *
 * 三件事：反斜杠转正斜杠、去掉开头的 `./`、去掉重复斜杠。
 *
 * 为什么要规范化再比：同一个目标在文本里可能有多种写法
 * （`./.level-memory/a.md`、`.level-memory/a.md`、`.level-memory\\a.md`），
 * 而它们指的是同一份文档。逐字比较会漏掉后两种，于是 `move` 后
 * **一部分入边没被改写** —— 那正是这个功能要防的事。
 *
 * 注意：规范化只用于**比较**，写回时用的是调用方给的 `to`
 * （见 `move` 的返回值 `to`）。擅自改写用户的写法是越界的。
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeRef(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
}

/**
 * 校验并归一化一条**逻辑路径**（项目根相对）。
 *
 * ## 为什么要校验，而不只是 `normalizeRef`
 *
 * `normalizeRef` 是给**比较**用的：它只负责让两种写法能对上，不判断合法性。
 * 把它的输出直接落进 frontmatter 会接受三类危险输入：
 *
 * | 输入 | 后果 |
 * |---|---|
 * | 绝对路径（`/etc/x.md`、`C:\x.md`） | 引用变成"这台机器上的某个位置"，换机器即失效；还可能把读者指到文档工作区**之外** |
 * | 含 `..` 的路径（`../../x.md`） | 逃出项目根。`move` 之后入边会指向项目外，等于制造悬空引用 |
 * | 空串 / 只有空白 | frontmatter 里出现一个"有但不指向任何东西"的 `path`，比没有更糟：`move` 会认为它有地址 |
 *
 * ## 为什么"缺省"与"给了空串"要区别对待
 *
 * 没给 `path` = 用户不想设地址，**合法**（老文档都这样）。
 * 给了 `path: '   '` = 他以为设了，其实没有 —— 这种情况必须报错，
 * 否则 `move` 会在很久以后才告诉他"这份文档没有逻辑路径"。
 *
 * @param {unknown} value
 * @returns {string | undefined} 归一化后的路径；未提供时返回 `undefined`。
 * @throws {MemoryError} 提供了但不合法。
 */
function validateLogicalPath(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new MemoryError(ERR.INVALID_REQUEST, `path must be a string, got ${typeof value}`, {
      field: 'path',
    })
  }
  const raw = value.trim()
  if (raw.length === 0) {
    throw new MemoryError(
      ERR.INVALID_REQUEST,
      'path was provided but is empty; omit it entirely if this document should have no logical path',
      { field: 'path' },
    )
  }
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new MemoryError(
      ERR.INVALID_REQUEST,
      `path must be relative to the project root, not absolute: ${JSON.stringify(raw)}`,
      { field: 'path', value: raw },
    )
  }
  const normalized = normalizeRef(raw)
  if (normalized.length === 0) {
    throw new MemoryError(ERR.INVALID_REQUEST, `path normalizes to nothing: ${JSON.stringify(raw)}`, {
      field: 'path',
      value: raw,
    })
  }
  const segments = normalized.split('/')
  if (segments.includes('..')) {
    throw new MemoryError(
      ERR.INVALID_REQUEST,
      `path must not escape the project root with "..": ${JSON.stringify(raw)}`,
      { field: 'path', value: raw },
    )
  }
  return normalized
}

/**
 * 机器维护的结构段（`## 内容简介` 等）。
 *
 * 列成常量而不是散在判断里：`retract` 要据此拒绝（不许用"撤回"绕开结构约束），
 * 将来加段只改这一处。`CONTENT_SECTION` **不在**其中 —— 它下面是用户正文。
 */
const STRUCTURAL_SECTIONS = Object.freeze([
  SHAPE_SECTIONS.SUMMARY,
  SHAPE_SECTIONS.RELATIONS,
  SHAPE_SECTIONS.HISTORY,
  SHAPE_SECTIONS.META,
  SHAPE_SECTIONS.STATUS,
])

/**
 * 从一次修改的 payload 里提炼一句可读的编辑历史 note。
 *
 * ## 为什么存"一句话"而不是完整内容
 *
 * 历史表是**无限增长**的一段（见设计 §4.2：它必须始终只有一个片段）。
 * 把每次修改的全文塞进去，会让这份文档的头部迅速膨胀到超过正文，
 * 而它的作用只是"让人知道第 N 次改了什么"。
 *
 * 完整内容在版本快照（`<id>.v<N>.md`）与 git 历史里 —— 那里才是查真相的地方。
 *
 * @param {string} operation
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
/**
 * 自底向上删掉空目录，最多删到 `stopAt`（不含）。
 *
 * ## 为什么需要它
 *
 * `move` 把 `build/x.md` 搬走之后，`<root>/build/` 会留下一个空目录。
 * 空目录无害，但它会让人以为"这里还有东西"，也让目录视图变脏 ——
 * 而"目录视图干净"正是语义布局存在的理由。
 *
 * ## 为什么要 `stopAt`
 *
 * 没有它就会一路删到根甚至上一级。`stopAt` 是文档根本身 —— 根不能删。
 *
 * @param {string} dir
 * @param {string} stopAt
 */
function rmdirIfEmpty(dir, stopAt) {
  let current = dir
  while (current !== stopAt && current.startsWith(stopAt)) {
    try {
      if (readdirSync(current).length > 0) return
      rmdirSync(current)
    } catch {
      // 目录非空 / 权限 / 已被别人删掉：都不是错误，停手即可。
      return
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/**
 * 把"新目标"套回**调用方原来那种写法**。
 *
 * ## 为什么必须保留写法
 *
 * 引用有两种合法写法：文档根相对（`a/A.md`）与项目根相对
 * （`.level-memory/a/A.md`，设计 §5.1 的规定写法）。移动时要改的是**地址**，
 * 不是**写法** —— 把用户的 `.level-memory/a/A.md` 悄悄改成 `c/A.md`，
 * 会让整份文档风格突然分裂，而且违反"擅自改写用户的写法是越界的"。
 *
 * ## 只保留「前缀有无」，不做别的粉饰
 *
 * | 原写法 | 结果 |
 * |---|---|
 * | 带 `.level-memory/` 前缀 | 新地址带前缀 |
 * | 不带前缀 | 新地址不带 |
 *
 * 分隔符统一用 `/`：`normalizeRef` 本来就是这么归一化的，而且
 * `\` 在 markdown 里是转义字符，写回反斜杠反而可能把链接写坏。
 * 这条刻意**不**做"还原反斜杠"——那是自作聪明。
 *
 * @param {string} original 原始 `target` 文本。
 * @param {string | undefined} toKey 新目标的**物理相对路径**（`a/A.md`）。
 * @param {string} to 调用方给的新地址（可能已带前缀，作为兜底）。
 * @returns {string}
 */
function restyleRef(original, toKey, to) {
  const raw = String(original ?? '')
  // 前缀判断看规范化后的形式，免得 `.level-memory\a\A.md` 这种漏判。
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '')
  const hadDocsPrefix = normalized === DOCS_DIR_SEGMENT || normalized.startsWith(DOCS_DIR_PREFIX)

  const base = toKey !== undefined ? toKey : normalizeRef(String(to ?? ''))
  // 先剥掉 `to` 自带的前缀，再按原写法的风格加回去 —— 保证"风格随原写法"，
  // 而不是"随 to 怎么写的"。
  const bare = base.startsWith(DOCS_DIR_PREFIX) ? base.slice(DOCS_DIR_PREFIX.length) : base
  return hadDocsPrefix ? `${DOCS_DIR_PREFIX}${bare}` : bare
}

function historyNoteOf(operation, payload) {
  const pick = operation === 'append' ? payload.text : operation === 'annotate' ? payload.note : payload.replacement
  const text = typeof pick === 'string' ? pick.replace(/\s+/g, ' ').trim() : ''
  if (text.length === 0) return ''
  return text.length <= HISTORY_NOTE_MAX ? text : `${text.slice(0, HISTORY_NOTE_MAX)}…`
}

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
 * 撤回某一段：把它**从当前正文移除**，原位留一块墓碑。
 *
 * ## 与 `supersede` 的区别（这是本函数存在的理由）
 *
 * | | `supersede` | `retract` |
 * |---|---|---|
 * | 原文 | **保留**在上方 | **移除** |
 * | 语义 | 有更好的替代 | 这段不该再出现了 |
 * | 锚点 | `superseded`（下方紧跟标记） | `superseded`（墓碑里带着哈希） |
 *
 * 两条都会让锚点变成 `superseded`，但达到的方式不同：`supersede` 靠"原文还在，
 * 下一个段落是标记"；`retract` 靠"原文不在了，但墓碑里记着它的哈希"。
 * `anchor.js` 的 `resolveAnchor` 两条都认。
 *
 * ## 为什么不是"让它凭空消失"
 *
 * 凭空消失 → 锚点落 `missing` → 调用方分不清"被撤回了"与"文档被改坏了"。
 * 前者该停止引用，后者该去查事故。混成一种状态就是把可诊断性丢掉。
 *
 * ## 为什么拒绝改结构段
 *
 * 内容简介 / 文档关系 / 编辑历史 / 元评论 / 文件状态这五段是**机器维护**的
 * （编辑历史由 store 自己追加、文档关系决定断链）。撤回它们等于让人用"撤回"
 * 绕开所有结构约束，那是一条不该存在的旁路。要改就改正文。
 *
 * @param {string} body
 * @param {Record<string, unknown>} payload `{ path: string[], hash?: string, reason?: string }`
 * @param {string} [reason] 撤回原因（进墓碑，便于人查）
 * @param {string} [actor]
 * @returns {string}
 */
export function retractSection(body, payload, reason, actor) {
  // ## 路径坐标系（这里必须统一，否则会"找不到段落"）
  //
  // `mutate` 拿到的是**剥掉了** `## 文件内容` 标题的正文（`read().body`），
  // 而 `read().passages` 里的路径是**带**那个标题的（`['文件内容','构建']`）。
  //
  // 两种写法调用方都会用：从 `read().passages` 拿到的路径直接回传是最自然的，
  // 所以这里把开头的 `文件内容` 去掉再查。**不**要求调用方自己转换 ——
  // 那是一个只有实现者知道的坐标系细节，不该外泄成 API 要求。
  const rawPath = Array.isArray(payload.path) ? payload.path.map(String) : []
  const lookupPath = rawPath[0] === CONTENT_SECTION ? rawPath.slice(1) : rawPath

  // 结构段检查用**原始路径**：`['内容简介']` 与 `['文件内容','内容简介']` 都该被拒。
  const head = rawPath[0] ?? ''
  if (head !== CONTENT_SECTION && STRUCTURAL_SECTIONS.includes(head)) {
    throw new MemoryError(
      ERR.INVALID_REQUEST,
      `refusing to retract the structural section "${head}"; only body content can be retracted`,
      { path: [...rawPath], structural: head },
    )
  }

  const passage = findPassageIn(body, { ...payload, path: lookupPath })

  const lines = String(body).split('\n')
  const startAt = passage.line - 1
  const endAt = startAt + passage.lines
  const before = lines.slice(0, startAt).join('\n').trimEnd()
  const after = lines.slice(endAt).join('\n').trimStart()

  const block = [
    `> **已撤回**（${actor ?? 'model'}）`,
    `> 原内容已从当前正文移除，保留此记录以备追溯。锚点: ${passage.hash}`,
    ...(typeof reason === 'string' && reason.trim().length > 0 ? [`> 原因：${reason.trim()}`] : []),
  ].join('\n')

  if (before.length === 0) return after.trim().length > 0 ? `${block}\n\n${after}` : `${block}\n`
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