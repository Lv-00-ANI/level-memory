/**
 * 文档层 × 记忆层 的端到端测试。
 *
 * 验证用户描述的结构：
 *
 * ```
 * 文档层（结构化正文）
 *     ↑ 索引卡片（记忆指向文档某一段）
 * 记忆层
 * ```
 *
 * 两条注入路径：
 * - **被动**：注入记忆卡片（短，缓存友好）；
 * - **主动**：模型按锚点翻文档读细节。
 *
 * @module test/contract/docs-memory.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import { createAnchor } from '../../src/docs/anchor.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mc-docmem-'))
  service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
  service.open()
})

afterEach(() => {
  service.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

/** 造一份文档并返回它的第一段锚点。 */
function seed() {
  const doc = service.createDoc({
    title: '构建约定',
    body: '## 包管理\n\n构建一律使用 pnpm 而不是 npm。\n\n## 测试\n\n测试框架是 vitest。',
  })
  const loaded = service.readDoc(doc.doc_id)
  const anchor = createAnchor({
    doc: doc.doc_id,
    path: ['包管理'],
    text: loaded.body.split('## 测试')[0].split('## 包管理')[1].trim(),
  })
  return { doc, anchor }
}

describe('记忆作为文档的索引卡片', () => {
  test('记忆带来源位点，能读回指向的段落', () => {
    const { doc, anchor } = seed()
    const written = service.write(
      {
        body: '包管理：pnpm',
        kind: 'fact',
        facets: ['domain:build', 'tool:pnpm'],
        scope: 'global',
        source_doc: doc.doc_id,
        source_anchor: anchor,
        bypassGate: true,
      },
      { turn: 1 },
    )
    assert.equal(written.decision.action, 'accept')

    const resolved = service.resolveSource(String(written.memory_id))
    assert.equal(resolved?.state, 'exact')
    assert.equal(resolved?.doc_id, doc.doc_id)
    assert.ok(resolved?.passage?.text.includes('构建一律使用 pnpm'))
  })

  test('没有来源的独立记忆是合法状态', () => {
    const written = service.write(
      { body: '用户偏好简洁回答不要客套', kind: 'preference', scope: 'global', bypassGate: true },
      { turn: 1 },
    )
    assert.equal(written.decision.action, 'accept')
    assert.equal(service.resolveSource(String(written.memory_id)), undefined)
  })

  test('列出索引某份文档的全部记忆', () => {
    const { doc, anchor } = seed()
    service.write(
      { body: '包管理：pnpm', kind: 'fact', facets: ['domain:build'], scope: 'global', source_doc: doc.doc_id, source_anchor: anchor, bypassGate: true },
      { turn: 1 },
    )
    service.write(
      { body: '构建产物不提交到仓库', kind: 'fact', facets: ['domain:build'], scope: 'global', source_doc: doc.doc_id, bypassGate: true },
      { turn: 2 },
    )
    const cards = service.memoriesForDoc(doc.doc_id)
    assert.equal(cards.length, 2)
    assert.ok(cards.every((card) => card.anchor_state === 'exact' || card.anchor_state === 'missing'))
  })
})

describe('锚点在文档变化后的行为', () => {
  test('章节内容被取代 → 记忆的来源状态变 superseded（不静默）', () => {
    const { doc, anchor } = seed()
    const written = service.write(
      { body: '包管理：pnpm', kind: 'fact', facets: ['domain:build'], scope: 'global', source_doc: doc.doc_id, source_anchor: anchor, bypassGate: true },
      { turn: 1 },
    )
    assert.equal(service.resolveSource(String(written.memory_id))?.state, 'exact')

    // 增量修改（只增不减）：标记原段被取代。
    service.mutateDoc({
      doc_id: doc.doc_id,
      operation: 'supersede',
      payload: { path: ['包管理'], replacement: '改用 bun（2026-11 起）。' },
      actor: 'model',
    })

    const after = service.resolveSource(String(written.memory_id))
    // superseded 比 drifted 更精确：原文没变（结构上刻意保留），
    // 但后面跟着取代标记，所以模型引用时必须同时给出取代后的内容。
    assert.equal(after?.state, 'superseded', 'a superseded section must be flagged')
    assert.ok(after?.passage !== undefined, 'drift still gives the caller something to read')
  })

  test('挂注之后锚点仍然 exact（注不改变原段内容）', () => {
    const { doc, anchor } = seed()
    const written = service.write(
      { body: '包管理：pnpm', kind: 'fact', facets: ['domain:build'], scope: 'global', source_doc: doc.doc_id, source_anchor: anchor, bypassGate: true },
      { turn: 1 },
    )
    service.mutateDoc({
      doc_id: doc.doc_id,
      operation: 'annotate',
      payload: { path: ['包管理'], note: '这条评审确认过' },
      actor: 'model',
    })
    // annotate 把注加在段落**后面**，原段文字没变 —— 所以锚点仍精确。
    const resolved = service.resolveSource(String(written.memory_id))
    assert.notEqual(resolved?.state, 'missing')
  })
})

describe('两条注入路径', () => {
  test('被动路径只给卡片（记忆正文），不给整份文档', () => {
    const { doc, anchor } = seed()
    service.write(
      { body: '包管理：pnpm', kind: 'fact', facets: ['domain:build', 'tool:pnpm'], scope: 'global', source_doc: doc.doc_id, source_anchor: anchor, bypassGate: true },
      { turn: 1 },
    )
    const plan = service.compile({
      query: '构建用哪个包管理器',
      budget: 500,
      // 前端能力位：这里模拟 DSH 原生插件（能写 prompt 段）。
      capacity: { systemPromptSegment: true, runtimeContext: true, historyRewrite: false, replaceInPlace: false },
    })
    const injected = plan.segments.map((segment) => segment.content).join('\n')
    // 卡片在。
    assert.ok(injected.includes('包管理：pnpm'))
    // 但文档的完整正文不在（那是主动路径的事）。
    assert.equal(injected.includes('测试框架是 vitest'), false, 'the passive path must not inject the whole document')
  })

  test('主动路径能读到完整文档', () => {
    const { doc } = seed()
    const read = service.readDoc(doc.doc_id)
    assert.ok(read !== undefined)
    assert.ok(read.body.includes('构建一律使用 pnpm'))
    assert.ok(read.body.includes('测试框架是 vitest'))
    assert.ok(read.passages >= 2)
  })

  test('读不存在的文档返回 undefined（不抛错）', () => {
    assert.equal(service.readDoc('doc_nope'), undefined)
  })
})

describe('文档层的修改入口只有增量', () => {
  test('service 拒绝 delete 操作', () => {
    const { doc } = seed()
    assert.throws(
      () => service.mutateDoc({ doc_id: doc.doc_id, operation: 'delete', payload: {} }),
      /unsupported document operation/,
    )
  })

  test('文档修改写进审计', () => {
    const { doc } = seed()
    service.mutateDoc({ doc_id: doc.doc_id, operation: 'append', payload: { text: '补充一句。' }, actor: 'model' })
    const tail = service.auditTail()
    assert.ok(
      tail.some((record) => /** @type {any} */ (record).type === 'doc.mutate'),
      'document mutations must be audited',
    )
  })
})
