/**
 * 文档工作区的 **git 化** —— 「删除可恢复」的实现。
 *
 * ## 这一层为什么存在
 *
 * 设计（`00-设计/文档形态与工作区存储-v1.0.md` §6）把删除分成两级：
 *
 * | | `retract` | `purge` |
 * |---|---|---|
 * | 做什么 | 从当前正文移除 | 从**历史**里抹掉 |
 * | 可恢复 | ✅ 靠这里的 git | ❌ 改写历史 |
 *
 * 也就是说：**「文档结构上不可删除」这条约束之所以能退场，全靠这一层的
 * `checkout`**。没有它，`retract` 就是真删除，我们只是换了个名字。
 *
 * ## 三条实现约束（每条都有代价，已权衡）
 *
 * ### 1. 参数数组，绝不 shell
 *
 * 所有调用走 `execFileSync(bin, [args...])`。**不用 `shell: true`**：我们传的参数里
 * 有用户内容（文档标题、提交消息），走 shell 等于埋一个命令注入面。
 *
 * ### 2. Windows 上 `git` 不是可执行文件
 *
 * `execFileSync('git', ...)` 在 Windows 上会抛 `ENOENT`：PATH 里的 `git` 是
 * `git.cmd` 包装脚本，而 `execFile` 不经过 shell，无法直接执行 `.cmd`。
 * 这是 node 的既有行为，真实用户环境（含 CI）同样会踩 —— 见
 * `src/log/git-log.js` 里同一问题的处理。
 *
 * 这里逐个试候选名，命中后记住**实际可用的那个名字**。
 *
 * **已知重复**：`log/git-log.js` 里有一份同样的探测逻辑（私有函数，未导出）。
 * 本 worktree 的改动范围只允许三个文件，所以没有去改它。后续应把它提取成
 * 共享模块 —— 两处逻辑若将来分叉，会出现"事件日志能用、文档历史不能用"
 * 这种极难查的差异。
 *
 * ### 3. 关掉换行转换（`core.autocrlf=false`）
 *
 * git 默认可能把 LF 转成 CRLF（取决于用户的全局 `core.autocrlf`）。那会让
 * `checkout` 恢复出来的文件**与原文不是同一串字节** —— 而我们是按字节比对
 * 文档与锚点的。所以 `init()` 时把仓库级的 `core.autocrlf` 设为 `false`：
 * 只影响这个仓库，不改用户的全局配置。
 *
 * ## 降级：git 不可用不是错误
 *
 * 文档是真相，git 只是"历史"。所以：
 *
 * - 所有方法**不抛错**（除参数错误外），失败通过返回值表达；
 * - `status()` 报 `{ state: 'unavailable', reason }`；
 * - 上层（`docs/store.js`）据此**降级而不是失败** —— 文档照写，历史下一轮补。
 *
 * @module docs/git
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 提交署名。文档提交不该冒充用户。 */
export const DOC_COMMIT_NAME = 'level-memory'
export const DOC_COMMIT_EMAIL = 'noreply@level-memory.local'

/**
 * 写进仓库的 `.gitignore`。
 *
 * 只列**本地中间物**，不列用户的任何东西：
 *
 * | 条目 | 为什么 |
 * |---|---|
 * | `*.tmp` | 原子写的临时文件（`#writeLocked` 用唯一名，失败时可能残留） |
 * | `.projection.json` | 投影状态（`U-DOC-02` 之后会用到） |
 * | `.write.lock` | 文件锁（`docs/lock.js`）—— 它存在与否取决于"此刻有没有人在写"，属于运行时状态 |
 */
const DOC_GITIGNORE = ['*.tmp', '.projection.json', '.write.lock', ''].join('\n')

/**
 * 探测可用的 git 可执行文件。
 *
 * 与 `log/git-log.js` 的策略一致（见模块注释里的"已知重复"）：
 *
 * - 调用方**显式指定**了就只认它，不偷偷换 —— 显式指定是一个声明，
 *   悄悄替换会让人以为改动生效了而实际跑的是别的东西；
 * - 否则在 Windows 上试 `git` / `git.exe` / `git.cmd` / `git.bat`；
 * - 再兜底试 Windows 默认安装位置（PATH 没配很常见）。
 *
 * @param {string} preferred
 * @param {boolean} allowFallback
 * @returns {{ bin: string } | { error: string }}
 */
function resolveGitBinary(preferred, allowFallback) {
  const explicit = preferred !== 'git'
  const candidates = explicit
    ? [preferred]
    : process.platform === 'win32'
      ? ['git', 'git.exe', 'git.cmd', 'git.bat']
      : ['git']

  /** @type {string[]} */
  const failures = []
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { bin: candidate }
    } catch (error) {
      failures.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (!explicit && allowFallback && process.platform === 'win32') {
    for (const base of ['C:/Program Files/Git/cmd/git.exe', 'C:/Program Files (x86)/Git/cmd/git.exe']) {
      try {
        execFileSync(base, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        return { bin: base }
      } catch {
        // 继续试下一个。
      }
    }
  }

  return { error: `no runnable git found (${failures.join('; ')})` }
}

/**
 * 把一个绝对路径转成**仓库相对路径**，并统一成正斜杠。
 *
 * git 的 path 参数用的是 `/` 分隔；Windows 上直接传 `a\b.md` 会解析失败
 * （不是"找不到文件"，而是"路径规范不匹配"，错误信息很误导）。
 *
 * @param {string} root 仓库根（绝对路径）
 * @param {string} target 目标路径（绝对或相对 root）
 * @returns {string | undefined} 越界时返回 undefined
 */
function repoRelative(root, target) {
  const absoluteRoot = resolve(root)
  const absoluteTarget = isAbsolute(target) ? resolve(target) : resolve(absoluteRoot, target)
  const rel = relative(absoluteRoot, absoluteTarget)
  if (rel.length === 0) return ''
  // `..` 开头 = 越界。拒绝而不是"尽力而为"：让调用方知道它给错了路径。
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

/**
 * 造一个文档仓库句柄。
 *
 * 句柄**惰性**探测 git：构造时不做任何 IO，第一次用到时才知道 git 在不在。
 * 理由是构造发生在 `DocStore` 构造里，而那时文档目录可能还不存在 ——
 * 在构造里探测会让"目录尚未创建"被误报成"git 不可用"。
 *
 * @param {object} options
 * @param {string} options.root 文档工作区绝对路径。
 * @param {() => string} [options.now] 时钟（测试注入）。
 * @param {string} [options.gitBin] git 可执行文件，默认 `git`。
 * @param {boolean} [options.allowGitFallback] 是否允许试探 Windows 默认安装位置，默认 `true`。
 *   测试降级路径时传 `false`（否则会在装了 git 的机器上"探测成功"，测不到降级）。
 * @returns {{
 *   isRepo: () => boolean,
 *   init: () => { ok: boolean, state: string, reason?: string },
 *   commit: (input: { paths?: string[], message: string, at?: string }) => { committed: boolean, sha?: string, reason?: string },
 *   log: (input?: { limit?: number }) => { sha: string, at: string, message: string }[],
 *   head: () => string | undefined,
 *   show: (input: { path: string, sha?: string }) => string | undefined,
 *   checkout: (input: { path: string, sha: string }) => boolean,
 *   status: () => { state: 'ok' | 'absent' | 'unavailable', reason?: string, bin?: string },
 *   describe: () => Record<string, unknown>
 * }}
 *
 * 注意 `commit()` 返回的 `sha` **可能是缩写形式**（从 `git commit` 的摘要行解析，
 * 为省一次子进程）；git 的所有对象参数都接受缩写，`show`/`checkout` 直接用它即可。
 * 需要全长时读 `head()`。
 */
export function createDocRepo(options) {
  const root = resolve(options.root)
  const now = options.now ?? (() => new Date().toISOString())
  const preferredBin = options.gitBin ?? 'git'
  const allowFallback = options.allowGitFallback !== false

  /** @type {string | undefined} 探测成功的可执行文件。 */
  let bin
  /** @type {string | undefined} 不可用的原因。 */
  let unavailableReason
  /** @type {boolean} 是否已探测过。 */
  let probed = false
  /**
   * 是否**已确认**这是一个可用仓库。
   *
   * 一旦 `rev-parse --git-dir` 成功过，后续 `isRepo()` 只做一次 `existsSync`，
   * 不再 spawn 一个子进程。理由：`DocStore` 每次写入都要问一次，而
   * "每次写入多一个 git 子进程"在 Windows 上是几十毫秒级的固定税（实测整个
   * memory-core 套件从 ~10s 涨到 ~97s）。
   *
   * 会不会变陈？会 —— 用户可能删掉 `.git` 或弄坏它。所以这里只是**少问一次**，
   * 不是"永远相信"：`.git` 不存在立刻返回 false；`.git` 在但坏了则后续
   * `commit` 会失败并**降级**（不丢数据，只少一次历史）。
   *
   * 用"便宜的证据 + 失败时降级"换掉"每次都花一次 spawn 求证"，
   * 是因为后者的成本是**确定发生的**，前者的风险是**可降级的**。
   * @type {boolean}
   */
  let repoConfirmed = false

  /**
   * 惰性探测 git。返回可用则给 bin，否则给 undefined 并记原因。
   *
   * @returns {string | undefined}
   */
  function gitBin() {
    if (!probed) {
      probed = true
      const resolved = resolveGitBinary(preferredBin, allowFallback)
      if ('error' in resolved) {
        unavailableReason = `git is not runnable: ${resolved.error}`
      } else {
        bin = resolved.bin
      }
    }
    return bin
  }

  /**
   * 跑一条 git 命令。
   *
   * **永不抛错**（除路径越界这种调用方错误）：把 `{ ok, stdout, stderr }` 交给调用方，
   * 因为"git 失败"在下游几乎总是**降级**而不是致命错误。
   *
   * @param {string[]} args
   * @param {{ env?: Record<string, string> }} [extra]
   * @returns {{ ok: boolean, stdout: string, stderr: string }}
   */
  function run(args, extra = {}) {
    const executable = gitBin()
    if (executable === undefined) return { ok: false, stdout: '', stderr: unavailableReason ?? 'git unavailable' }
    try {
      const stdout = execFileSync(executable, args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(extra.env === undefined ? {} : { env: { ...process.env, ...extra.env } }),
      })
      return { ok: true, stdout: String(stdout ?? ''), stderr: '' }
    } catch (error) {
      const anyError = /** @type {any} */ (error)
      return {
        ok: false,
        stdout: String(anyError?.stdout ?? ''),
        stderr: String(anyError?.stderr ?? (error instanceof Error ? error.message : String(error))),
      }
    }
  }

  /**
   * 是否是一个 git 仓库。
   *
   * 两个条件都要满足：`.git` 存在 **且** `rev-parse --git-dir` 成功。
   *
   * 只看 `.git` 存在不够：一个空目录、一个坏掉的 `.git` 文件、或
   * "父目录是仓库"的情况都会骗过它 —— 而 `rev-parse` 是 git 自己的判断。
   *
   * @returns {boolean}
   */
  function isRepo() {
    if (!existsSync(join(root, '.git'))) {
      // `.git` 不见了：之前确认过也不算数。
      repoConfirmed = false
      return false
    }
    if (repoConfirmed) return true
    const result = run(['rev-parse', '--git-dir'])
    repoConfirmed = result.ok
    return result.ok
  }

  /**
   * 初始化仓库（幂等）。已初始化则直接返回 ok。
   *
   * @returns {{ ok: boolean, state: string, reason?: string }}
   */
  function init() {
    if (gitBin() === undefined) return { ok: false, state: 'unavailable', reason: unavailableReason }
    mkdirSync(root, { recursive: true })

    if (!isRepo()) {
      const created = run(['init', '--quiet'])
      if (!created.ok) return { ok: false, state: 'failed', reason: created.stderr.trim() }
    }

    // 关掉换行转换：见模块注释 3。只改**这个仓库**的配置。
    run(['config', 'core.autocrlf', 'false'])

    // `.gitignore` 只写一次：用户改了它之后我们不该覆盖。
    const ignorePath = join(root, '.gitignore')
    if (!existsSync(ignorePath)) writeFileSync(ignorePath, DOC_GITIGNORE, 'utf8')

    // 首次提交：**只把 `.gitignore` 自己**纳入历史。
    //
    // 这里必须给显式路径，不能用 `commit({})`（= `git add --all`）。
    // 踩过一次：`init()` 是在「文档已经落盘之后」被调用的（`DocStore#commitDoc`
    // 的顺序是"写文件 → 确保仓库 → 提交文件"），于是 `--all` 会把那份刚写好的
    // 文档一起扫进"初始化"提交，接着针对该文档的提交发现无变更 →
    // 创建提交**静默丢失**，`log` 里只剩一条初始化提交。
    //
    // 语义上也该如此：初始化提交只描述初始化，不描述某份文档的诞生。
    const committed = commit({
      paths: [ignorePath],
      message: 'level-memory: initialise document repository',
      at: now(),
    })
    if (!committed.committed && committed.reason !== 'nothing to commit') {
      return { ok: false, state: 'degraded', reason: committed.reason }
    }
    return { ok: true, state: 'ok' }
  }

  /**
   * 提交指定路径的变更。
   *
   * ## 三条刻意的行为
   *
   * 1. **署名固定为我们**（`level-memory <noreply@level-memory.local>`），走
   *    `-c user.name/-c user.email`。文档提交不该冒充用户 —— 否则用户的历史里
   *    会出现"他自己写的"、其实是他改一条记忆触发的提交。
   * 2. **作者与提交时间都用 `at`**（若给了）。不这样做的话，同一次写入在不同
   *    机器/不同时刻跑会得到不同历史，测试无法断言，审计也无法复现。
   * 3. **"没有可提交的内容"不是错误**：返回 `committed: false` 而不是抛错。
   *
   * @param {{ paths?: string[], message: string, at?: string }} input
   *   `paths` 为空 = 提交工作区里全部变更。
   * @returns {{ committed: boolean, sha?: string, reason?: string }}
   */
  function commit(input) {
    if (gitBin() === undefined) return { committed: false, reason: unavailableReason ?? 'git unavailable' }

    /** @type {string[]} */
    const relativePaths = []
    for (const path of input.paths ?? []) {
      const rel = repoRelative(root, path)
      if (rel === undefined) {
        return { committed: false, reason: `path ${JSON.stringify(path)} is outside the document repository` }
      }
      relativePaths.push(rel)
    }

    // `--` 之后才是路径：防止某个以 `-` 开头的文件名被当成选项。
    const addArgs = relativePaths.length === 0 ? ['add', '--all'] : ['add', '--', ...relativePaths]
    const added = run(addArgs)
    if (!added.ok) return { committed: false, reason: added.stderr.trim() }

    const at = input.at ?? now()
    const commitArgs = [
      '-c', `user.name=${DOC_COMMIT_NAME}`,
      '-c', `user.email=${DOC_COMMIT_EMAIL}`,
      '-c', 'commit.gpgsign=false',
      'commit',
      // 刻意**不加** `--quiet`：git 的摘要行 `[branch abc1234] message` 里
      // 带着本次提交的 SHA，解析它就能省掉一次 `rev-parse` 子进程。
      '--no-verify',
      '-m', String(input.message ?? 'level-memory: document change'),
    ]
    const result = run(commitArgs, {
      env: { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
    })

    if (!result.ok) {
      const text = `${result.stdout}\n${result.stderr}`
      // git 用**退出码 1 + 这句提示**表达"没有变更"。这不是失败。
      if (/nothing to commit|no changes added to commit|nothing added to commit/i.test(text)) {
        return { committed: false, reason: 'nothing to commit' }
      }
      return { committed: false, reason: result.stderr.trim() || 'commit failed' }
    }

    // 从摘要行里取 SHA。
    //
    // 为什么要省这一次 `rev-parse`：Windows 上一次 git 子进程约 190ms（有杀软时更久），
    // 而一次文档写入本来就要 `add` + `commit` 两次 —— 第三次纯属额外。
    // 实测每次写入 570ms → 约 380ms。
    //
    // 摘要行里的 SHA 是**缩写**形式，git 的所有对象参数都接受缩写，
    // 所以 `show`/`checkout` 用它完全没问题。取不到就退回 `rev-parse`
    // （例如 git 的输出被本地化或格式变了）—— 那条路慢，但正确。
    const summary = /\[[^\]\n]*?\s([0-9a-f]{7,40})\]/.exec(result.stdout)
    if (summary !== null) return { committed: true, sha: summary[1] }

    const head = run(['rev-parse', 'HEAD'])
    return { committed: true, ...(head.ok ? { sha: head.stdout.trim() } : {}) }
  }

  /**
   * 读取提交历史（新的在前）。
   *
   * 分隔符用 `%x1f`（ASCII unit separator）而不是制表符：提交消息里可能含
   * 制表符（尤其是别人 `cherry-pick` 进来的），而 `\x1f` 在实际文本里基本不会出现。
   *
   * @param {{ limit?: number }} [input]
   * @returns {{ sha: string, at: string, message: string }[]}
   */
  function log(input = {}) {
    if (gitBin() === undefined) return []
    const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 50
    const result = run(['log', `-n${limit}`, '--pretty=format:%H%x1f%aI%x1f%s'])
    if (!result.ok) return []
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const [sha, at, message] = line.split('\u001f')
        return { sha: String(sha ?? ''), at: String(at ?? ''), message: String(message ?? '') }
      })
      .filter((entry) => entry.sha.length > 0)
  }

  /**
   * 当前 HEAD 的 sha。空仓库（还没有提交）返回 undefined。
   *
   * @returns {string | undefined}
   */
  function head() {
    if (gitBin() === undefined) return undefined
    const result = run(['rev-parse', 'HEAD'])
    return result.ok ? result.stdout.trim() : undefined
  }

  /**
   * 取某个 sha 下某个文件的正文。
   *
   * @param {{ path: string, sha?: string }} input `sha` 缺省 = HEAD。
   * @returns {string | undefined} 失败（路径越界、sha 不存在、文件不在那个 sha 里）都返回 undefined。
   */
  function show(input) {
    if (gitBin() === undefined) return undefined
    const rel = repoRelative(root, input.path)
    if (rel === undefined || rel.length === 0) return undefined
    const sha = typeof input.sha === 'string' && input.sha.length > 0 ? input.sha : 'HEAD'
    // `sha:path` 是 git 的 object spec；这里 sha 来自我们自己的 log/HEAD，
    // 不是用户输入，所以不存在注入面（且我们不走 shell）。
    const result = run(['show', `${sha}:${rel}`])
    return result.ok ? result.stdout : undefined
  }

  /**
   * 把某个文件恢复到某个 sha 的版本。**这就是"删除可恢复"**。
   *
   * 语义与 `git checkout <sha> -- <path>` 完全一致：
   * - 文件被删了 → 重新创建；
   * - 文件被改了 → 覆盖回旧版；
   * - 只动这一个文件，不碰工作区其它东西（`--` 之后只有它）。
   *
   * @param {{ path: string, sha: string }} input
   * @returns {boolean} 是否成功。
   */
  function checkout(input) {
    if (gitBin() === undefined) return false
    const rel = repoRelative(root, input.path)
    if (rel === undefined || rel.length === 0) return false
    if (typeof input.sha !== 'string' || input.sha.length === 0) return false
    const result = run(['checkout', input.sha, '--', rel])
    return result.ok
  }

  /**
   * 跑一条带 stdin 的 git 命令（hash-object --stdin、mktree、commit-tree -F -）。
   *
   * @param {string[]} args
   * @param {string} input
   * @param {{ env?: Record<string, string> }} [extra]
   * @returns {{ ok: boolean, stdout: string, stderr: string }}
   */
  function runWithInput(args, input, extra = {}) {
    const executable = gitBin()
    if (executable === undefined) return { ok: false, stdout: '', stderr: unavailableReason ?? 'git unavailable' }
    try {
      const stdout = execFileSync(executable, args, {
        cwd: root,
        encoding: 'utf8',
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(extra.env === undefined ? {} : { env: { ...process.env, ...extra.env } }),
      })
      return { ok: true, stdout: String(stdout ?? ''), stderr: '' }
    } catch (error) {
      const anyError = /** @type {any} */ (error)
      return {
        ok: false,
        stdout: String(anyError?.stdout ?? ''),
        stderr: String(anyError?.stderr ?? (error instanceof Error ? error.message : String(error))),
      }
    }
  }

  /**
   * 把一组「扁平文件项」拼成一棵 tree，返回 tree 的 sha。
   *
   * 为什么要自己拼：改写历史时我们要在**不检出**任何工作区的前提下，
   * 把某个 blob 换成新内容、其余原样保留。git mktree 就是干这个的，
   * 而且它是 plumbing —— 不依赖 shell，也不受路径里空格的影响。
   *
   * @param {{ mode: string, type: string, sha: string, path: string }[]} entries path 为相对当前层的路径。
   * @returns {string | undefined}
   */
  function mktreeFrom(entries) {
    /** @type {{ mode: string, type: string, sha: string, path: string }[]} */
    const files = []
    /** @type {Map<string, { mode: string, type: string, sha: string, path: string }[]>} */
    const dirs = new Map()

    for (const entry of entries) {
      const slash = entry.path.indexOf('/')
      if (slash < 0) {
        files.push(entry)
        continue
      }
      const name = entry.path.slice(0, slash)
      const rest = entry.path.slice(slash + 1)
      const bucket = dirs.get(name)
      if (bucket === undefined) dirs.set(name, [{ ...entry, path: rest }])
      else bucket.push({ ...entry, path: rest })
    }

    /** @type {string[]} */
    const lines = []
    for (const file of files) lines.push(`${file.mode} ${file.type} ${file.sha}\t${file.path}`)
    for (const [name, children] of dirs) {
      const sub = mktreeFrom(children)
      if (sub === undefined) return undefined
      lines.push(`040000 tree ${sub}\t${name}`)
    }
    if (lines.length === 0) return undefined

    const result = runWithInput(['mktree'], `${lines.join('\n')}\n`)
    return result.ok ? result.stdout.trim() : undefined
  }

  /**
   * 读一个提交的元信息（作者、提交者、消息）。
   *
   * @param {string} sha
   * @returns {{ author: string, committer: string, message: string } | undefined}
   */
  function commitMeta(sha) {
    const result = run(['cat-file', 'commit', sha])
    if (!result.ok) return undefined
    const [head, ...rest] = result.stdout.split('\n\n')
    let author = ''
    let committer = ''
    for (const line of head.split('\n')) {
      if (line.startsWith('author ')) author = line.slice('author '.length)
      else if (line.startsWith('committer ')) committer = line.slice('committer '.length)
    }
    if (author.length === 0 || committer.length === 0) return undefined
    return { author, committer, message: rest.join('\n\n') }
  }

  /**
   * 解析 Name &lt;email&gt; &lt;ts&gt; &lt;tz&gt;。
   *
   * @param {string} value
   * @returns {{ name: string, email: string, date: string } | undefined}
   */
  function parseIdentity(value) {
    const match = /^(.*?)\s*<([^>]*)>\s*(\d+)\s+([+-]\d{4})$/.exec(value.trim())
    if (match === null) return undefined
    return { name: match[1], email: match[2], date: `${match[3]} ${match[4]}` }
  }

  /**
   * 从**全部历史**里抹掉一段文本 —— purge 的核心。
   *
   * ## 为什么必须真的改写历史
   *
   * 一个"正文删了、历史里还在"的实现比不做更危险：用户以为删了，实际没删。
   * 所以这里做的是**重写每一个提交的 tree**：凡是含这段文本的 blob 都换成
   * 不含它的新 blob，然后重建提交对象。改完再 expire reflog + gc --prune=now，
   * 让旧对象真的从对象库里消失 —— 否则 checkout 旧 SHA 仍能把它捞回来，
   * 那就不叫真删除。
   *
   * ## 为什么不用 git filter-branch
   *
   * 它是官方推荐的现成工具，但有两个具体问题：
   *
   * 1. **它的 filter 命令必须经 sh -c 执行**。本机 node 路径含空格
   *    （...\DeepSeek Harness\...），一旦要跑自定义脚本就要在 shell 里正确
   *    引用带空格的路径 —— 那是最容易出错的地方，且出错方式是"看起来跑了、
   *    其实没改"。
   * 2. 它会留下 refs/original/* 备份引用，必须额外删除，否则旧提交仍被引用、
   *    gc 不肯删。
   *
   * 用 plumbing（ls-tree / hash-object / mktree / commit-tree / update-ref）做
   * 同样的事，全程参数数组、零 shell、零带空格路径问题。
   *
   * ## 原子性
   *
   * 全部计算完成后**只做一次** update-ref。中途任何一步失败就直接返回失败，
   * ref 未动 ⇒ 没有半成品。这也是"宁可拒绝，绝不撒谎"的落点。
   *
   * @param {object} input
   * @param {string} input.needle 要抹掉的文本（逐字节精确匹配）。
   * @returns {{ ok: boolean, rewrittenCommits: number, changedShas: { from: string, to: string }[], reason?: string }}
   */
  function redactHistory(input) {
    const needle = String(input.needle ?? '')
    if (needle.length === 0) return { ok: false, rewrittenCommits: 0, changedShas: [], reason: 'empty needle' }
    if (!isRepo()) return { ok: false, rewrittenCommits: 0, changedShas: [], reason: 'not a git repository' }

    const branchResult = run(['symbolic-ref', '--short', 'HEAD'])
    if (!branchResult.ok) {
      return { ok: false, rewrittenCommits: 0, changedShas: [], reason: 'HEAD is detached; refusing to rewrite history' }
    }
    const branch = branchResult.stdout.trim()
    if (branch.length === 0) {
      return { ok: false, rewrittenCommits: 0, changedShas: [], reason: 'could not determine the current branch' }
    }

    const listResult = run(['rev-list', '--reverse', 'HEAD'])
    if (!listResult.ok) {
      return { ok: false, rewrittenCommits: 0, changedShas: [], reason: listResult.stderr.trim() || 'rev-list failed' }
    }
    const commits = listResult.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
    if (commits.length === 0) return { ok: true, rewrittenCommits: 0, changedShas: [] }

    /** @type {Map<string, string>} 旧提交 -> 新提交 */
    const mapping = new Map()
    /** @type {{ from: string, to: string }[]} */
    const changedShas = []
    let rewritten = 0

    for (const commit of commits) {
      const parentsResult = run(['rev-list', '--parents', '-n', '1', commit])
      if (!parentsResult.ok) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot read parents of ${commit}` }
      }
      const parts = parentsResult.stdout.trim().split(/\s+/)
      const parentShas = parts.slice(1)
      if (parentShas.length > 1) {
        return {
          ok: false,
          rewrittenCommits: 0,
          changedShas: [],
          reason: `commit ${commit} is a merge commit; refusing to rewrite merged history`,
        }
      }

      const treeResult = run(['rev-parse', `${commit}^{tree}`])
      if (!treeResult.ok) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot read tree of ${commit}` }
      }
      const originalTree = treeResult.stdout.trim()

      const listingResult = run(['ls-tree', '-r', originalTree])
      if (!listingResult.ok) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot list tree of ${commit}` }
      }

      /** @type {Map<string, string>} path -> 新 blob sha */
      const replacements = new Map()
      /** @type {{ mode: string, type: string, sha: string, path: string }[]} */
      const entries = []
      for (const line of listingResult.stdout.split('\n')) {
        if (line.trim().length === 0) continue
        const tab = line.indexOf('\t')
        if (tab < 0) continue
        const meta = line.slice(0, tab).split(/\s+/)
        const path = line.slice(tab + 1)
        const [mode, type, sha] = meta
        entries.push({ mode, type, sha, path })

        if (type !== 'blob') continue
        const blob = run(['cat-file', 'blob', sha])
        if (!blob.ok) continue
        if (!blob.stdout.includes(needle)) continue
        const redacted = blob.stdout.split(needle).join('')
        const written = runWithInput(['hash-object', '-w', '--stdin'], redacted)
        if (!written.ok) {
          return {
            ok: false,
            rewrittenCommits: 0,
            changedShas: [],
            reason: `cannot write redacted blob: ${written.stderr.trim()}`,
          }
        }
        replacements.set(path, written.stdout.trim())
      }

      const nextTree =
        replacements.size === 0
          ? originalTree
          : mktreeFrom(entries.map((entry) => ({ ...entry, sha: replacements.get(entry.path) ?? entry.sha })))
      if (nextTree === undefined) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot rebuild tree of ${commit}` }
      }

      const mappedParent = parentShas.length === 1 ? mapping.get(parentShas[0]) : undefined
      if (parentShas.length === 1 && mappedParent === undefined) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `parent of ${commit} was never rewritten` }
      }

      // 树与父都没变 ⇒ 原样复用，避免无意义地重建提交。
      if (
        nextTree === originalTree &&
        (parentShas.length === 0 || mappedParent === parentShas[0])
      ) {
        mapping.set(commit, commit)
        continue
      }

      const meta = commitMeta(commit)
      if (meta === undefined) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot read metadata of ${commit}` }
      }
      const author = parseIdentity(meta.author)
      const committer = parseIdentity(meta.committer)
      if (author === undefined || committer === undefined) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot parse identity of ${commit}` }
      }

      const args = ['commit-tree', nextTree]
      if (mappedParent !== undefined) args.push('-p', mappedParent)
      args.push('-F', '-')
      const created = runWithInput(args, meta.message, {
        env: {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_AUTHOR_DATE: author.date,
          GIT_COMMITTER_NAME: committer.name,
          GIT_COMMITTER_EMAIL: committer.email,
          GIT_COMMITTER_DATE: committer.date,
        },
      })
      if (!created.ok) {
        return { ok: false, rewrittenCommits: 0, changedShas: [], reason: `cannot create commit: ${created.stderr.trim()}` }
      }
      const nextCommit = created.stdout.trim()
      mapping.set(commit, nextCommit)
      if (nextCommit !== commit) {
        changedShas.push({ from: commit, to: nextCommit })
        rewritten += 1
      }
    }

    const newHead = mapping.get(commits[commits.length - 1])
    if (newHead === undefined) {
      return { ok: false, rewrittenCommits: 0, changedShas: [], reason: 'no rewritten head' }
    }
    if (newHead === commits[commits.length - 1]) {
      // 一个提交都没变 = 历史里本来就没有这段文本。
      return { ok: true, rewrittenCommits: 0, changedShas: [] }
    }

    const updated = run(['update-ref', `refs/heads/${branch}`, newHead])
    if (!updated.ok) {
      return { ok: false, rewrittenCommits: 0, changedShas: [], reason: updated.stderr.trim() || 'update-ref failed' }
    }
    // 工作区必须跟上新 HEAD，否则盘上是旧内容、历史里是新内容。
    run(['reset', '--hard', newHead])

    return { ok: true, rewrittenCommits: rewritten, changedShas }
  }

  /**
   * 让旧对象**真的消失**（purge 的"不可恢复"就靠这一步）。
   *
   * ## 为什么 gc 还不够
   *
   * 改写历史只是让旧提交**不可达**。只要 reflog 还记着它们，gc 就不会删；
   * 而只要对象还在，checkout 旧 SHA 依然能把内容捞回来 —— 那就不叫"不可恢复"。
   *
   * 所以：先清 reflog，再 gc --prune=now。
   *
   * @returns {{ ok: boolean, reason?: string }}
   */
  function pruneHistory() {
    if (gitBin() === undefined) return { ok: false, reason: unavailableReason }
    // 删掉 filter-branch 风格的备份引用（我们没有，但用户可能手动跑过）。
    const refs = run(['for-each-ref', '--format=%(refname)', 'refs/original/'])
    if (refs.ok) {
      for (const ref of refs.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)) {
        run(['update-ref', '-d', ref])
      }
    }

    const expired = run(['reflog', 'expire', '--expire=now', '--all'])
    if (!expired.ok) return { ok: false, reason: expired.stderr.trim() || 'reflog expire failed' }
    const collected = run(['gc', '--prune=now', '--quiet'])
    if (!collected.ok) return { ok: false, reason: collected.stderr.trim() || 'gc failed' }
    return { ok: true }
  }

  /**
   * 仓库状态。
   *
   * 三态刻意分开，因为下游该做的事不同：
   *
   * | 状态 | 含义 | `DocStore` 该做什么 |
   * |---|---|---|
   * | `ok` | 是仓库 | 正常提交 |
   * | `absent` | 目录在，但还没初始化 | **自动 init**（用户不必手动） |
   * | `unavailable` | git 跑不起来 | **降级**：文档照写，不提交、不报错 |
   *
   * @returns {{ state: 'ok' | 'absent' | 'unavailable', reason?: string, bin?: string }}
   */
  function status() {
    if (gitBin() === undefined) {
      return { state: 'unavailable', reason: unavailableReason ?? 'git unavailable' }
    }
    if (!isRepo()) return { state: 'absent' }
    return { state: 'ok', bin }
  }

  /**
   * 诊断信息（进 `memory_stats` / 测试断言）。
   *
   * @returns {Record<string, unknown>}
   */
  function describe() {
    const current = status()
    return {
      root,
      state: current.state,
      ...(current.reason === undefined ? {} : { reason: current.reason }),
      ...(current.bin === undefined ? {} : { bin: current.bin }),
      head: head(),
    }
  }

  return {
    isRepo,
    init,
    commit,
    log,
    head,
    show,
    checkout,
    redactHistory,
    pruneHistory,
    status,
    describe,
  }
}