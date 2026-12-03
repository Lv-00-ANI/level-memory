/**
 * 文档层的**存放位置**与工作区初始化（设计 §2）。
 *
 * ## 这条测试要钉住什么
 *
 * | 判据 | 为什么重要 |
 * |---|---|
 * | 优先级：显式 > 工作区 > home 回退 | 回退是必须的（MCP 前端可能没有工作区），但必须**报出**用了哪个 |
 * | `<workspace>/.git/info/exclude` 真的被写了 | 这是防泄漏的唯一屏障；它坏了就是一次真实泄漏 |
 * | 不去改 `.gitignore` | 那是用户被跟踪的文件，插件不该偷偷改他的项目规则 |
 * | 幂等 | 重复初始化不能写出两行、也不能覆盖用户改过的 README |
 * | 工作区不是 git 仓库时**降级不抛错** | 否则"写一篇文档"会因为"这里不是仓库"而失败 |
 *
 * ## 为什么这里要测 `info/exclude` 而不是"能写文件就行"
 *
 * 这个动作是插件**唯一**一处会改用户仓库配置的地方。写错位置的后果不是报错，
 * 而是"用户以为被忽略了、其实被提交了"——静默故障，只能靠测试守。
 *
 * @module test/contract/docs-workspace.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DOCS_DIR_NAME,
  ensureWorkspaceExclude,
  prepareDocsWorkspace,
  renderWorkspaceReadme,
  resolveDocsRoot,
} from '../../src/docs/workspace.js'
import { MemoryService } from '../../src/service.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-docsws-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/**
 * 造一个像样的工作区（可选：真的是 git 仓库）。
 *
 * @param {{ git?: boolean }} [options]
 * @returns {string}
 */
function makeWorkspace(options = {}) {
  const workspace = join(base, 'project')
  mkdirSync(workspace, { recursive: true })
  if (options.git === true) {
    execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' })
  }
  return workspace
}

describe('resolveDocsRoot：优先级与来源', () => {
  const home = '/memories'

  test('显式给 root 时用它，来源标 explicit', () => {
    const result = resolveDocsRoot({ explicitRoot: '/custom/docs', workspace: '/proj', home })
    assert.equal(result.source, 'explicit')
    assert.match(result.root, /custom[\\/]docs$/)
  })

  test('有工作区时放在 `<workspace>/.level-memory`', () => {
    const result = resolveDocsRoot({ workspace: '/proj', home })
    assert.equal(result.source, 'workspace')
    assert.match(result.root, /proj[\\/]\.level-memory$/)
    assert.equal(DOCS_DIR_NAME, '.level-memory')
  })

  test('没有工作区时回退到 `<home>/docs`，并如实标注', () => {
    const result = resolveDocsRoot({ home })
    assert.equal(result.source, 'home-fallback')
    assert.match(result.root, /memories[\\/]docs$/)
  })

  test('空字符串 / 只有空白的 workspace 当作没有', () => {
    for (const workspace of ['', '   ', undefined]) {
      assert.equal(resolveDocsRoot({ workspace, home }).source, 'home-fallback')
    }
  })

  test('显式 root 优先级高于工作区', () => {
    const result = resolveDocsRoot({ explicitRoot: '/x', workspace: '/proj', home })
    assert.equal(result.source, 'explicit')
  })
})

describe('ensureWorkspaceExclude：防泄漏的唯一屏障', () => {
  test('git 仓库里会写进 `.git/info/exclude`', () => {
    const workspace = makeWorkspace({ git: true })
    const result = ensureWorkspaceExclude(workspace)

    assert.equal(result.state, 'added')
    const content = readFileSync(join(workspace, '.git', 'info', 'exclude'), 'utf8')
    assert.match(content, /\.level-memory\//)
  })

  test('**不动 `.gitignore`**（那是用户被跟踪的文件）', () => {
    const workspace = makeWorkspace({ git: true })
    const gitignorePath = join(workspace, '.gitignore')
    writeFileSync(gitignorePath, 'node_modules/\n', 'utf8')

    ensureWorkspaceExclude(workspace)

    assert.equal(readFileSync(gitignorePath, 'utf8'), 'node_modules/\n', 'the tracked ignore file must stay untouched')
  })

  test('幂等：重复调用不会写两行', () => {
    const workspace = makeWorkspace({ git: true })
    assert.equal(ensureWorkspaceExclude(workspace).state, 'added')
    assert.equal(ensureWorkspaceExclude(workspace).state, 'present')
    assert.equal(ensureWorkspaceExclude(workspace).state, 'present')

    const content = readFileSync(join(workspace, '.git', 'info', 'exclude'), 'utf8')
    const hits = content.split('\n').filter((line) => line.trim() === '.level-memory/')
    assert.equal(hits.length, 1, `expected exactly one entry, got ${hits.length}`)
  })

  test('保留文件里已有的其它规则', () => {
    const workspace = makeWorkspace({ git: true })
    const excludePath = join(workspace, '.git', 'info', 'exclude')
    writeFileSync(excludePath, '*.local\n', 'utf8')

    ensureWorkspaceExclude(workspace)

    const content = readFileSync(excludePath, 'utf8')
    assert.ok(content.startsWith('*.local\n'), 'the existing rule must survive')
    assert.match(content, /\.level-memory\//)
  })

  test('`.level-memory-old` 不算已存在（逐行比，不比子串）', () => {
    const workspace = makeWorkspace({ git: true })
    const excludePath = join(workspace, '.git', 'info', 'exclude')
    writeFileSync(excludePath, '.level-memory-old/\n', 'utf8')

    assert.equal(ensureWorkspaceExclude(workspace).state, 'added')
  })

  test('不是 git 仓库 → `no-git-repo`，不抛错、不建 `.git`', () => {
    const workspace = makeWorkspace({ git: false })
    assert.equal(ensureWorkspaceExclude(workspace).state, 'no-git-repo')
    assert.equal(existsSync(join(workspace, '.git')), false, 'must not create a git dir')
  })

  test('工作区不存在 → `no-git-repo`', () => {
    assert.equal(ensureWorkspaceExclude(join(base, 'nope')).state, 'no-git-repo')
    assert.equal(ensureWorkspaceExclude('').state, 'no-git-repo')
  })

  test('`.git` 是文件（linked worktree）时按 gitdir 走', () => {
    // 造一个最小的 worktree 布局：`.git` 是文件，指向一个真实的 git 目录。
    const real = join(base, 'realgit')
    mkdirSync(join(real, 'info'), { recursive: true })
    const workspace = join(base, 'wt')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, '.git'), `gitdir: ${real}\n`, 'utf8')

    const result = ensureWorkspaceExclude(workspace)

    assert.equal(result.state, 'added')
    assert.match(readFileSync(join(real, 'info', 'exclude'), 'utf8'), /\.level-memory\//)
  })

  test('`commondir` 存在时用公共目录（linked worktree 的真实布局）', () => {
    const common = join(base, 'common', '.git')
    mkdirSync(join(common, 'info'), { recursive: true })
    const worktreeGitDir = join(common, 'worktrees', 'wt1')
    mkdirSync(worktreeGitDir, { recursive: true })
    writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8')

    const workspace = join(base, 'wt2')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8')

    assert.equal(ensureWorkspaceExclude(workspace).state, 'added')
    assert.match(
      readFileSync(join(common, 'info', 'exclude'), 'utf8'),
      /\.level-memory\//,
      'info/exclude lives in the common dir for linked worktrees',
    )
  })
})

describe('prepareDocsWorkspace：建目录 + README', () => {
  test('第一次建目录与 README', () => {
    const workspace = makeWorkspace({ git: true })
    const root = join(workspace, DOCS_DIR_NAME)
    const result = prepareDocsWorkspace({ root, workspace })

    assert.equal(result.created, true)
    assert.equal(result.readmeWritten, true)
    assert.equal(existsSync(join(root, 'README.md')), true)
    assert.equal(result.exclude.state, 'added')
  })

  test('第二次不覆盖 README（用户可能改过）', () => {
    const workspace = makeWorkspace({ git: true })
    const root = join(workspace, DOCS_DIR_NAME)
    prepareDocsWorkspace({ root, workspace })
    writeFileSync(join(root, 'README.md'), '我自己改的说明\n', 'utf8')

    const again = prepareDocsWorkspace({ root, workspace })
    assert.equal(again.created, false)
    assert.equal(again.readmeWritten, false)
    assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), '我自己改的说明\n')
  })

  test('README 回答了用户会问的四件事', () => {
    const text = renderWorkspaceReadme({ workspace: '/proj', now: '2026-10-28T00:00:00.000Z' })
    assert.match(text, /这是什么/)
    assert.match(text, /我能改吗/)
    assert.match(text, /git status/, 'must explain why it is invisible to git status')
    assert.match(text, /info\/exclude/, 'must name the mechanism')
    assert.match(text, /删了会怎样/)
    assert.match(text, /不会.*丢|不会\*\*丢/, 'must say memories survive')
  })
})

describe('MemoryService 接线', () => {
  test('有工作区时文档落在 `<workspace>/.level-memory`，stats 报 workspace', () => {
    const workspace = makeWorkspace({ git: true })
    const home = join(base, 'home')
    const service = new MemoryService({ home, workspace, now: () => '2026-10-28T00:00:00.000Z' })
    try {
      service.createDoc({ title: '构建约定', body: '## 构建\n\n用 pnpm。' })
      const stats = /** @type {any} */ (service.stats())

      assert.equal(stats.docsRoot.source, 'workspace')
      assert.match(stats.docsRoot.root, /\.level-memory$/)
      assert.equal(stats.docsRoot.state, 'ok')
      assert.equal(stats.docsRoot.exclude, 'added')
      assert.equal(existsSync(join(workspace, DOCS_DIR_NAME, 'README.md')), true)
    } finally {
      service.close()
    }
  })

  test('没有工作区时回退，且 stats 明确说用了回退', () => {
    const home = join(base, 'home2')
    const service = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
    try {
      const stats = /** @type {any} */ (service.stats())
      assert.equal(stats.docsRoot.source, 'home-fallback')
      assert.equal(stats.docsRoot.state, 'not-initialised', 'lazy: nothing happens until the first document write')

      service.createDoc({ title: 'x', body: '正文' })
      const after = /** @type {any} */ (service.stats())
      assert.equal(after.docsRoot.state, 'ok')
      assert.equal(after.docsRoot.exclude, 'no-git-repo')
    } finally {
      service.close()
    }
  })

  test('**打开服务不会**在用户工作区里凭空建目录（副作用要克制）', () => {
    const workspace = makeWorkspace({ git: false })
    const service = new MemoryService({ home: join(base, 'home3'), workspace })
    try {
      service.write({ body: '一条记忆', kind: 'fact', scope: 'global', bypassGate: true })
      service.stats()
      assert.equal(
        existsSync(join(workspace, DOCS_DIR_NAME)),
        false,
        'writing a memory must not create the docs directory',
      )
    } finally {
      service.close()
    }
  })

  test('**注入的时钟传到文档层**（曾因赋值顺序丢失）', () => {
    const FIXED = '2026-10-28T00:00:00.000Z'
    const clock = () => FIXED
    const service = new MemoryService({ home: join(base, 'home4'), now: clock })
    try {
      assert.equal(service.docs.now, clock, 'DocStore must receive the injected clock, not fall back to Date')
      assert.equal(service.docs.now(), FIXED)
    } finally {
      service.close()
    }
  })
})

describe('延迟定型：工作区是后到的', () => {
  test('构造后再 `setWorkspace` 仍能生效（只要还没写过文档）', () => {
    const workspace = makeWorkspace({ git: true })
    const service = new MemoryService({ home: join(base, 'h-late'), now: () => '2026-10-28T00:00:00.000Z' })
    try {
      // 构造时没有工作区 → 此刻读数是回退。
      assert.equal(/** @type {any} */ (service.stats()).docsRoot.source, 'home-fallback')

      // 第一条事件带来了工作区。
      const applied = service.setWorkspace(workspace)
      assert.equal(applied.applied, true)
      assert.match(applied.root, /\.level-memory$/)
      assert.equal(/** @type {any} */ (service.stats()).docsRoot.source, 'workspace')

      // 文档真的落在工作区里。
      service.createDoc({ title: '迟到的工作区', body: '正文' })
      assert.equal(existsSync(join(workspace, DOCS_DIR_NAME, 'README.md')), true)
    } finally {
      service.close()
    }
  })

  test('**getter 形式**的 workspace 在定型时取值', () => {
    const workspace = makeWorkspace({ git: false })
    let current = ''
    const service = new MemoryService({
      home: join(base, 'h-getter'),
      workspace: () => current,
      now: () => '2026-10-28T00:00:00.000Z',
    })
    try {
      assert.equal(/** @type {any} */ (service.stats()).docsRoot.source, 'home-fallback')
      current = workspace
      service.createDoc({ title: 'getter', body: '正文' })
      assert.equal(/** @type {any} */ (service.stats()).docsRoot.source, 'workspace')
      assert.equal(existsSync(join(workspace, DOCS_DIR_NAME)), true)
    } finally {
      service.close()
    }
  })

  test('定型之后换工作区不会把文档搬走（搬家是 move 的事，不是副作用）', () => {
    const first = makeWorkspace({ git: false })
    const service = new MemoryService({ home: join(base, 'h-frozen'), workspace: first, now: () => '2026-10-28T00:00:00.000Z' })
    try {
      service.createDoc({ title: '钉住', body: '正文' })
      const other = join(base, 'other-ws')
      mkdirSync(other, { recursive: true })

      const applied = service.setWorkspace(other)
      assert.equal(applied.applied, false, 'after freezing, the workspace change must not move the docs root')
      assert.match(applied.root, new RegExp(`${DOCS_DIR_NAME.replace('.', '\\.')}$`))
      assert.equal(/** @type {any} */ (service.stats()).docsRoot.root, applied.root)
      assert.equal(existsSync(join(other, DOCS_DIR_NAME)), false, 'the other workspace must stay untouched')
    } finally {
      service.close()
    }
  })

  test('显式 docsRoot 不因工作区变化而改', () => {
    const explicit = join(base, 'explicit-docs')
    const workspace = makeWorkspace({ git: false })
    const service = new MemoryService({
      home: join(base, 'h-explicit'),
      docsRoot: explicit,
      workspace,
      now: () => '2026-10-28T00:00:00.000Z',
    })
    try {
      service.createDoc({ title: '显式', body: '正文' })
      assert.equal(/** @type {any} */ (service.stats()).docsRoot.source, 'explicit')
      assert.equal(existsSync(join(explicit, 'README.md')), true)
      assert.equal(existsSync(join(workspace, DOCS_DIR_NAME)), false)
    } finally {
      service.close()
    }
  })
})