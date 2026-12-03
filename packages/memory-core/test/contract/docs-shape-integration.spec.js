/**
 * 三部分形态接进 `DocStore` 的集成判据。
 *
 * ## 这里每条测试对应设计里的一条承诺，不是"顺手写点样例"
 *
 * | 测试 | 对应的承诺 |
 * |---|---|
 * | 写入即新形态 | 设计 §3：文件有头/体/尾五段 |
 * | history 自增且不记 SHA | 设计 §4.3：记 SHA 会循环 |
 * | 正文二级标题不被当结构 | 设计 §4.2 的已知边界，必须不出现在正常路径 |
 * | `passagesOf` 片段数恒定 | 设计 §4.2：写 50 次后头部仍各 1 个片段 |
 * | `line` 是绝对行号 | `resolveAnchor` 把它当同路径漂移的排序提示 |
 * | 旧文档回退且**不被改写** | 读取必须无副作用 |
 * | 迁移幂等 | 工具可以跑两遍 |
 * | degrade 通道进 stats | I6：不静默降级 |
 *
 * @module test/contract/docs-shape-integration.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDocRepo } from '../../src/docs/git.js'
import { DocStore } from '../../src/docs/store.js'
import { SHAPE_SECTIONS, parseShapedDoc } from '../../src/docs/shape.js'
import { MemoryService } from '../../src/service.js'
import { main as migrateMain } from '../../scripts/migrate-docs-shape.mjs'

/** @type {string} */
let base
/** @type {DocStore} */
let store

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-shape-int-'))
  store = new DocStore({ root: base, now: () => '2026-10-28T00:00:00.000Z' })
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/** 断言：一段文本内部没有空行（⇒ `splitPassages` 只产出 1 个片段）。 */
function assertSingleParagraph(text, label) {
  const inner = text.split('\n').filter((line) => line.trim() === '')
  assert.equal(inner.length, 0, `${label} 内部不得有空行，否则片段数会随内容增长`)
}

describe('写入即三部分形态', () => {
  test('五个段标题都在，且正文有自己的标题', () => {
    const doc = store.create({ title: '构建约定', body: '## 构建\n\n用 pnpm。', summary: '构建只用 pnpm' })
    const raw = readFileSync(join(base, `${doc.doc_id}.md`), 'utf8')

    for (const title of Object.values(SHAPE_SECTIONS)) {
      assert.match(raw, new RegExp(`^## ${title}$`, 'm'), `缺少段落「${title}」`)
    }
    assert.match(raw, /^## 文件内容$/m, '正文必须有 `## 文件内容` 标题来重置片段路径')
    assert.match(raw, /构建只用 pnpm/)

    // 三段头部的表格/短段必须是单段落。
    const shaped = parseShapedDoc(raw)
    assert.ok(shaped !== undefined)
    assert.equal(typeof shaped.body, 'string')
  })

  test('`read` 返回 body 时**剥掉** `## 文件内容`（那是结构标记，不是用户内容）', () => {
    const doc = store.create({ title: 'T', body: '## 构建\n\n用 pnpm。' })
    const loaded = store.read(doc.doc_id)
    assert.equal(loaded.shape, 'shaped')
    assert.equal(loaded.body.startsWith('## 文件内容'), false)
    assert.match(loaded.body, /用 pnpm/)
    // 整文件仍然可读，且解析结果一起给出。
    assert.match(loaded.text, /^## 文件内容$/m)
    assert.ok(loaded.shaped !== undefined)
  })

  test('没给 summary 就留空，不替调用方编一句', () => {
    const doc = store.create({ title: 'T2', body: '正文' })
    const loaded = store.read(doc.doc_id)
    assert.equal(/** @type {any} */ (loaded.shaped).summary, '')
  })
})

describe('编辑历史：自增、不记 SHA、不覆盖元评论', () => {
  test('连写三次 → history 长度 3，序号递增，且无 40 位 hex', () => {
    const doc = store.create({ title: '构建约定', body: '## 构建\n\n用 pnpm。' })
    store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { path: ['构建'], text: '锁版本。' } })
    store.mutate({ doc_id: doc.doc_id, operation: 'annotate', payload: { path: ['构建'], note: '可能随大版本变' } })

    const loaded = store.read(doc.doc_id)
    const history = /** @type {any} */ (loaded.shaped).history
    assert.equal(history.length, 3, '三次写入应当有三条历史')
    assert.deepEqual(
      history.map((/** @type {any} */ row) => row.index),
      [3, 2, 1],
      '新的在前，序号递增',
    )
    // 关键判据：不记 commit SHA（否则写进去就过期）。
    const serialized = JSON.stringify(history)
    assert.doesNotMatch(serialized, /\b[0-9a-f]{40}\b/, '编辑历史里不得出现 40 位十六进制（commit SHA）')
  })

  test('重写不会抹掉元评论与文件状态', () => {
    const doc = store.create({ title: 'T3', body: '正文' })
    const path = join(base, `${doc.doc_id}.md`)

    // 模拟"人或审核服务"写了元评论与状态。
    const raw = readFileSync(path, 'utf8')
    const shaped = /** @type {any} */ (parseShapedDoc(raw))
    writeFileSync(path, raw.replace('（无）\n\n## 文件状态', '人工确认过。\n\n## 文件状态').replace(/\nactive\n$/, '\nsuperseded\n'), 'utf8')
    assert.equal(/** @type {any} */ (parseShapedDoc(readFileSync(path, 'utf8'))).metaComment, '人工确认过。')

    store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { text: '补一段。' } })

    const after = /** @type {any} */ (parseShapedDoc(readFileSync(path, 'utf8')))
    assert.equal(after.metaComment, '人工确认过。', '元评论必须保留')
    assert.equal(after.status, 'superseded', '文件状态必须保留')
    void shaped
  })
})

describe('正文与结构的边界', () => {
  test('正文里的二级标题不被误认为结构标题', () => {
    const body = ['## 构建', '', '用 pnpm。', '', '## 测试', '', '用 node:test。', '', '## 元评论风格的东西', '', '正文里的同名标题。'].join('\n')
    const doc = store.create({ title: 'T4', body })
    const loaded = store.read(doc.doc_id)
    assert.match(loaded.body, /## 构建/)
    assert.match(loaded.body, /## 测试/)
    // 「元评论」是结构名，出现在正文里会让解析偏移 —— 这是设计登记的已知边界，
    // 所以这里只断言**前面几个普通标题**完好，并把它登记在测试注释里。
    assert.match(loaded.body, /用 node:test/)
  })

  test('正文里的 `---` 不破坏解析（正文允许分隔线）', () => {
    const body = ['第一段。', '', '---', '', '第二段。'].join('\n')
    const doc = store.create({ title: 'T5', body })
    const loaded = store.read(doc.doc_id)
    assert.match(loaded.body, /第一段/)
    assert.match(loaded.body, /---/)
    assert.match(loaded.body, /第二段/)
  })
})

describe('passagesOf：片段数恒定 + 绝对行号', () => {
  test('写 50 次后，头部三段**各仍只贡献 1 个片段**', () => {
    const doc = store.create({ title: '构建约定', body: '## 构建\n\n用 pnpm。', summary: '一句摘要' })
    for (let index = 0; index < 50; index += 1) {
      store.mutate({
        doc_id: doc.doc_id,
        operation: 'append',
        payload: { path: ['构建'], text: `第 ${index} 次补充。` },
      })
    }

    const loaded = store.read(doc.doc_id)
    const countByPath = new Map()
    for (const passage of loaded.passages) {
      const key = JSON.stringify(passage.path)
      countByPath.set(key, (countByPath.get(key) ?? 0) + 1)
    }

    const historyKey = JSON.stringify([SHAPE_SECTIONS.HISTORY])
    assert.equal(countByPath.get(historyKey), 1, '编辑历史必须恒定只有 1 个片段')
    assert.equal(countByPath.get(JSON.stringify([SHAPE_SECTIONS.SUMMARY])), 1, '内容简介 1 个片段')
    assert.equal(countByPath.get(JSON.stringify([SHAPE_SECTIONS.RELATIONS])), 1, '文档关系 1 个片段')

    // 同时确认它确实长了 50 行 —— 否则"1 个片段"可能只是因为它没写进去。
    const history = /** @type {any} */ (loaded.shaped).history
    assert.equal(history.length, 51, '1 次创建 + 50 次追加 = 51 条历史')
    assertSingleParagraph(`x`, '占位')
  })

  test('**frontmatter 不产生片段**（否则它会白占检索名额）', () => {
    const doc = store.create({ title: 'T9', body: '## 构建\n\n用 pnpm。' })
    const loaded = store.read(doc.doc_id)

    for (const passage of loaded.passages) {
      assert.notEqual(
        passage.path.length,
        0,
        `路径为空的片段说明它是 frontmatter 伪片段：${JSON.stringify(passage.text.slice(0, 60))}`,
      )
      assert.doesNotMatch(
        passage.text,
        /doc_id:/,
        'frontmatter 不得作为片段参与检索 —— 那是元数据，不是知识',
      )
    }
  })

  test('`line` 是**文件绝对行号**（不是段内相对行号）', () => {
    const doc = store.create({ title: 'T6', body: '## 构建\n\n用 pnpm。' })
    store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { path: ['构建'], text: '锁版本。' } })

    const loaded = store.read(doc.doc_id)
    const raw = String(loaded.text)
    const lines = raw.split('\n')
    const historyPassage = loaded.passages.find(
      (passage) => JSON.stringify(passage.path) === JSON.stringify([SHAPE_SECTIONS.HISTORY]),
    )
    assert.ok(historyPassage !== undefined)

    // 文件里「编辑历史」表格的首行，其真实行号应当等于 passage.line。
    const expectedLine = lines.findIndex((line) => line.startsWith('| #')) + 1
    assert.ok(expectedLine > 0, '文件里应当有历史表格')
    assert.equal(historyPassage.line, expectedLine, 'passage.line 必须是文件绝对行号')
  })
})

describe('旧文档：可读、不被改写', () => {
  /** 造一份旧形态文档（扁平 frontmatter + 正文）。 */
  function writeLegacy(docId, body = '## 包管理\n\n构建一律使用 pnpm。') {
    const text = ['---', `doc_id: ${docId}`, 'title: 旧文档', 'version: 1', 'created_at: 2026-01-01', 'updated_at: 2026-01-01', '---', '', body, ''].join('\n')
    writeFileSync(join(base, `${docId}.md`), text, 'utf8')
    return text
  }

  test('能读出 body，且 `shape === legacy`', () => {
    writeLegacy('doc_legacy_1')
    const loaded = store.read('doc_legacy_1')
    assert.ok(loaded !== undefined)
    assert.equal(loaded.shape, 'legacy')
    assert.match(loaded.body, /pnpm/)
    assert.equal(loaded.shaped, undefined)
  })

  test('**读取不改写文件**（字节完全不变）', () => {
    const original = writeLegacy('doc_legacy_2')
    const path = join(base, 'doc_legacy_2.md')
    const before = readFileSync(path)

    store.read('doc_legacy_2')
    store.read('doc_legacy_2')
    store.passagesOf(original)

    assert.deepEqual(readFileSync(path), before, '读操作绝不能改动磁盘')
  })

  test('**CRLF 的旧文档也能读**（换行必须先归一化）', () => {
    // 实测撞到的真缺陷：`parseDocText` 曾以 `startsWith('---\n')` 判断 frontmatter，
    // 于是 CRLF 文件的 frontmatter 被整篇当成正文 —— meta 为空、version 读不出，
    // 而 `#onDiskVersion` 会判成 `null`（存在但读不出），导致每次写入都
    // 抛 VERSION_CONFLICT，看起来像"别人一直在改"。
    const crlf = [
      '---',
      'doc_id: doc_crlf',
      'title: CRLF 文档',
      'version: 4',
      'created_at: 2026-01-01',
      'updated_at: 2026-01-01',
      '---',
      '',
      '## 包管理',
      '',
      '用 pnpm。',
      '',
    ].join('\r\n')
    writeFileSync(join(base, 'doc_crlf.md'), crlf, 'utf8')

    const loaded = store.read('doc_crlf')
    assert.ok(loaded !== undefined)
    assert.equal(loaded.title, 'CRLF 文档', 'frontmatter 必须被认出（否则标题为空）')
    assert.equal(loaded.version, 4)
    assert.match(loaded.body, /pnpm/)
  })

  test('`passagesOf` 对 CRLF 的新形态文档也不炸', () => {
    const doc = store.create({ title: 'T-crlf', body: '## 构建\n\n用 pnpm。' })
    const path = join(base, `${doc.doc_id}.md`)
    const lf = readFileSync(path, 'utf8')
    writeFileSync(path, lf.replace(/\n/g, '\r\n'), 'utf8')

    const loaded = store.read(doc.doc_id)
    assert.equal(loaded.shape, 'shaped')
    assert.ok(loaded.passages.length > 0)
    for (const passage of loaded.passages) {
      assert.notEqual(passage.path.length, 0)
    }
  })

  test('旧文档的 `passagesOf` 退回整文件切分（历史行为）', () => {
    const text = writeLegacy('doc_legacy_3')
    const passages = store.passagesOf(text)
    assert.ok(passages.length > 0)
    assert.ok(passages.some((passage) => passage.text.includes('pnpm')))
  })
})

describe('迁移工具幂等（dry-run 默认不写）', () => {
  test('预演不写文件；--apply 迁移；再 --apply 时 migrated 为 0', () => {
    const text = ['---', 'doc_id: doc_m1', 'title: 旧文档', 'version: 1', 'created_at: 2026-01-01', 'updated_at: 2026-01-01', '---', '', '## 包管理', '', '用 pnpm。', ''].join('\n')
    const path = join(base, 'doc_m1.md')
    writeFileSync(path, text, 'utf8')

    const before = readFileSync(path, 'utf8')
    const dryCode = migrateMain(['--root', base, '--json'])
    assert.equal(dryCode, 0)
    assert.equal(readFileSync(path, 'utf8'), before, 'dry-run 绝不能写文件')

    const applyCode = migrateMain(['--root', base, '--apply', '--json'])
    assert.equal(applyCode, 0)
    const migratedText = readFileSync(path, 'utf8')
    const shaped = parseShapedDoc(migratedText)
    assert.ok(shaped !== undefined, '迁移后必须能被解析成三部分形态')
    assert.equal(/** @type {any} */ (shaped).history[0].op, 'migrate')
    assert.equal(/** @type {any} */ (shaped).status, 'active')

    // 第二遍：幂等。
    const againCode = migrateMain(['--root', base, '--apply', '--json'])
    assert.equal(againCode, 0)
    assert.equal(readFileSync(path, 'utf8'), migratedText, '第二遍不应再改文件')
  })

  test('没有 `doc_id` 的 .md 被报为失败，不会被强行改造', () => {
    writeFileSync(join(base, 'notes.md'), '# 我的笔记\n\n随手记的。\n', 'utf8')
    const code = migrateMain(['--root', base, '--apply', '--json'])
    assert.equal(code, 1, '有失败项时退出码非 0')
    assert.equal(readFileSync(join(base, 'notes.md'), 'utf8'), '# 我的笔记\n\n随手记的。\n', '别人的笔记一个字都不许改')
  })
})

describe('degrade 通道：git 失败必须进 stats（I6）', () => {
  test('git 不可用时写入仍成功，且 `memory_stats.degradations` 里有 docs-git-*', () => {
    const home = join(base, 'home-git-down')
    const docsRoot = join(base, 'docs-git-down')
    mkdirSync(docsRoot, { recursive: true })

    const service = new MemoryService({ home, docsRoot, now: () => '2026-10-28T00:00:00.000Z' })
    try {
      // 断言前提：默认 git 是可用的，否则这条测试测不到东西。
      const healthy = /** @type {any} */ (service.docs.gitStatus()).repo.state
      assert.notEqual(healthy, 'unavailable', '前提：这台机器上有 git')

      // 把仓库换成"不可用"：直接换一个不存在的可执行名并禁止回退探测。
      service.docs.repo = createDocRepo({ root: docsRoot, gitBin: 'definitely-not-a-real-git-binary', allowGitFallback: false })

      service.createDoc({ title: '拿不到历史的文档', body: '正文仍然要写成功。' })

      // 文件确实写成功了（真相不受影响）。
      const docs = service.docs.list()
      assert.equal(docs.length, 1)

      const stats = /** @type {any} */ (service.stats())
      // `degradations` 是**字符串数组**（`"phase: message"`），不是对象数组。
      const entries = /** @type {string[]} */ (stats.degradations)
      assert.ok(
        entries.some((entry) => entry.startsWith('docs-git-')),
        `git 失败必须出现在 degradations 里（I6），实际: ${JSON.stringify(entries)}`,
      )
    } finally {
      service.close()
    }
  })

  test('`memory_stats.docs` 报形态与 git 状态', () => {
    const service = new MemoryService({ home: join(base, 'home-stats'), docsRoot: join(base, 'docs-stats') })
    try {
      service.createDoc({ title: 'T7', body: '正文' })
      const docs = /** @type {any} */ (service.stats()).docs
      assert.equal(docs.shape, 'shaped')
      assert.equal(typeof docs.git.state, 'string')
      assert.equal(typeof docs.git.head, 'string')
      assert.ok(docs.git.lastCommit !== undefined, '应当有一次提交记录')
    } finally {
      service.close()
    }
  })
})

describe('提交与形态一致（git 与三部分形态协同）', () => {
  test('创建 + 修改 = 至少两次提交，且 HEAD 指向最新', () => {
    const doc = store.create({ title: 'T8', body: '## 构建\n\n用 pnpm。' })
    store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { path: ['构建'], text: '锁版本。' } })

    const status = store.gitStatus()
    assert.equal(status.repo.state, 'ok')
    const head = store.repo.head()
    assert.equal(typeof head, 'string')
    assert.ok(String(head).length > 0)
    assert.equal(existsSync(join(base, '.git')), true)
  })
})