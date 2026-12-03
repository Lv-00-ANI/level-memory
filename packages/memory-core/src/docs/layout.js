/**
 * 文档的**语义目录布局**（`U-DOC-06`）。
 *
 * ## 它解决什么问题
 *
 * 早先文档按 `doc_id` 平铺：`<root>/doc_ab12cd34.md`。人在文件管理器里
 * 看到的是一堆哈希名，`path`（`build/构建约定.md`）只是 frontmatter 里的
 * 一个字符串。`move` 能改 `path` 与所有入边，但磁盘不动。
 *
 * 于是「文档按语义分目录」这条设计只成立在引用层面，不成立在人的眼里。
 * 这个模块让磁盘位置**跟着 `path` 走**。
 *
 * ## 先有鸡还是先有蛋 —— 必须有一层显式映射
 *
 * 文件名由 `path` 决定，而 `path` 在文件**内容**（frontmatter）里。
 * 要按 path 找人得先读文件，要读文件得先知道 path。
 *
 * 三个候选，选了 A：
 *
 * | 方案 | 优点 | 缺点 | 结论 |
 * |---|---|---|---|
 * | **A. `<root>/.layout.json` 清单** | 简单、可原子写、可读可调试 | 多一个状态文件，可能失同步 | **采用** |
 * | B. 复用 sqlite 索引 | 已有事务 | 索引是**可丢的派生数据**；丢了就找不到文件，违反「markdown 是真相」 | 否决 |
 * | C. 每次冷启扫全树 | 无额外状态文件 | 深目录慢；且每次读都要扫 | 作为 A 的**兜底与自愈**，见下 |
 *
 * B 被否决的理由最关键：**「文件在哪」不能存在一个"可以整份删掉重建"的地方**。
 * 索引丢了大不了重建索引，但如果你连文件都找不到，就没有东西可以重建。
 *
 * ## 清单是**缓存**，不是真相（本模块的核心约束）
 *
 * 清单可能缺失、损坏、被手改、或在另一台机器上根本没同步过来。所以：
 *
 * - 清单**缺失** → 扫目录重建；
 * - 清单**损坏**（非法 JSON） → 当作空，扫目录重建；
 * - 清单指向的文件**不存在** → 丢掉那条，必要时重建；
 * - 清单里出现**越界路径**（绝对路径 / `..`） → 忽略那条（清单是磁盘文件，可能被手改）。
 *
 * 重建的依据是：每个文件的 frontmatter 里有 `doc_id`，扫一遍就能把
 * `doc_id → 实际位置` 恢复出来。**这才是"清单可丢"的前提** —— 否则删掉清单
 * 就等于全部文档消失。
 *
 * ## 版本快照跟着走
 *
 * 快照（`<basename>.v<N>.md`）放在**与当前版本同一个目录**，不撒到根。
 * 理由：快照是同一份文档的历史形态，把它们与其它文档混在根目录会让
 * "目录视图"重新变回一堆文件，那正是这一块要修的东西。
 *
 * @module docs/layout
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

import { parseShapedDoc } from './shape.js'

/** 清单文件名。点开头 ⇒ 不会被当成文档（`list()` 与扫描都跳过点开头）。 */
export const LAYOUT_FILE_NAME = '.layout.json'

/** 清单格式版本。将来改结构时用它判断"要不要重建"。 */
const LAYOUT_VERSION = 1

/**
 * 逻辑路径里可能带的文档工作区目录名。
 *
 * 设计 §5 的引用写成 `.level-memory/build/工具链.md`（项目根相对）。
 * 但磁盘上的文件在 `<root>/build/工具链.md` —— `root` **就是** `.level-memory`。
 * 所以要把这一层前缀剥掉，否则会得到 `<root>/.level-memory/build/...`（多一层）。
 */
export const DOCS_DIR_SEGMENT = '.level-memory'

/** 扫描时的最大深度。够用且防止符号链接成环时无限递归。 */
const MAX_SCAN_DEPTH = 16

/**
 * 把**逻辑路径**（项目根相对）转成**相对文档根的物理路径**。
 *
 * 纯函数、无 IO。三条规则：
 *
 * 1. 归一化（反斜杠 → 正斜杠）——与 `store.normalizeRef` 同一口径；
 * 2. 剥掉开头那一层 `.level-memory/`（见 `DOCS_DIR_SEGMENT`）；
 * 3. **校验**：绝对路径、`..`、空串一律返回 `undefined`。
 *
 * 第 3 条在 `create` 时已经做过一次，这里再做是因为**入参可能来自磁盘**
 * （清单/文件的 frontmatter 被手改过）。同一个校验放在两个入口，不是重复，
 * 是两个不同的信任边界。
 *
 * @param {unknown} logicalPath
 * @returns {string | undefined} 归一化后的相对路径（`/` 分隔）；非法时 `undefined`。
 */
export function physicalRelOf(logicalPath) {
  const raw = String(logicalPath ?? '').trim()
  if (raw.length === 0) return undefined

  const slashy = raw.replace(/\\/g, '/')
  // 绝对路径：`/x`、`C:/x`、`\\x`。先判再归一，免得归一化把它变成相对写法。
  if (slashy.startsWith('/') || /^[A-Za-z]:/.test(slashy)) return undefined

  /**
   * 按**段**处理，而不是字符串前缀替换。
   *
   * 踩过一次：`'.\\level-memory\\x.md'` 先把反斜杠转成 `/`，得到
   * `./level-memory/x.md`，再剥开头的 `./` 就变成 `level-memory/x.md` ——
   * **把 `.level-memory` 的第一个点吃掉了**，于是前缀匹配失败、路径多一层。
   *
   * 按段消歧没有这个问题：`.` 段直接丢弃；第一段是 `.level-memory`
   * （或它丢点的变体 `level-memory`，正是上面那个 bug 的产物）就剥掉。
   * 嵌套的 `.level-memory/.level-memory/x.md` 只剥一层 —— 与"路径是项目根相对"一致。
   */
  const segments = slashy.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments[0] === DOCS_DIR_SEGMENT || segments[0] === DOCS_DIR_SEGMENT.replace(/^\./, '')) segments.shift()
  const rel = segments.join('/')
  if (rel.length === 0) return undefined
  if (segments.includes('..')) return undefined
  // 必须以 `.md` 结尾 —— 这份存储只放 markdown。
  if (!/\.md$/.test(rel)) return undefined
  return rel
}

/**
 * 反方向：物理相对路径 → 逻辑路径。
 *
 * 加回 `.level-memory/` 前缀，因为 `path` 的坐标系是**项目根**（设计 §5.1）。
 * 这样 `list()` 报出来的 `path` 与文档之间互相引用的写法一致。
 *
 * @param {string} rel
 * @returns {string}
 */
export function logicalOf(rel) {
  const normalized = String(rel ?? '').replace(/\\/g, '/')
  return normalized.length === 0 ? normalized : `${DOCS_DIR_SEGMENT}/${normalized}`
}

/**
 * 从一份文档的文本里取 `doc_id`（重建清单用）。
 *
 * 新形态（三部分）与旧形态（扁平）都要认 —— 存量文档还是旧形态。
 *
 * @param {string} text
 * @returns {{ docId: string, logical: string } | undefined}
 */
export function identityOf(text) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n')
  const shaped = parseShapedDoc(raw)
  if (shaped !== undefined) {
    const docId = String(shaped.meta.doc_id ?? '').trim()
    if (docId.length === 0) return undefined
    return { docId, logical: String(shaped.meta.path ?? '').trim() }
  }
  // 旧形态：自己解析 frontmatter（不 import store.js，避免环形依赖）。
  if (!raw.startsWith('---')) return undefined
  const end = raw.indexOf('\n---', 3)
  if (end < 0) return undefined
  /** @type {Record<string, string>} */
  const meta = {}
  for (const line of raw.slice(3, end).split('\n')) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    meta[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  const docId = String(meta.doc_id ?? '').trim()
  if (docId.length === 0) return undefined
  return { docId, logical: String(meta.path ?? '').trim() }
}

/**
 * 造一个布局句柄。
 *
 * @param {object} options
 * @param {string} options.root 文档根目录。
 * @returns {object}
 */
export function createLayout(options) {
  const root = options.root

  /** @type {Map<string, string> | undefined} docId → 相对 root 的物理路径（`/` 分隔） */
  let entries
  /**
   * 上次 `load` 的状态，供诊断与测试断言。
   * @type {'unloaded' | 'ok' | 'absent' | 'corrupt' | 'rebuilt'}
   */
  let lastState = 'unloaded'
  /** 本次进程是否已经尝试过重建（避免每次 miss 都扫全树）。 */
  let rebuildAttempted = false

  /** @returns {string} */
  const layoutPath = () => join(root, LAYOUT_FILE_NAME)

  /**
   * 读清单。缺失/损坏都不抛错 —— 它们是**预期**情形（新目录、被手删、被手改）。
   *
   * @returns {Map<string, string>}
   */
  function load() {
    if (entries !== undefined) return entries
    entries = new Map()
    const path = layoutPath()
    if (!existsSync(path)) {
      lastState = 'absent'
      return entries
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      // 非法 JSON：清单是**缓存**，坏了就当没有，交给重建。
      lastState = 'corrupt'
      return entries
    }
    if (parsed === null || typeof parsed !== 'object' || Number(parsed.version) !== LAYOUT_VERSION) {
      lastState = 'corrupt'
      return entries
    }
    for (const [docId, rel] of Object.entries(parsed.entries ?? {})) {
      // **再校验一次**：清单是磁盘上的文件，可能被手改成 `../../etc/passwd`。
      const safe = physicalRelOf(rel)
      if (safe === undefined) continue
      entries.set(String(docId), safe)
    }
    lastState = 'ok'
    return entries
  }

  /** 原子写清单（临时文件 + rename，避免半个 JSON）。 */
  function save() {
    mkdirSync(root, { recursive: true })
    const payload = {
      version: LAYOUT_VERSION,
      entries: Object.fromEntries([...load().entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))),
    }
    const temp = `${layoutPath()}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(temp, layoutPath())
    lastState = 'ok'
  }

  /**
   * 扫目录重建清单。
   *
   * 跳过：点开头的名字（`.git`、`.agent.md`、`.layout.json`、`.write.lock`）、
   * `README.md`、`node_modules`、以及版本快照（`*.v<N>.md`）。
   *
   * ## `persist`：**读时只在内存重建，不写盘**
   *
   * 读操作（`read` / `list` / `pathOf`）不该有副作用 —— 一次查询就改写磁盘、
   * 还可能在文档仓库里产生未跟踪文件，是很糟的行为。所以读路径一律
   * `persist: false`：只在内存里把 `doc_id → 位置` 恢复出来。
   *
   * 持久化发生在**下一次写入**：`#writeLocked` 落盘后会 `record()`，
   * 那时清单才被写回磁盘。
   *
   * 早先这里无条件 `save()`，于是注释与回报里的"清单被写回"会被理解成
   * "读一次就落盘"。实际取决于是否走到扫描（同一实例内清单已缓存时不扫也不写）。
   * 现在用显式开关把语义钉死，避免"看注释以为是 A、实际是 B"。
   *
   * @param {{ persist?: boolean }} [options]
   * @returns {{ entries: number, scanned: number }}
   */
  function rebuild(options = {}) {
    const found = new Map()
    let scanned = 0

    /** @param {string} dir @param {string} prefix @param {number} depth */
    const walk = (dir, prefix, depth) => {
      if (depth > MAX_SCAN_DEPTH) return
      /** @type {import('node:fs').Dirent[]} */
      let dirents
      try {
        dirents = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.')) continue
        if (dirent.name === 'node_modules') continue
        const rel = prefix.length === 0 ? dirent.name : `${prefix}/${dirent.name}`
        if (dirent.isDirectory()) {
          walk(join(dir, dirent.name), rel, depth + 1)
          continue
        }
        if (!dirent.name.endsWith('.md')) continue
        if (dirent.name === 'README.md') continue
        // 版本快照不是入口：当前版本才是。
        if (/\.v\d+\.md$/.test(dirent.name)) continue
        scanned += 1
        let text
        try {
          text = readFileSync(join(dir, dirent.name), 'utf8')
        } catch {
          continue
        }
        const identity = identityOf(text)
        if (identity === undefined) continue
        // 同一 doc_id 出现两份（例如迁移残留的平铺旧文件 + 新的语义位置）：
        // **保留语义位置那份**，因为它与新布局一致；平铺那份等迁移工具清掉。
        const existing = found.get(identity.docId)
        if (existing !== undefined) {
          const prefer = String(identity.logical ?? '').length > 0 && physicalRelOf(identity.logical) === rel
          if (!prefer) continue
        }
        found.set(identity.docId, rel)
      }
    }

    walk(root, '', 0)
    entries = found
    rebuildAttempted = true
    if (options.persist === true) {
      try {
        save()
      } catch {
        // 写不进去（只读目录）也不能让调用方失败：内存里的清单已经可用了。
      }
    }
    lastState = 'rebuilt'
    return { entries: found.size, scanned }
  }

  /**
   * 一份文档的绝对路径。
   *
   * 查找顺序：清单 → 根下的平铺旧位置（向后兼容）→ **在内存里**扫目录重建后再试一次。
   *
   * ## 重建不写盘
   *
   * 这里走 `rebuild()` 时**不带 `persist`**：读操作只把映射恢复进内存。
   * 磁盘上的清单会在**下一次写入**时由 `record()` 写回。
   * 所以"删掉清单后 `read` 一次，清单文件就回来了"是**错的**说法 ——
   * 读之后文件仍不存在，写入之后才存在（有测试钉住）。
   *
   * @param {string} docId
   * @param {string} [logicalPath] 已知的逻辑路径（`create` / `move` 用，
   *   此时文件可能还没落盘，清单里也没有）。
   * @returns {string | undefined}
   */
  function pathOfDoc(docId, logicalPath) {
    const id = String(docId ?? '')
    if (id.length === 0) return undefined

    // 调用方明确给了逻辑路径 ⇒ 以它为准（这是"要写到哪里"）。
    if (logicalPath !== undefined) {
      const rel = physicalRelOf(logicalPath)
      if (rel !== undefined) return join(root, rel.split('/').join(sep))
    }

    const map = load()
    const known = map.get(id)
    if (known !== undefined) {
      const abs = join(root, known.split('/').join(sep))
      if (existsSync(abs)) return abs
      // 清单说在这，实际不在 ⇒ 清单过期。删掉这条，走重建。
      map.delete(id)
    }

    // 向后兼容：平铺旧位置。
    const flat = join(root, `${id}.md`)
    if (existsSync(flat)) return flat

    if (!rebuildAttempted) {
      // 只重建内存（不传 persist）：读不该有副作用。
      rebuild()
      const after = load().get(id)
      if (after !== undefined) {
        const abs = join(root, after.split('/').join(sep))
        if (existsSync(abs)) return abs
      }
    }
    return undefined
  }

  /**
   * 登记一份文档的位置（写盘）。
   *
   * @param {string} docId
   * @param {string} rel 相对 root 的路径（`/` 分隔）。
   */
  function record(docId, rel) {
    const safe = physicalRelOf(rel)
    if (safe === undefined) return
    load().set(String(docId), safe)
    try {
      save()
    } catch {
      // 清单写不进去时，文件本身仍然正确 —— 下次读会靠扫描找到它。
    }
  }

  /** 忘记一份文档（真删除后调用）。 */
  function forget(docId) {
    if (load().delete(String(docId))) {
      try {
        save()
      } catch {
        // 同上。
      }
    }
  }

  /**
   * 全部文档（docId → 相对路径）。
   *
   * 清单为空（首次、被删、损坏）时**先重建**，于是 `list()` 在全新目录上也能工作。
   *
   * @returns {Map<string, string>}
   */
  function docs() {
    const map = load()
    if (map.size === 0 && !rebuildAttempted) rebuild()
    return load()
  }

  /**
   * 找"哪个文档占了这条物理路径"（冲突检测）。
   *
   * @param {string} rel
   * @returns {string | undefined} docId
   */
  function findByRel(rel) {
    const safe = physicalRelOf(rel)
    if (safe === undefined) return undefined
    for (const [docId, existing] of docs()) {
      if (existing === safe) return docId
    }
    return undefined
  }

  /**
   * 确保 `.gitignore` 里有清单文件。
   *
   * 清单是**派生/缓存**，不该进历史。`docs/git.js` 的 `.gitignore` 只写一次
   * （不覆盖用户的修改），所以这里用**追加**的方式补一行。
   *
   * 不自己创建 `.gitignore`：它由 `git.js` 的 `init()` 写入，内容还要含
   * `*.tmp` / `.write.lock`。抢先创建会让那些条目缺失。
   */
  function ensureIgnored() {
    const path = join(root, '.gitignore')
    if (!existsSync(path)) return
    let text = ''
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      return
    }
    if (text.split('\n').some((line) => line.trim() === LAYOUT_FILE_NAME)) return
    try {
      writeFileSync(path, `${text.endsWith('\n') || text.length === 0 ? text : `${text}\n`}${LAYOUT_FILE_NAME}\n`, 'utf8')
    } catch {
      // 写不进去只是让 `git status` 多一条未跟踪文件，不影响正确性。
    }
  }

  return {
    pathOfDoc,
    record,
    forget,
    rebuild,
    docs,
    findByRel,
    ensureIgnored,
    /** 诊断读数（进 `memory_stats.docs.layout`）。 */
    state() {
      const map = load()
      return { state: lastState, entries: map.size, file: layoutPath() }
    },
    /** 测试用：丢掉内存缓存，模拟"新进程"。 */
    reset() {
      entries = undefined
      lastState = 'unloaded'
      rebuildAttempted = false
    },
  }
}