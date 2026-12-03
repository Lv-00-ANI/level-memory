/**
 * 文档层测试 —— 钉住"结构上不可能删除"这个核心承诺。
 *
 * 用户的要求是「仅增量，防止模型删除重要记忆」。
 * 这里的做法不是"让模型自觉"，而是**只给它三种只增不减的操作**。
 * 所以测试里最重要的部分是：**没有任何一条路径能让文档变短**。
 *
 * @module test/contract/docs.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DOC_OPERATIONS,
  DocStore,
  appendToSection,
  docIdFromTitle,
  parseDocText,
  renderDocText,
} from '../../src/docs/store.js'
import { createAnchor, hashPassage, resolveAnchor, splitPassages, validateAnchor } from '../../src/docs/anchor.js'

/** @type {string} */
let root
/** @type {DocStore} */
let store

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mc-docs-'))
  store = new DocStore({ root, now: () => '2026-10-27T00:00:00.000Z' })
})

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

/** 造一份文档。 */
function makeDoc(body = '## 包管理\n\n构建一律使用 pnpm。') {
  return store.create({ title: '构建约定', body })
}

// ══════════════════════════════════════════════════════════════════
// 核心承诺：只增不减
// ══════════════════════════════════════════════════════════════════

describe('操作集合是封闭的', () => {
  test('只有四种操作（`retract` 于 U-DOC-03 加入）', () => {
    // `retract` 与 `delete` 的区别是这个集合的核心：
    // `retract` 从**当前正文**移除并留墓碑（可 checkout 恢复），
    // `delete` 会真的让内容消失 —— 后者永远不在这里。
    assert.deepEqual([...DOC_OPERATIONS], ['append', 'annotate', 'supersede', 'retract'])
  })

  test('**没有 delete**', () => {
    assert.equal(DOC_OPERATIONS.includes('delete'), false)
  })

  test('**没有 replace**（整段替换可能改掉重要内容）', () => {
    assert.equal(DOC_OPERATIONS.includes('replace'), false)
  })

  test('未知操作被拒绝', () => {
    const doc = makeDoc()
    assert.throws(
      () => store.mutate({ doc_id: doc.doc_id, operation: 'delete', payload: {} }),
      /unsupported document operation/,
    )
    assert.throws(
      () => store.mutate({ doc_id: doc.doc_id, operation: 'replace', payload: { text: 'x' } }),
      /unsupported document operation/,
    )
  })
})

describe('三种操作都只会让文档变长', () => {
  test('append 变长', () => {
    const doc = makeDoc()
    const before = store.read(doc.doc_id).body.length
    store.mutate({
      doc_id: doc.doc_id,
      operation: 'append',
      payload: { path: ['包管理'], text: '版本必须锁在 pnpm-lock.yaml。' },
    })
    const after = store.read(doc.doc_id).body
    assert.ok(after.length > before, 'append must lengthen the document')
    assert.ok(after.includes('pnpm-lock.yaml'))
    // 原文仍在。
    assert.ok(after.includes('构建一律使用 pnpm。'))
  })

  test('annotate 变长且原文不动', () => {
    const doc = makeDoc()
    const original = '构建一律使用 pnpm。'
    const before = store.read(doc.doc_id).body.length
    store.mutate({
      doc_id: doc.doc_id,
      operation: 'annotate',
      payload: { path: ['包管理'], note: '这条在 2026-10 的评审里确认过' },
      actor: 'model',
    })
    const after = store.read(doc.doc_id).body
    assert.ok(after.length > before)
    assert.ok(after.includes(original), 'the annotated text must survive verbatim')
    assert.ok(after.includes('这条在 2026-10 的评审里确认过'))
  })

  test('supersede 变长且原文保留', () => {
    const doc = makeDoc()
    const original = '构建一律使用 pnpm。'
    const before = store.read(doc.doc_id).body.length
    store.mutate({
      doc_id: doc.doc_id,
      operation: 'supersede',
      payload: { path: ['包管理'], replacement: '改用 bun 作为包管理器（2026-11 起）。' },
      actor: 'model',
    })
    const after = store.read(doc.doc_id).body
    assert.ok(after.length > before)
    assert.ok(after.includes(original), 'the superseded text must be kept for traceability')
    assert.ok(after.includes('已被取代'))
    assert.ok(after.includes('bun'))
  })

  test('连续十次操作后，最初的每一句都还在', () => {
    const doc = makeDoc('## 包管理\n\n构建一律使用 pnpm。\n\n## 测试\n\n测试框架是 vitest。')
    const mustSurvive = ['构建一律使用 pnpm。', '测试框架是 vitest。']
    for (let index = 0; index < 10; index += 1) {
      store.mutate({
        doc_id: doc.doc_id,
        operation: 'append',
        payload: { text: `第 ${index} 次追加的说明。` },
      })
    }
    const body = store.read(doc.doc_id).body
    for (const sentence of mustSurvive) {
      assert.ok(body.includes(sentence), `"${sentence}" must survive ten mutations`)
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 版本
// ══════════════════════════════════════════════════════════════════

describe('版本与历史', () => {
  test('每次修改版本 +1', () => {
    const doc = makeDoc()
    assert.equal(doc.version, 1)
    const result = store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { text: '补充一句。' } })
    assert.equal(result.version, 2)
  })

  test('旧版本文件被保留', () => {
    const doc = makeDoc()
    store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { text: '补充一句。' } })
    assert.ok(existsSync(join(root, `${doc.doc_id}.v1.md`)), 'the previous version must be kept on disk')
  })

  test('同一标题的第二次创建被拒绝', () => {
    makeDoc()
    assert.throws(() => makeDoc(), /already exists/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 锚点
// ══════════════════════════════════════════════════════════════════

describe('锚点：内容哈希而不是行号', () => {
  test('哈希对排版差异不敏感', () => {
    assert.equal(hashPassage('构建用 pnpm'), hashPassage('  构建用   pnpm  '))
    assert.equal(hashPassage('a\r\nb'), hashPassage('a\nb'))
  })

  test('哈希对内容差异敏感', () => {
    assert.notEqual(hashPassage('构建用 pnpm'), hashPassage('构建用 npm'))
  })

  test('章节切分带路径', () => {
    const passages = splitPassages('# 标题\n\n## 包管理\n\n构建用 pnpm。\n\n### 版本\n\n锁定版本。')
    assert.equal(passages.length, 2)
    assert.deepEqual(passages[0].path, ['包管理'])
    assert.deepEqual(passages[1].path, ['包管理', '版本'])
  })

  test('精确命中返回 exact', () => {
    const doc = makeDoc()
    const loaded = store.read(doc.doc_id)
    const passage = loaded.passages[0]
    const anchor = createAnchor({ doc: doc.doc_id, path: passage.path, text: passage.text, line: passage.line })
    assert.equal(store.resolve(anchor).state, 'exact')
  })

  test('**内容被取代返回 superseded 而不是 missing**', () => {
    const doc = makeDoc()
    const loaded = store.read(doc.doc_id)
    // 三部分形态之后，`passages` 里**前几段是文件头**（内容简介 / 文档关系 /
    // 编辑历史）。所以这里按路径挑出正文段落，而不是拿 `passages[0]` ——
    // 后者现在是「内容简介」，与本节要测的「包管理」无关。
    const passage = loaded.passages.find((entry) => entry.path.at(-1) === '包管理')
    assert.ok(passage !== undefined, 'the body section must be among the passages')
    const anchor = createAnchor({ doc: doc.doc_id, path: passage.path, text: passage.text, line: passage.line })

    // 改掉这一节的内容。
    store.mutate({
      doc_id: doc.doc_id,
      operation: 'supersede',
      payload: { path: ['包管理'], replacement: '现在用 bun 了。' },
    })

    const resolved = store.resolve(anchor)
    // 被取代的段落原文保留（结构上不可能删除），所以它不"漂移"、
    // 而是进入更精确的 superseded 状态。
    assert.equal(resolved.state, 'superseded', 'a superseded section must be flagged')
    assert.ok(resolved.passage !== undefined)
  })

  test('章节整个没了也不静默——返回 drifted 或 missing，绝不是 exact', () => {
    const anchor = { doc: 'doc_missing', path: ['不存在的章节'], hash: '0123456789abcdef', line: 1 }
    const resolved = store.resolve(anchor)
    assert.notEqual(resolved.state, 'exact')
    assert.equal(resolved.state, 'missing')
  })

  test('validateAnchor 拒绝不完整锚点', () => {
    assert.deepEqual(validateAnchor({ doc: 'd', path: [], hash: '0123456789abcdef' }), [])
    assert.ok(validateAnchor({}).length > 0)
    assert.ok(validateAnchor({ doc: 'd', path: [], hash: 'short' }).length > 0)
  })
})

describe('splitPassages 与 resolveAnchor 的独立性', () => {
  test('没有标题的文档全文是一段', () => {
    const passages = splitPassages('只有一段正文，没有任何标题。')
    assert.equal(passages.length, 1)
    assert.deepEqual(passages[0].path, [])
  })

  test('空文档没有段落', () => {
    assert.deepEqual(splitPassages(''), [])
  })

  test('标题被改名时按哈希找到（漂移）', () => {
    const passages = splitPassages('## 旧标题\n\n这一段内容不变。')
    const anchor = createAnchor({ doc: 'd', path: ['旧标题'], text: '这一段内容不变。' })
    const renamed = splitPassages('## 新标题\n\n这一段内容不变。')
    const resolved = resolveAnchor(anchor, renamed)
    assert.equal(resolved.state, 'drifted', 'a renamed heading must still be found by content hash')
  })
})

// ══════════════════════════════════════════════════════════════════
// 文本格式
// ══════════════════════════════════════════════════════════════════

describe('文档文本格式', () => {
  test('元信息往返', () => {
    const text = renderDocText({ doc_id: 'd1', title: '标题', version: 2 }, '# 标题\n\n正文\n')
    const { meta, body } = parseDocText(text)
    assert.equal(meta.title, '标题')
    assert.equal(meta.version, '2')
    assert.ok(body.includes('正文'))
  })

  test('没有元信息的文本被当作纯正文', () => {
    const { meta, body } = parseDocText('# 只有正文\n')
    assert.deepEqual(meta, {})
    assert.ok(body.includes('只有正文'))
  })

  test('docIdFromTitle 稳定且可读', () => {
    assert.equal(docIdFromTitle('构建约定'), docIdFromTitle('构建约定'))
    assert.match(docIdFromTitle('构建约定'), /^doc_[0-9a-f]{16}$/)
    assert.notEqual(docIdFromTitle('构建约定'), docIdFromTitle('测试约定'))
  })

  test('appendToSection 找不到章节时报错（不静默落到文末）', () => {
    assert.throws(() => appendToSection('## 甲\n\n内容', ['不存在'], '新内容'), /no section with path/)
  })
})
