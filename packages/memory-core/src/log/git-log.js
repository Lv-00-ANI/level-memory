/**
 * 事件日志 —— 每个会话一个 bare Git 仓库，事件是 commit。
 *
 * ## 为什么用 Git 而不是自己写 append-only 日志
 *
 * S 设计要的是"内容可回溯、可分支、可合并、防篡改"。这四件事 Git 已经做完了：
 *
 * | 需求 | Git 现成能力 |
 * |---|---|
 * | 不可变追加 | commit DAG |
 * | 分支 / 合并 | refs + 双父 commit |
 * | 内容寻址（同样内容 ⇒ 同样对象） | sha256 树对象 |
 * | 完整性校验 | `git fsck` |
 *
 * 自己实现这些等于重写一个更差的 Git。所以这一层的职责只是**薄封装**：
 * 把 `LogEvent` 编码成 commit，把 commit 解码回 `LogEvent`。
 *
 * ## 事件放在 commit message 里
 *
 * 一条事件的两个天然落点是 commit message 和 tree 里的 blob。选 message 的理由：
 * - 一次 append 只需 1 次 `git commit-tree`（blob 方案要 3 次：hash-object、
 *   mktree、commit-tree）；
 * - 基线测试实测：message 方案每条事件 2 次 git 调用（commit-tree + update-ref），
 *   读整条分支只要 1 次（`git log --format=%B`）。
 *
 * 代价是 message 里不能有原始换行（Git 会保留，但解析会歧义）。所以事件 payload
 * 用 **单行 JSON** 编码（`JSON.stringify` 不产生换行）。
 *
 * ## 降级
 *
 * Git 不可用（没装 / 目录不可写）时**不阻断**：`available=false`，
 * 所有写操作变成 no-op 并记录原因。内容层已经落盘了（K1），
 * 事件层缺失损失的是"历史可回溯"，不是"记忆存在"。
 *
 * @module log/git-log
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** 事件类型闭集（与源设计 §2.7 对齐）。 */
export const LOG_EVENT_TYPES = Object.freeze([
  'session.start',
  'session.end',
  'memory.write',
  'memory.update',
  'memory.forget',
  'memory.gaze',
  'memory.read',
  'injection.applied',
  'branch.fork',
  'branch.merge',
  'branch.checkout',
])

/**
 * 把事件编码成 commit message。
 *
 * 格式：`<type> <seq> <json>` 单行。
 *
 * 前面放 type 与 seq 是为了**人可读**（`git log --oneline` 直接能看），
 * 后面放 JSON 是为了机器可解析。两者都在同一行，解析只需一次 split。
 *
 * @param {Record<string, unknown>} event
 * @returns {string}
 */
export function encodeEvent(event) {
  const type = String(event.type)
  const seq = Number(event.seq)
  if (!LOG_EVENT_TYPES.includes(/** @type {any} */ (type))) {
    throw new TypeError(`unknown log event type ${JSON.stringify(type)}; expected one of ${LOG_EVENT_TYPES.join(', ')}`)
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new TypeError(`log event seq must be a positive integer, got ${String(event.seq)}`)
  }
  // 单行 JSON：不产生换行，message 解析不会歧义。
  return `${type} ${seq} ${JSON.stringify(event)}`
}

/**
 * 从 commit message 解码事件。
 *
 * @param {string} message commit message（可含尾部换行）。
 * @returns {Record<string, unknown>}
 */
export function decodeEvent(message) {
  const line = message.split('\n', 1)[0] ?? ''
  const parts = line.split(' ')
  if (parts.length < 3) {
    throw new TypeError(`malformed log event message: ${JSON.stringify(line.slice(0, 80))}`)
  }
  // JSON 在第三个空格之后，可能本身含空格 —— 用 indexOf 定位而不是 split 全部。
  const jsonStart = line.indexOf(' ', line.indexOf(' ') + 1) + 1
  const parsed = JSON.parse(line.slice(jsonStart))
  return parsed
}

/**
 * 探测可用的 git 可执行文件。
 *
 * ## 为什么不能直接写 `git`
 *
 * Windows 上 `execFileSync('git', ...)` 会抛 `ENOENT`：`git` 在 PATH 上是一个
 * `.cmd` 包装脚本（`C:\Program Files\Git\cmd\git.cmd`），而 `execFile` 不经过
 * shell，无法直接执行 `.cmd`。这是 node 的既有行为，不是环境问题——
 * 真实用户环境（含 CI）同样会踩。
 *
 * 所以逐个试候选名，命中后**把绝对路径记下来**：后续所有调用都用绝对路径，
 * 既避免反复探测，也避免"探测成功但实际执行失败"的不一致。
 *
 * 注意刻意**不**用 `shell: true`：那会把命令拼接交给 shell，
 * 而我们传的参数里有用户内容（事件 payload 可能含任意字符），
 * 走 shell 等于埋一个命令注入面。
 *
 * @param {string} preferred 调用方指定的候选（默认 `git`）。
 * @param {boolean} [allowFallback] 是否允许在 PATH 找不到时试探 Windows 默认安装位置。
 *   默认 `true`（真实环境里 PATH 未配置很常见）；测试降级路径时传 `false`。
 * @returns {{ bin: string } | { error: string }}
 */
function resolveGitBinary(preferred = 'git', allowFallback = true) {
  // 调用方**显式指定**了二进制时，只认它，不偷偷换成别的。
  //
  // 理由：显式指定是一个声明（"我要用这个"）。悄悄换成另一个二进制会让
  // 用户以为改动生效了，实际上跑的是别的东西——这类"看起来对"的失败最难查。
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

  // 最后尝试 Windows 默认安装位置（PATH 没配的情况很常见）。
  // 只在没有显式指定、且允许兜底时才做。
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
export class SessionLog {
  /** @type {string | undefined} 缓存的空树 sha。 */
  #emptyTreeSha

  /**
   * @param {object} options
   * @param {string} options.root 日志根目录（`$MEMORY_HOME/log/sessions`）。
   * @param {string} options.session 会话 id。
   * @param {string} [options.gitBin] git 可执行文件，默认 `git`。
   * @param {boolean} [options.allowGitFallback] 是否允许试探 Windows 默认安装位置，
   *   默认 `true`。测试降级路径时传 `false`。
   */
  constructor(options) {
    /** @type {string} */
    this.root = options.root
    /** @type {string} */
    this.session = options.session
    /** @type {string} */
    this.gitBin = options.gitBin ?? 'git'
    /** @type {boolean} */
    this.allowGitFallback = options.allowGitFallback !== false
    /** @type {string} bare 仓库路径。 */
    this.repoPath = join(this.root, `${options.session}.git`)
    /** @type {boolean} git 是否可用。 */
    this.available = false
    /** @type {string | undefined} 不可用的原因。 */
    this.unavailableReason = undefined
    /** @type {string | undefined} 缓存的空树 sha（由 mktree 真正创建）。 */
    this.#emptyTreeSha = undefined
  }

  /**
   * 初始化（幂等）。
   *
   * @returns {this}
   */
  init() {
    const resolved = resolveGitBinary(this.gitBin, this.allowGitFallback)
    if ('error' in resolved) {
      this.available = false
      this.unavailableReason = `git is not runnable: ${resolved.error}`
      return this
    }
    // 记下**探测成功的绝对/可用路径**，后续都用它。
    this.gitBin = resolved.bin

    try {
      mkdirSync(this.root, { recursive: true })
      if (!this.#exists()) {
        // `git init` 必须在**父目录**里跑：此时仓库目录还不存在，
        // 以它为 cwd 会直接 ENOENT（execFile 的 cwd 不存在就报这个错，
        // 容易被误读成"git 没装"）。
        this.#git(['init', '--bare', '--quiet', this.repoPath], this.root)
      }
      this.available = true
      this.unavailableReason = undefined
    } catch (error) {
      this.available = false
      this.unavailableReason = `cannot initialise the session log: ${error instanceof Error ? error.message : String(error)}`
    }
    return this
  }

  /**
   * 追加一条事件。
   *
   * @param {Record<string, unknown>} event
   * @param {string} [ref] 分支引用，默认 `refs/heads/main`。
   * @returns {string | undefined} 新 commit 的 sha；不可用时 `undefined`。
   */
  append(event, ref = 'refs/heads/main') {
    if (!this.available) return undefined
    const message = encodeEvent(event)
    const parent = this.head(ref)
    const args = ['commit-tree', '--no-gpg-sign', '-m', message]
    // 用**真正创建出来的**空树（mktree 的结果），不是那个众所周知的常量。
    args.push(this.#emptyTree())
    if (parent !== undefined) args.push('-p', parent)
    const commit = this.#git(args).trim()
    this.#git(['update-ref', ref, commit])
    return commit
  }

  /**
   * 读一条分支的全部事件（按时间正序）。
   *
   * @param {string} [ref]
   * @returns {Record<string, unknown>[]}
   */
  read(ref = 'refs/heads/main') {
    if (!this.available) return []
    if (this.head(ref) === undefined) return []
    // `--reverse` 让输出按"祖先在前"排列，即事件发生顺序。
    // 用 `%x00` 分隔记录，避免 message 里的空行造成歧义。
    const out = this.#git(['log', '--reverse', '--format=%B%x00', ref])
    /** @type {Record<string, unknown>[]} */
    const events = []
    for (const chunk of out.split('\u0000')) {
      const message = chunk.trim()
      if (message.length === 0) continue
      try {
        events.push(decodeEvent(message))
      } catch {
        // 单条损坏不阻断整体读取：跳过它继续。
      }
    }
    return events
  }

  /**
   * 分支的 head commit。
   *
   * @param {string} [ref]
   * @returns {string | undefined}
   */
  head(ref = 'refs/heads/main') {
    if (!this.available) return undefined
    try {
      return this.#git(['rev-parse', '--verify', '--quiet', ref]).trim() || undefined
    } catch {
      return undefined
    }
  }

  /**
   * 可达 commit 数。
   *
   * @param {string} [ref]
   * @returns {number}
   */
  count(ref = 'refs/heads/main') {
    if (!this.available) return 0
    if (this.head(ref) === undefined) return 0
    const out = this.#git(['rev-list', '--count', ref]).trim()
    return Number(out) || 0
  }

  /**
   * 分支列表。
   * @returns {{ ref: string, commit: string }[]}
   */
  listRefs() {
    if (!this.available) return []
    try {
      const out = this.#git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])
      return out
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => {
          const [ref, commit] = line.split(' ')
          return { ref, commit }
        })
    } catch {
      return []
    }
  }

  /**
   * 完整性校验。
   *
   * @returns {{ ok: boolean, detail: string }}
   */
  verify() {
    if (!this.available) return { ok: false, detail: this.unavailableReason ?? 'git unavailable' }
    try {
      this.#git(['fsck', '--no-progress', '--no-dangling'])
      return { ok: true, detail: 'fsck clean' }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 取（必要时创建）本仓库的空树对象。
   *
   * ## 为什么不能直接用常量 `4b825dc6...`
   *
   * Git 文档里那个 "empty tree" 的 SHA-1 只是一个**众所周知的常量**，
   * 新建的 bare 仓库里**并没有这个对象**。直接把它写进 commit 的 tree 字段，
   * `git fsck` 会报 `missing tree 4b825dc6...`（exit 2），
   * 而且 `git gc` 有可能把引用它的 commit 当成不可达而清理。
   *
   * 实测就踩了这个：`verify()` 永远返回 false。
   *
   * 正确做法是用 `git mktree` 让它**真正写出**一个空树对象，并把结果缓存起来。
   *
   * @returns {string} 空树对象的 sha。
   */
  #emptyTree() {
    if (this.#emptyTreeSha !== undefined) return this.#emptyTreeSha
    // mktree 从 stdin 读树项列表；空输入 = 空树。
    const sha = execFileSync(this.gitBin, ['mktree'], {
      cwd: this.repoPath,
      encoding: 'utf8',
      input: '',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
    this.#emptyTreeSha = sha
    return sha
  }

  /** Git 空树的固定 SHA-1（仅作为**已知常量**暴露，实际使用的是 mktree 的结果）。 */
  get EMPTY_TREE() {
    return '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
  }

  /**
   * 仓库目录是否已存在。
   * @returns {boolean}
   */
  #exists() {
    try {
      this.#git(['rev-parse', '--git-dir'], this.repoPath)
      return true
    } catch {
      return false
    }
  }

  /**
   * 跑一条 git 命令。
   *
   * @param {string[]} args
   * @param {string} [cwd] 仓库目录；省略时用本会话仓库。
   * @returns {string} stdout
   */
  #git(args, cwd) {
    const result = execFileSync(this.gitBin, args, {
      cwd: cwd !== undefined ? cwd : this.#gitDir(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // 固定提交者身份与时间，避免环境差异让 commit sha 不可复现。
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'dsh-level-memory',
        GIT_AUTHOR_EMAIL: 'memory@localhost',
        GIT_COMMITTER_NAME: 'dsh-level-memory',
        GIT_COMMITTER_EMAIL: 'memory@localhost',
        // 让 commit 内容只由事件决定（否则同一事件每次算出的 sha 都不同）。
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00 +0000',
        GIT_COMMITTER_DATE: '2000-01-01T00:00:00 +0000',
      },
    })
    return result
  }

  /**
   * 当前命令用的工作目录。
   * @returns {string}
   */
  #gitDir() {
    return this.repoPath
  }
}

/**
 * 管理多个会话日志。
 */
export class SessionLogManager {
  /**
   * @param {object} options
   * @param {string} options.root 日志根目录。
   * @param {string} [options.gitBin]
   */
  constructor(options) {
    /** @type {string} */
    this.root = options.root
    /** @type {string | undefined} */
    this.gitBin = options.gitBin
    /** @type {Map<string, SessionLog>} */
    this.logs = new Map()
  }

  /**
   * 取一个会话的日志（惰性初始化）。
   *
   * @param {string} session
   * @returns {SessionLog}
   */
  forSession(session) {
    const existing = this.logs.get(session)
    if (existing !== undefined) return existing
    const log = new SessionLog({
      root: this.root,
      session,
      ...(this.gitBin === undefined ? {} : { gitBin: this.gitBin }),
    }).init()
    this.logs.set(session, log)
    return log
  }
}
