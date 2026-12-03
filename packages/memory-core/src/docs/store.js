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
import { createDocRepo } from './git.js'
import { acquireLock } from './lock.js'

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
   * @param {{ expectedVersion?: number, commitMessage?: string, commitPaths?: string[] }} [options]
   *   `expectedVersion`：期望的当前版本。`0` 表示"期望文件不存在"。
   *   不给则不做校验（仅供内部无条件写入使用）。
   *   commitMessage：这次写入在文档仓库里的提交消息。缺省 doc: update。
   *   commitPaths：除主文件外，本次还产出的路径（如版本快照）。
   */
  #write(docId, meta, body, options = {}) {
    this.#ensure()
    const path = this.#pathOf(docId)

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
   * @param {{ expectedVersion?: number, commitMessage?: string, commitPaths?: string[] }} options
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
    writeFileSync(temp, renderDocText(meta, body), 'utf8')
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
    }

    const result = this.repo.commit({ paths, message, at })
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
    // `expectedVersion: 0` = 期望"还没有当前版本"。
    // 两个创建者同时进来时，后一个会拿到 VERSION_CONFLICT，而不是静默覆盖前一个。
    this.#write(
      docId,
      { doc_id: docId, title, version: 1, created_at: now, updated_at: now },
      body,
      { expectedVersion: 0, commitMessage: `doc: create ${title}` },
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
      },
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