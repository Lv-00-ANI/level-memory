/**
 * MCP 文档工具测试。
 *
 * 这些工具是**主动路径**：模型需要细节时翻文档。
 *
 * 重点钉住：
 * 1. 只有三种修改操作，`delete` / `replace` 必须被拒；
 * 2. 三种操作都**不会让文档变短**（原文永远保留）；
 * 3. 来源解析如实报告状态，不把 `superseded` 说成 `exact`。
 *
 * @module test/tools-docs.spec
 */

import { test, describe, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildTools } from '../src/server/tools.js'
import { resolveCoreModule } from '../src/core-module.js'

/** @type {any} */
let CoreModule

before(async () => {
  const resolved = await resolveCoreModule()
  assert.ok(!('error' in resolved), `memory-core must resolve: ${resolved.error ?? ''}`)
  CoreModule = resolved.module
})

/** @type {string} */
let home
/** @type {any} */
let service
/** @type {Map<string, any>} */
let tools

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mcp-tools-docs-'))
  service = new CoreModule.MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
  service.open()
  const built = buildTools(service, {
    instructionsHash: 'x',
    resolveSession: () => undefined,
    bindSession: () => {},
    capacity: () => ({ systemPromptSegment: false, runtimeContext: false, usage: false, historyRewrite: false, replaceInPlace: false }),
  })
  tools = new Map(built.map((tool) => [tool.name, tool]))
})

afterEach(() => {
  service.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

/**
 * 调一个工具。
 *
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @returns {Promise<any>}
 */
async function call(name, args) {
  const tool = tools.get(name)
  assert.ok(tool !== undefined, `tool ${name} must exist`)
  return tool.handler(args)
}

describe('文档工具已注册', () => {
  test('五个文档工具都在', () => {
    for (const name of ['memory_docs', 'memory_doc_append', 'memory_doc_annotate', 'memory_doc_supersede', 'memory_doc_source']) {
      assert.ok(tools.has(name), `${name} must be registered`)
    }
  })

  test('工具总数是 19', () => {
    assert.equal(tools.size, 19)
  })
})

describe('memory_docs：创建 / 列表 / 读取', () => {
  test('创建并读回', async () => {
    const created = await call('memory_docs', { action: 'create', title: '构建约定', body: '## 包管理\n\n构建用 pnpm。' })
    assert.match(created.doc_id, /^doc_[0-9a-f]{16}$/)

    const read = await call('memory_docs', { action: 'read', doc_id: created.doc_id })
    assert.ok(read.body.includes('构建用 pnpm'))
  })

  test('列表包含新建的文档', async () => {
    const created = await call('memory_docs', { action: 'create', title: '测试约定' })
    const list = await call('memory_docs', { action: 'list' })
    assert.ok(list.documents.some((doc) => doc.doc_id === created.doc_id))
  })

  test('读不存在的文档报错', async () => {
    await assert.rejects(() => call('memory_docs', { action: 'read', doc_id: 'doc_nope' }))
  })
})

describe('三种修改操作都不会让文档变短', () => {
  /** 造一份文档并返回 id。 */
  async function seed() {
    const created = await call('memory_docs', {
      action: 'create',
      title: '构建约定',
      body: '## 包管理\n\n构建一律使用 pnpm。',
    })
    return created.doc_id
  }

  test('append 变长且原文保留', async () => {
    const docId = await seed()
    const before = (await call('memory_docs', { action: 'read', doc_id: docId })).body
    await call('memory_doc_append', { doc_id: docId, text: '版本锁在 lockfile。', path: ['包管理'] })
    const after = (await call('memory_docs', { action: 'read', doc_id: docId })).body
    assert.ok(after.length > before.length)
    assert.ok(after.includes('构建一律使用 pnpm。'))
  })

  test('annotate 变长且原文一字不改', async () => {
    const docId = await seed()
    await call('memory_doc_annotate', { doc_id: docId, path: ['包管理'], note: '评审确认过' })
    const body = (await call('memory_docs', { action: 'read', doc_id: docId })).body
    assert.ok(body.includes('构建一律使用 pnpm。'), 'the annotated text must survive verbatim')
    assert.ok(body.includes('评审确认过'))
  })

  test('supersede 变长且旧内容仍在', async () => {
    const docId = await seed()
    await call('memory_doc_supersede', { doc_id: docId, path: ['包管理'], replacement: '改用 bun。' })
    const body = (await call('memory_docs', { action: 'read', doc_id: docId })).body
    assert.ok(body.includes('构建一律使用 pnpm。'), 'the superseded text must be kept')
    assert.ok(body.includes('已被取代'))
    assert.ok(body.includes('改用 bun'))
  })

  test('delete 被拒', async () => {
    const docId = await seed()
    await assert.rejects(() => call('memory_docs', { action: 'delete', doc_id: docId }))
  })

  test('replace 被拒（没有这个 action）', async () => {
    const docId = await seed()
    await assert.rejects(() => call('memory_docs', { action: 'replace', doc_id: docId }))
  })

  test('连续十次 append 后，最初的内容仍在', async () => {
    const docId = await seed()
    for (let index = 0; index < 10; index += 1) {
      await call('memory_doc_append', { doc_id: docId, text: `第 ${index} 次补充。` })
    }
    const body = (await call('memory_docs', { action: 'read', doc_id: docId })).body
    assert.ok(body.includes('构建一律使用 pnpm。'))
  })
})

describe('memory_doc_source：来源解析如实报告状态', () => {
  test('没有来源的记忆返回 none', async () => {
    const written = service.write({ body: '用户偏好简洁回答不要客套', kind: 'preference', scope: 'global', bypassGate: true }, { turn: 1 })
    const result = await call('memory_doc_source', { memory_id: written.memory_id })
    assert.equal(result.state, 'none')
  })

  test('精确来源返回 exact', async () => {
    const created = await call('memory_docs', {
      action: 'create',
      title: '构建约定',
      body: '## 包管理\n\n构建一律使用 pnpm。',
    })
    const written = service.write(
      {
        body: '包管理：pnpm',
        kind: 'fact',
        facets: ['domain:build'],
        scope: 'global',
        source_doc: created.doc_id,
        bypassGate: true,
      },
      { turn: 1 },
    )
    const result = await call('memory_doc_source', { memory_id: written.memory_id })
    assert.equal(result.state, 'exact')
    assert.equal(result.doc_id, created.doc_id)
  })

  test('**被取代的来源返回 superseded，不是 exact**', async () => {
    const created = await call('memory_docs', {
      action: 'create',
      title: '构建约定',
      body: '## 包管理\n\n构建一律使用 pnpm。',
    })
    // 先拿到精确锚点。
    const loaded = service.readDoc(created.doc_id)
    const passage = loaded.body.includes('构建一律使用 pnpm') ? { path: ['包管理'], text: '构建一律使用 pnpm。' } : undefined
    assert.ok(passage !== undefined)
    const anchor = CoreModule.createAnchor({ doc: created.doc_id, path: passage.path, text: passage.text })
    const written = service.write(
      {
        body: '包管理：pnpm',
        kind: 'fact',
        facets: ['domain:build'],
        scope: 'global',
        source_doc: created.doc_id,
        source_anchor: anchor,
        bypassGate: true,
      },
      { turn: 1 },
    )
    assert.equal((await call('memory_doc_source', { memory_id: written.memory_id })).state, 'exact')

    await call('memory_doc_supersede', { doc_id: created.doc_id, path: ['包管理'], replacement: '改用 bun。' })

    const after = await call('memory_doc_source', { memory_id: written.memory_id })
    assert.equal(after.state, 'superseded', 'a superseded passage must not be reported as exact')
  })

  test('按 doc_id 列出索引该文档的记忆', async () => {
    const created = await call('memory_docs', { action: 'create', title: '构建约定', body: '## 包管理\n\n构建用 pnpm。' })
    service.write(
      { body: '包管理：pnpm', kind: 'fact', facets: ['domain:build'], scope: 'global', source_doc: created.doc_id, bypassGate: true },
      { turn: 1 },
    )
    const result = await call('memory_doc_source', { doc_id: created.doc_id })
    assert.equal(result.memories.length, 1)
    assert.match(String(result.memories[0].anchor_state), /exact|superseded|drifted|missing/)
  })
})
