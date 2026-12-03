/**
 * 文档仓库（`U-DOC-01`）与 `DocStore` 的接线。
 *
 * ## 这条测试守的到底是什么
 *
 * 设计（`00-设计/文档形态与工作区存储-v1.0.md` §6）把「删除」分成两级，其中
 * `retract` 之所以**可恢复**，唯一依赖就是这里的 `checkout`。所以最核心的一条是：
 *
 * > 创建 → 提交 → **把文件删掉** → `checkout` 恢复 → 正文与原来逐字节一致
 *
 * 少了它，"文档结构上不可删除"这条约束就只是换了名字的真删除。
 *
 * ## 另外两条同样重要
 *
 * | 判据 | 为什么 |
 * |---|---|
 * | git 不可用时**文档读写仍然正常** | markdown 是真相，git 只是历史；让派生数据决定真相能否保存是反的 |
 * | 提交署名是 `level-memory`，不是用户 | 用户改一条记忆触发的提交，不该出现在历史里冒充"他自己写的" |
 *
 * ## 关于"并发"
 *
 * `DocStore` 的写入是**同步** API，同进程内的多个调用天然不会交错，所以本文件
 * 没法用 `Promise.all` 造出真并发。真正的并发是**跨进程**的 —— 那正是
 * `store.js` 里把 commit 放在文件锁内的理由（论证写在那边的注释里，不重复）。
 *
 * 这里能测的、也值得测的，是那条会因"提交交错/被丢弃"而失效的**不变量**：
 * **N 次成功写入 ⇒ 恰好 N 次提交**（不多不少）。
 *
 * @module test/contract/docs-git.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDocRepo, DOC_COMMIT_EMAIL, DOC_COMMIT_NAME } from '../../src/docs/git.js'
import { DocStore } from '../../src/docs/store.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-docgit-'))
})

afterEach(() => {
  // Windows 上 git 进程刚退出时句柄可能还没释放，`rmSync` 偶发 EPERM。
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // 留着不影响结论；系统临时目录会被清理。
  }
})

const FIXED_AT = '2026-10-28T00:00:00.000Z'

/**
 * 探测本机可用的 git 可执行文件（测试自己用，与被测代码无关）。
 *
 * 与 `src/docs/git.js` 同样的理由：Windows 上 PATH 里的 `git` 是 `.cmd`，
 * `execFile` 不能直接执行它。
 *
 * @returns {string | undefined}
 */
function findGit() {
  const candidates = process.platform === 'win32' ? ['git', 'git.exe', 'git.cmd', 'git.bat'] : ['git']
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return candidate
    } catch {
      // 试下一个。
    }
  }
  return undefined
}

const GIT = findGit()

/** 本机没有 git 时，跳过"必须有 git"的那些用例（而不是假装通过）。 */
const requiresGit = GIT === undefined ? { skip: 'no runnable git on this machine' } : {}

/**
 * 跑一条 git 命令读仓库状态（测试用，断言"代码真的写出了什么"）。
 *
 * @param {string} root
 * @param {string[]} args
 * @returns {string}
 */
function gitAt(root, args) {
  return String(
    execFileSync(/** @type {string} */ (GIT), args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  ).trim()
}

describe('createDocRepo：初始化', () => {
  test('空目录：status 是 absent，isRepo 是 false', requiresGit, () => {
    const root = join(base, 'repo-absent')
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT })

    assert.equal(repo.status().state, 'absent')
    assert.equal(repo.isRepo(), false)
    assert.equal(repo.head(), undefined)
    assert.deepEqual(repo.log(), [])
  })

  test('init 之后是 ok，`.git` 出现，且 `.gitignore` 只有本地中间物', requiresGit, () => {
    const root = join(base, 'repo-init')
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT })

    const result = repo.init()
    assert.equal(result.ok, true)
    assert.equal(repo.isRepo(), true)
    assert.equal(repo.status().state, 'ok')

    const ignore = readFileSync(join(root, '.gitignore'), 'utf8')
    assert.match(ignore, /\*\.tmp/)
    assert.match(ignore, /\.projection\.json/)
    assert.match(ignore, /\.write\.lock/)
  })

  test('init 幂等：第二次不再增加提交', requiresGit, () => {
    const root = join(base, 'repo-idempotent')
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT })

    repo.init()
    const afterFirst = repo.log().length
    const second = repo.init()

    assert.equal(second.ok, true)
    assert.equal(repo.log().length, afterFirst, 're-initialising must not add a commit')
  })

  test('init 自己写入的 `.gitignore` 被纳入首次提交（不留永久未跟踪项）', requiresGit, () => {
    const root = join(base, 'repo-ignore-committed')
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT })
    repo.init()

    const head = /** @type {string} */ (repo.head())
    assert.ok(repo.show({ path: join(root, '.gitignore'), sha: head }) !== undefined)
    // 工作区干净 = 没有残留的未跟踪/未提交项。
    assert.equal(gitAt(root, ['status', '--porcelain']), '')
  })

  test('关掉换行转换（core.autocrlf=false）—— 让 checkout 逐字节还原', requiresGit, () => {
    const root = join(base, 'repo-autocrlf')
    mkdirSync(root, { recursive: true })
    createDocRepo({ root, now: () => FIXED_AT }).init()
    assert.equal(gitAt(root, ['config', 'core.autocrlf']), 'false')
  })
})

describe('createDocRepo：提交', () => {
  /**
   * 造一个已初始化的仓库。
   *
   * @param {string} name
   * @returns {{ root: string, repo: ReturnType<typeof createDocRepo> }}
   */
  function initRepo(name) {
    const root = join(base, name)
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT })
    repo.init()
    return { root, repo }
  }

  test('提交后 log 里有它，head 指向它', requiresGit, () => {
    const { root, repo } = initRepo('commit-basic')
    writeFileSync(join(root, 'a.md'), '# a\n', 'utf8')

    const result = repo.commit({ paths: [join(root, 'a.md')], message: 'doc: create a', at: FIXED_AT })
    assert.equal(result.committed, true)
    // 缩写形式也接受：SHA 是从 `git commit` 的摘要行里解析出来的（省一次子进程），
    // git 的所有对象参数都接受缩写。
    assert.match(String(result.sha), /^[0-9a-f]{7,40}$/)
    // `head()` 走 `rev-parse`，是全长的；两者必须指同一个提交。
    assert.ok(String(repo.head()).startsWith(String(result.sha)))

    const entries = repo.log()
    assert.equal(entries[0]?.message, 'doc: create a')
    // git 会把 `%aI` 规范化（`...00.000Z` → `...00Z`），所以比**瞬时**而不是比字符串。
    // 断言的是"日期来自调用方而不是墙上时钟"，这才是契约。
    assert.equal(Date.parse(String(entries[0]?.at)), Date.parse(FIXED_AT))
  })

  test('署名固定为 level-memory（不冒充用户）', requiresGit, () => {
    const { root, repo } = initRepo('commit-author')
    writeFileSync(join(root, 'a.md'), '# a\n', 'utf8')
    repo.commit({ paths: [join(root, 'a.md')], message: 'doc: create a', at: FIXED_AT })

    const author = gitAt(root, ['log', '-1', '--pretty=format:%an|%ae'])
    assert.equal(author, `${DOC_COMMIT_NAME}|${DOC_COMMIT_EMAIL}`)
  })

  test('没有变更时返回 committed:false + nothing to commit（**不抛错**）', requiresGit, () => {
    const { root, repo } = initRepo('commit-noop')
    writeFileSync(join(root, 'a.md'), '# a\n', 'utf8')
    repo.commit({ paths: [join(root, 'a.md')], message: 'doc: create a', at: FIXED_AT })

    const again = repo.commit({ paths: [join(root, 'a.md')], message: 'doc: touch a', at: FIXED_AT })
    assert.equal(again.committed, false)
    assert.equal(again.reason, 'nothing to commit')
  })

  test('`paths` 为空 = 提交全部变更', requiresGit, () => {
    const { root, repo } = initRepo('commit-all')
    writeFileSync(join(root, 'a.md'), 'a\n', 'utf8')
    writeFileSync(join(root, 'b.md'), 'b\n', 'utf8')

    const result = repo.commit({ message: 'doc: both', at: FIXED_AT })
    assert.equal(result.committed, true)
    assert.equal(gitAt(root, ['status', '--porcelain']), '', 'everything should be committed')
  })

  test('仓库外的路径被拒绝（不静默忽略）', requiresGit, () => {
    const { root, repo } = initRepo('commit-outside')
    const outside = join(base, 'outside.md')
    writeFileSync(outside, 'x\n', 'utf8')

    const result = repo.commit({ paths: [outside], message: 'doc: nope', at: FIXED_AT })
    assert.equal(result.committed, false)
    assert.match(String(result.reason), /outside the document repository/)
  })

  test('log 的 limit 生效，且新的在前', requiresGit, () => {
    const { root, repo } = initRepo('log-limit')
    for (const name of ['a', 'b', 'c']) {
      writeFileSync(join(root, `${name}.md`), `${name}\n`, 'utf8')
      repo.commit({ paths: [join(root, `${name}.md`)], message: `doc: ${name}`, at: FIXED_AT })
    }

    const limited = repo.log({ limit: 2 })
    assert.equal(limited.length, 2)
    assert.equal(limited[0]?.message, 'doc: c')
    assert.equal(limited[1]?.message, 'doc: b')
  })
})

describe('createDocRepo：历史读取与恢复', () => {
  /**
   * @param {string} name
   * @returns {{ root: string, repo: ReturnType<typeof createDocRepo>, path: string, firstSha: string }}
   */
  function repoWithDoc(name) {
    const root = join(base, name)
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT })
    repo.init()

    const path = join(root, 'doc_1.md')
    writeFileSync(path, '# 第一版\n\n正文一\n', 'utf8')
    const first = repo.commit({ paths: [path], message: 'doc: create', at: FIXED_AT })
    return { root, repo, path, firstSha: String(first.sha) }
  }

  test('show 取回旧版本的正文（改过之后仍能取到原版）', requiresGit, () => {
    const { path, repo, firstSha } = repoWithDoc('show-old')

    writeFileSync(path, '# 第二版\n\n正文二\n', 'utf8')
    repo.commit({ paths: [path], message: 'doc: append', at: FIXED_AT })

    assert.equal(repo.show({ path, sha: firstSha }), '# 第一版\n\n正文一\n')
    assert.equal(repo.show({ path }), '# 第二版\n\n正文二\n', 'without sha it reads HEAD')
  })

  test('show 对不存在的路径 / sha 返回 undefined（不抛）', requiresGit, () => {
    const { root, repo } = repoWithDoc('show-missing')
    assert.equal(repo.show({ path: join(root, 'nope.md') }), undefined)
    assert.equal(repo.show({ path: join(root, 'doc_1.md'), sha: 'deadbeef' }), undefined)
  })

  test('**checkout 恢复被删除的文件**（这就是"删除可恢复"）', requiresGit, () => {
    const { path, repo, firstSha } = repoWithDoc('checkout-deleted')
    const original = readFileSync(path, 'utf8')

    unlinkSync(path)
    assert.equal(existsSync(path), false)

    assert.equal(repo.checkout({ path, sha: firstSha }), true)
    assert.equal(existsSync(path), true)
    assert.equal(readFileSync(path, 'utf8'), original, 'restored bytes must be identical')
  })

  test('checkout 把被改过的文件恢复回旧版本', requiresGit, () => {
    const { path, repo, firstSha } = repoWithDoc('checkout-modified')
    const original = readFileSync(path, 'utf8')

    writeFileSync(path, '被改坏了\n', 'utf8')
    assert.equal(repo.checkout({ path, sha: firstSha }), true)
    assert.equal(readFileSync(path, 'utf8'), original)
  })

  test('checkout 对越界路径 / 空 sha 返回 false（不抛）', requiresGit, () => {
    const { root, repo, firstSha } = repoWithDoc('checkout-bad')
    assert.equal(repo.checkout({ path: join(base, 'outside.md'), sha: firstSha }), false)
    assert.equal(repo.checkout({ path: join(root, 'doc_1.md'), sha: '' }), false)
  })
})

describe('git 不可用：只降级，绝不让文档层失效', () => {
  /**
   * 一个必定跑不起来的 git 名字。
   *
   * `allowGitFallback: false` 是关键：否则在装了 git 的机器上"探测失败"之后
   * 会去试 Windows 默认安装位置并成功，于是测不到降级路径。
   */
  const NO_GIT = { gitBin: 'dsh-there-is-no-such-git-binary', allowGitFallback: false }

  test('createDocRepo 所有方法都不抛，status 报 unavailable', () => {
    const root = join(base, 'nogit-repo')
    mkdirSync(root, { recursive: true })
    const repo = createDocRepo({ root, now: () => FIXED_AT, ...NO_GIT })

    const status = repo.status()
    assert.equal(status.state, 'unavailable')
    assert.match(String(status.reason), /git is not runnable/)

    assert.equal(repo.isRepo(), false)
    assert.equal(repo.init().ok, false)
    assert.equal(repo.commit({ message: 'x' }).committed, false)
    assert.deepEqual(repo.log(), [])
    assert.equal(repo.head(), undefined)
    assert.equal(repo.show({ path: join(root, 'a.md') }), undefined)
    assert.equal(repo.checkout({ path: join(root, 'a.md'), sha: 'abc' }), false)
  })

  test('**DocStore 仍然可以正常读写**，且降级可读', () => {
    const root = join(base, 'nogit-store')
    /** @type {{ kind: string, message: string }[]} */
    const degraded = []
    const store = new DocStore({
      root,
      now: () => FIXED_AT,
      ...NO_GIT,
      degrade: (kind, error) => degraded.push({ kind, message: error.message }),
    })

    // 写 → 读，全都正常。
    const created = store.create({ title: '无 git 也能用', body: '正文' })
    const read = store.read(created.doc_id)
    assert.equal(read?.version, 1)
    assert.match(String(read?.body), /正文/)

    const status = store.gitStatus()
    assert.equal(status.repo.state, 'unavailable')
    assert.equal(status.lastCommit, undefined, 'no commit was attempted to succeed')
    assert.equal(status.lastDegrade?.kind, 'docs-git-unavailable')

    // 回调也收到了（两种上报通道都能用）。
    assert.equal(degraded.length, 1)
    assert.equal(degraded[0]?.kind, 'docs-git-unavailable')
  })

  test('git 不可用时 mutates 也正常（不是只有 create 能用）', () => {
    const store = new DocStore({ root: join(base, 'nogit-mutate'), now: () => FIXED_AT, ...NO_GIT })
    const created = store.create({ title: 't', body: '初始' })

    const mutated = store.mutate({
      doc_id: created.doc_id,
      operation: 'append',
      payload: { text: '追加' },
    })
    assert.equal(mutated.version, 2)
    assert.match(String(store.read(created.doc_id)?.body), /追加/)
  })
})

describe('DocStore 接线', () => {
  test('create 之后仓库自动初始化，且 log 里有对应提交', requiresGit, () => {
    const root = join(base, 'store-create')
    const store = new DocStore({ root, now: () => FIXED_AT })

    // 写之前：目录还不存在/还没初始化。
    assert.equal(store.gitStatus().repo.state, 'absent')

    const created = store.create({ title: '构建约定', body: '用 pnpm。' })

    const status = store.gitStatus()
    assert.equal(status.repo.state, 'ok', 'first write must auto-init the repository')
    assert.equal(status.lastCommit?.committed, true)

    const messages = store.repo.log().map((entry) => entry.message)
    assert.ok(
      messages.includes('doc: create 构建约定'),
      `expected the create commit, got ${JSON.stringify(messages)}`,
    )
    // 首次写入 = init 提交 + 本次提交。
    assert.equal(store.repo.log().length, 2)
    assert.equal(created.version, 1)
  })

  test('连续两次写入 = 两次提交（N 次写入 ⇒ N 次提交，不多不少）', requiresGit, () => {
    const root = join(base, 'store-two-writes')
    const store = new DocStore({ root, now: () => FIXED_AT })
    const created = store.create({ title: 'a', body: '一' })
    const afterCreate = store.repo.log().length

    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: '二' } })

    assert.equal(store.repo.log().length, afterCreate + 1)
    assert.equal(store.repo.log()[0]?.message, 'doc: append a')
  })

  test('N 次写入 ⇒ 恰好 N 次提交（提交没有丢、没有合并）', requiresGit, () => {
    const root = join(base, 'store-invariant')
    const store = new DocStore({ root, now: () => FIXED_AT })

    const ids = []
    for (let index = 0; index < 5; index += 1) {
      ids.push(store.create({ title: `文档 ${index}`, body: `正文 ${index}` }).doc_id)
    }
    for (const docId of ids) {
      store.mutate({ doc_id: docId, operation: 'append', payload: { text: '追加' } })
    }

    // init 1 次 + 5 次 create + 5 次 mutate。
    assert.equal(store.repo.log({ limit: 50 }).length, 11)
    // 工作区干净 = 没有任何改动被落在历史之外。
    assert.equal(gitAt(root, ['status', '--porcelain']), '')
  })

  test('同一个 doc 的每一版都能取回（append 两次 → 三个版本）', requiresGit, () => {
    const store = new DocStore({ root: join(base, 'store-versions'), now: () => FIXED_AT })
    const created = store.create({ title: 'v', body: 'v1' })
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'v2' } })
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'v3' } })

    const entries = store.repo.log()
    const docPath = join(store.root, `${created.doc_id}.md`)
    // entries[0] 是最后一版；entries[2] 是 create 那笔。
    const oldest = entries.find((entry) => entry.message === 'doc: create v')
    assert.ok(oldest !== undefined)

    const original = store.repo.show({ path: docPath, sha: oldest.sha })
    assert.match(String(original), /v1/)
    assert.doesNotMatch(String(original), /v3/)
  })

  test('提交失败只降级、不阻断写入（用不可用的 git 模拟）', () => {
    const root = join(base, 'store-degrade-no-throw')
    const store = new DocStore({
      root,
      now: () => FIXED_AT,
      gitBin: 'dsh-there-is-no-such-git-binary',
      allowGitFallback: false,
    })

    // 关键断言：**不抛**。
    const created = store.create({ title: '仍然成功', body: '正文' })
    assert.equal(created.version, 1)
    assert.equal(existsSync(join(root, `${created.doc_id}.md`)), true)
    assert.equal(store.gitStatus().lastDegrade?.kind, 'docs-git-unavailable')
  })
})