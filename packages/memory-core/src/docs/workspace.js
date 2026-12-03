/**
 * 文档层的**存放位置**与工作区初始化。
 *
 * ## 为什么要搬
 *
 * 文档描述的是**某个工作区的代码**。早先它与记忆一起住在 `<home>/docs/`，
 * 用户在编辑器里根本看不到它。搬到 `<workspace>/.level-memory/` 之后：
 *
 * | | 留在 `<home>` | 搬到工作区 |
 * |---|---|---|
 * | 用户能不能看见 | 不能 | 能，就在项目里 |
 * | 能不能跟着项目备份/迁移 | 不能 | 能 |
 * | 与代码是否同处一地 | 否 | 是（引用可以用相对项目根的路径，见设计 §5） |
 *
 * **记忆不搬**：记忆有 `session` / `workspace` / `global` 三种作用域，
 * 按工作区切库会让 `global` 记忆失去归属；而且记忆该跟着 `DSH_HOME` 走。
 *
 * ## 我们**不写**用户的 git 配置
 *
 * `.level-memory/` 在用户的 git 仓库里。若他执行 `git add -A`，整份记忆文档
 * 会被提交进**他的**仓库；他的仓库若是公开的，就是一次真实泄漏。
 *
 * 有两条路可选，我们选了**后者**：
 *
 * | 方案 | 问题 |
 * |---|---|
 * | 我们替他写 `.gitignore` | 那是**被跟踪**的文件 —— 插件改用户的项目规则，改动本身还会进他的提交 |
 * | 我们替他写 `.git/info/exclude` | 纯本地、不进版本库，但仍然是**我们改了他的仓库配置** |
 * | **只检测 + 文档要求他自己加**（现在） | 插件对用户仓库**零写入**；代价是他必须做一步 |
 *
 * 所以本模块只做**只读检测**（`detectIgnoreState`）：在 `memory_stats` 里如实
 * 告诉他"这一行还没加"，以及该加到哪。写不写由他决定。
 *
 * @module docs/workspace
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** 文档目录名（工作区内的隐藏目录）。 */
export const DOCS_DIR_NAME = '.level-memory'

/**
 * 把"工作区来源"归一成字符串。
 *
 * 为什么允许函数：插件里工作区是**后到**的 —— `attachCoreBackend()` 在启动时
 * 就跑，而 `session.header.cwd` 要到第一条事件才有。若构造时就要求给出路径，
 * 那时刻只能拿到空串，文档会永久落在回退目录里。
 *
 * @param {string | (() => string) | undefined} source
 * @returns {string}
 */
export function workspaceOf(source) {
  if (typeof source === 'function') {
    try {
      const value = source()
      return typeof value === 'string' ? value.trim() : ''
    } catch {
      // 取值失败等于"现在还不知道"，回退到 home。
      return ''
    }
  }
  return typeof source === 'string' ? source.trim() : ''
}

/**
 * 决定文档根目录。
 *
 * 优先级：**显式指定 > 工作区 > 回退到 home**。
 *
 * 回退是必须的：MCP 前端可能没有工作区概念（没有 `--workspace`、调用方也没给），
 * 那时不能让文档层整个不可用 —— 退到 `<home>/docs` 并如实标注来源。
 *
 * @param {object} options
 * @param {string} [options.explicitRoot] 显式指定的根（测试、或用户配置）。
 * @param {string | (() => string)} [options.workspace] 工作区路径（可给 getter）。
 * @param {string} options.home 数据根。
 * @returns {{ root: string, source: 'explicit' | 'workspace' | 'home-fallback', workspace: string }}
 */
export function resolveDocsRoot(options) {
  const workspace = workspaceOf(options.workspace)

  if (typeof options.explicitRoot === 'string' && options.explicitRoot.trim().length > 0) {
    return { root: resolve(options.explicitRoot.trim()), source: 'explicit', workspace }
  }
  if (workspace.length > 0) {
    return { root: join(resolve(workspace), DOCS_DIR_NAME), source: 'workspace', workspace }
  }
  return { root: join(resolve(options.home), 'docs'), source: 'home-fallback', workspace: '' }
}

/**
 * 找工作区的 git 目录（只读，为了检查忽略规则在哪）。
 *
 * @param {string} workspace
 * @returns {string | undefined}
 */
function gitDirOf(workspace) {
  const dotGit = join(workspace, '.git')
  let stat
  try {
    stat = statSync(dotGit)
  } catch {
    return undefined
  }

  if (stat.isDirectory()) return dotGit
  if (!stat.isFile()) return undefined

  let content = ''
  try {
    content = readFileSync(dotGit, 'utf8')
  } catch {
    return undefined
  }
  const match = /^gitdir:\s*(.+)$/m.exec(content)
  if (match === null) return undefined
  const gitDir = resolve(workspace, match[1].trim())

  // linked worktree：忽略规则通常在主仓库的 info/ 里。
  try {
    const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
    if (common.length > 0) return isAbsolute(common) ? common : resolve(gitDir, common)
  } catch {
    // 没有 commondir：这个 gitdir 自己就是完整的。
  }
  return gitDir
}

/**
 * 一行是否就是"忽略 `.level-memory`"的规则。
 *
 * 逐行比而不是比子串：`.level-memory-old` 不该算数。
 *
 * @param {string} line
 * @returns {boolean}
 */
function isIgnoreLine(line) {
  const trimmed = line.trim()
  return trimmed === `${DOCS_DIR_NAME}/` || trimmed === DOCS_DIR_NAME
}

/**
 * **只读**检测忽略规则的状态。
 *
 * 三个状态刻意分开，因为"用户还没加"与"这里根本没有仓库"该做的事不同：
 *
 * | 状态 | 含义 | 用户该做什么 |
 * |---|---|---|
 * | `ignored` | `.gitignore` 或 `info/exclude` 里已有这一行 | 什么都不用做 |
 * | `not-ignored` | 是 git 仓库，但没有这一行 | **加一行**（README 写了加哪） |
 * | `no-git-repo` | 这里不是 git 仓库 | 无需处理（跑在任何 DSH 工作目录下都正常） |
 *
 * @param {{ workspace?: string }} [input]
 * @returns {{ state: 'ignored' | 'not-ignored' | 'no-git-repo', foundIn?: string }}
 */
export function detectIgnoreState(input = {}) {
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
  if (workspace.length === 0) return { state: 'no-git-repo' }

  const gitDir = gitDirOf(workspace)
  if (gitDir === undefined) return { state: 'no-git-repo' }

  // `.gitignore` 与 `info/exclude` 都算 —— 用户选哪条都行。
  /** @type {{ path: string, label: string }[]} */
  const candidates = [
    { path: join(workspace, '.gitignore'), label: '.gitignore' },
    { path: join(gitDir, 'info', 'exclude'), label: '.git/info/exclude' },
  ]

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue
    let content = ''
    try {
      content = readFileSync(candidate.path, 'utf8')
    } catch {
      continue
    }
    if (content.split('\n').some(isIgnoreLine)) return { state: 'ignored', foundIn: candidate.label }
  }

  return { state: 'not-ignored' }
}

/**
 * 初始化一个文档工作区。**只建目录、只写我们自己的 README。**
 *
 * @param {object} options
 * @param {string} options.root 文档根（`resolveDocsRoot` 的结果）。
 * @param {string} [options.workspace] 工作区路径（用于检测忽略规则与写 README）。
 * @param {() => string} [options.now]
 * @returns {{ root: string, created: boolean, readmeWritten: boolean, ignore: ReturnType<typeof detectIgnoreState> }}
 */
export function prepareDocsWorkspace(options) {
  const root = options.root
  const existed = existsSync(root)
  mkdirSync(root, { recursive: true })

  const readmePath = join(root, 'README.md')
  let readmeWritten = false
  if (!existsSync(readmePath)) {
    const ignore = detectIgnoreState({ workspace: options.workspace ?? '' })
    writeFileSync(readmePath, renderWorkspaceReadme({ workspace: options.workspace ?? '', now: options.now?.(), ignore }), 'utf8')
    readmeWritten = true
  }

  return {
    root,
    created: !existed,
    readmeWritten,
    ignore: detectIgnoreState({ workspace: options.workspace ?? '' }),
  }
}

/**
 * 工作区 README 的内容。
 *
 * 它要回答五个问题，因为用户会在这个目录里看到它、并且有权知道：
 *
 * 1. 这是什么
 * 2. 我能改吗
 * 3. **我要不要加忽略规则**（现在不加就由他自己加）
 * 4. 删了会怎样
 *
 * @param {{ workspace?: string, now?: string, ignore?: ReturnType<typeof detectIgnoreState> }} [input]
 * @returns {string}
 */
export function renderWorkspaceReadme(input = {}) {
  const ignore = input.ignore ?? { state: 'no-git-repo' }
  const lines = [
    '# 这是什么',
    '',
    '这个目录是 **level-memory**（DeepSeek-Harness 的记忆插件）给你这个工作区',
    '整理的**文档层**：它把会话里确认过的约定、决策、坑，写成可读的 Markdown，',
    '放在项目旁边，方便你随时翻看和修改。',
    '',
    '它是**独立的 git 仓库**：每次变更都有一次提交。所以误删可以从历史里恢复 ——',
    '除非你显式要求"真删除"（那会改写历史，且不可恢复）。',
    '',
    '## 我能改吗',
    '',
    '能。这些是普通的 Markdown 文件。手改之后，插件下一次写入会把你的改动',
    '一并纳入一次提交（署名 `manual`），不会覆盖掉。',
    '',
    '## ⚠️ 你需要自己加一条忽略规则',
    '',
    '**插件不会改你的 git 配置**（一行都不写）。所以这件事得你来做 ——',
    '否则 `git add -A` 会把这里的内容提交进你的仓库；你的仓库若是公开的，',
    '那就是一次真实泄漏。',
    '',
  ]

  if (ignore.state === 'ignored') {
    lines.push(`已经加过了（在 \`${ignore.foundIn ?? '未知位置'}\` 里找到 \`.level-memory/\`）。无需再动。`)
  } else if (ignore.state === 'not-ignored') {
    lines.push('**当前状态：还没有加。** 两个地方任选一处，加一行 `.level-memory/`：')
  } else {
    lines.push('**当前状态：这里不是 git 仓库**，所以没有需要忽略的东西。无需处理。')
  }

  // 这张表**无论当前状态如何都出现**：看一眼就知道该往哪加。
  lines.push(
    '',
    '| 加到哪 | 效果 |',
    '|---|---|',
    '| `.git/info/exclude`（推荐） | **纯本地**，永不进版本库，不影响别人 clone 下来的规则 |',
    '| `.gitignore` | 会进版本库 —— 如果这个仓库是团队共享的，所有人都会看到这一行 |',
    '',
    '要加的内容就是这一行：',
    '',
    '```',
    '.level-memory/',
    '```',
    '',
    '不想加也可以：只要你别对这个目录执行 `git add` 就行。',
  )

  lines.push(
    '',
    '**一个要知道的副作用**：若它被忽略，`git clean -xdf` 会**连它一起删掉**',
    '（连同里面的文档）。跑那条命令前确认你真的要清它。',
    '',
    '## 删了会怎样',
    '',
    '记忆**不会**丢 —— 记忆库在 `DSH_HOME` 下，与这个目录是两套东西。',
    '丢的是"记忆指向的文档正文"，那些记忆的来源位点会变成 `missing`，',
    '仍可读记忆本身的内容。',
  )

  if (input.workspace !== undefined && input.workspace.length > 0) {
    lines.push('', `> 工作区：\`${input.workspace}\``)
  }
  if (input.now !== undefined && input.now.length > 0) {
    lines.push(`> 初始化于：${input.now}`)
  }
  lines.push('')
  return lines.join('\n')
}