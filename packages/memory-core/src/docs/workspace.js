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
 * ## 这个模块只做两件事
 *
 * 1. `resolveDocsRoot` —— 决定文档放哪（纯函数，无 IO）。
 * 2. `prepareDocsWorkspace` —— 建目录、写 README、把目录写进
 *    **`<workspace>/.git/info/exclude`**（见下）。
 *
 * ## 为什么是 `info/exclude` 而不是 `.gitignore`
 *
 * `.level-memory/` 在用户的 git 仓库里。若他执行 `git add -A`，整份记忆文档
 * 会被提交进**他的**仓库；他的仓库若是公开的，就是一次真实泄漏。
 *
 * | 方案 | 问题 |
 * |---|---|
 * | 改 `.gitignore` | 那是**被跟踪**的文件 —— 插件偷偷改用户的项目规则，而且这个改动本身会进他的提交 |
 * | 什么都不做 | 泄漏 |
 * | **`info/exclude`** | 纯本地文件，永不进版本库；语义正好："我本机的私事，不属于你的仓库规则" |
 *
 * 这是插件唯一一处会写用户仓库配置的地方，所以它必须**可见**：
 * `.level-memory/README.md` 里会写明做过这件事，返回值里也会报告。
 *
 * @module docs/workspace
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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
 * 所以接受 `() => string`，在**真正需要**（第一次写文档）时才取。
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
 * 找工作区的 git 目录。
 *
 * 三种情形都要认（git 的目录布局不止一种）：
 *
 * | 情形 | `.git` 是 | 真正的 git 目录 |
 * |---|---|---|
 * | 普通仓库 | 目录 | `.git` 自己 |
 * | linked worktree / submodule | 文件，内容是 `gitdir: <path>` | 该 path；`info/` 常与主仓库共用 |
 * | 不是仓库 | 不存在 | — |
 *
 * 共用目录靠 `<gitdir>/commondir` 判断（内容是相对 gitdir 的路径）。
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

  // linked worktree：`info/` 在公共目录里。
  try {
    const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
    if (common.length > 0) {
      return isAbsolute(common) ? common : resolve(gitDir, common)
    }
  } catch {
    // 没有 commondir：这个 gitdir 自己就是完整的。
  }
  return gitDir
}

/**
 * 把文档目录写进工作区的 `info/exclude`。
 *
 * 幂等：已有 `.level-memory` 那一行就不动。失败**不抛错** —— 它是防泄漏的
 * 加分项，不该让"打开文档层"这件事整个失败；但要如实报告状态。
 *
 * @param {string} workspace
 * @returns {{ state: 'added' | 'present' | 'no-git-repo' | 'failed', path?: string, reason?: string }}
 */
export function ensureWorkspaceExclude(workspace) {
  if (typeof workspace !== 'string' || workspace.length === 0) return { state: 'no-git-repo' }
  const gitDir = gitDirOf(workspace)
  if (gitDir === undefined) return { state: 'no-git-repo' }

  const excludePath = join(gitDir, 'info', 'exclude')
  try {
    let current = ''
    if (existsSync(excludePath)) current = readFileSync(excludePath, 'utf8')
    // 逐行比，不比子串：`.level-memory-old` 不该算"已有"。
    const already = current.split('\n').some((line) => {
      const trimmed = line.trim()
      return trimmed === `${DOCS_DIR_NAME}/` || trimmed === DOCS_DIR_NAME
    })
    if (already) return { state: 'present', path: excludePath }

    mkdirSync(dirname(excludePath), { recursive: true })
    const header = current.length === 0 || current.endsWith('\n') ? '' : '\n'
    appendFileSync(
      excludePath,
      `${header}# ${DOCS_DIR_NAME}：本机记忆文档，不属于这个仓库的内容\n${DOCS_DIR_NAME}/\n`,
      'utf8',
    )
    return { state: 'added', path: excludePath }
  } catch (error) {
    return { state: 'failed', path: excludePath, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 初始化一个文档工作区。
 *
 * 三件事，都可重复执行：
 *
 * 1. 建目录
 * 2. 写 `README.md`（只在不存在时写 —— 用户改过的不要覆盖）
 * 3. 写 `info/exclude`
 *
 * @param {object} options
 * @param {string} options.root 文档根（`resolveDocsRoot` 的结果）。
 * @param {string} [options.workspace] 工作区路径（空则跳过 exclude）。
 * @param {() => string} [options.now]
 * @returns {{ root: string, created: boolean, readmeWritten: boolean, exclude: ReturnType<typeof ensureWorkspaceExclude> }}
 */
export function prepareDocsWorkspace(options) {
  const root = options.root
  const existed = existsSync(root)
  mkdirSync(root, { recursive: true })

  const readmePath = join(root, 'README.md')
  // 布尔而不是 `'written' | 'kept'`：那个枚举的词与 `EXTRACTION_CODES.WRITTEN`
  // 撞值，会让"码值不得以裸字符串出现"这条机械检查报假阳性。
  // 一个二值的状态不值得造枚举。
  let readmeWritten = false
  if (!existsSync(readmePath)) {
    writeFileSync(readmePath, renderWorkspaceReadme({ workspace: options.workspace ?? '', now: options.now?.() }), 'utf8')
    readmeWritten = true
  }

  return {
    root,
    created: !existed,
    readmeWritten,
    exclude: ensureWorkspaceExclude(options.workspace ?? ''),
  }
}

/**
 * 工作区 README 的内容。
 *
 * 它要回答四个问题，因为用户会在这个目录里看到它、并且有权知道：
 *
 * 1. 这是什么
 * 2. 我能改吗
 * 3. 为什么它没出现在我的 `git status` 里
 * 4. 删了会怎样
 *
 * @param {{ workspace?: string, now?: string }} [input]
 * @returns {string}
 */
export function renderWorkspaceReadme(input = {}) {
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
    '## 为什么它没出现在 `git status` 里',
    '',
    '因为这个目录被写进了你这个仓库的 `.git/info/exclude` —— 那是**纯本地**的',
    '忽略清单，不会进版本库，也不会改你的 `.gitignore`。',
    '',
    '这样做的原因：这里有你的决策和偏好。若被 `git add -A` 提交进你的仓库，',
    '而这个仓库是公开的，就是一次真实泄漏。',
    '',
    '想撤销这个行为：编辑 `.git/info/exclude`，删掉提到 `.level-memory` 的那两行。',
    '（插件不会自动加回去，除非你重新初始化这个目录。）',
    '',
    '## 删了会怎样',
    '',
    '记忆**不会**丢 —— 记忆库在 `DSH_HOME` 下，与这个目录是两套东西。',
    '丢的是"记忆指向的文档正文"，那些记忆的来源位点会变成 `missing`，',
    '仍可读记忆本身的内容。',
  ]
  if (input.workspace !== undefined && input.workspace.length > 0) {
    lines.push('', `> 工作区：\`${input.workspace}\``)
  }
  if (input.now !== undefined && input.now.length > 0) {
    lines.push(`> 初始化于：${input.now}`)
  }
  lines.push('')
  return lines.join('\n')
}