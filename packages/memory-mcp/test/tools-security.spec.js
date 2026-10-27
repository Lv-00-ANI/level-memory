/**
 * 文档工具与安全性的交叉验证：MCP 路径也必须脱敏。
 *
 * 这份文件回应外部安全报告的核心关切：
 *
 * > 走 DSH 插件安全，走 MCP 前端或直连后端就不安全。
 *
 * 修法是把脱敏收进 `memory-core`，于是 MCP 前端（它只调 service）
 * 自动获得保护。这里用真实的 MCP 工具调用来证明这一点。
 *
 * @module test/tools-security.spec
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
/** @type {string} */
let home
/** @type {any} */
let service
/** @type {Map<string, any>} */
let tools

before(async () => {
  const resolved = await resolveCoreModule()
  assert.ok(!('error' in resolved), `memory-core must resolve: ${resolved.error ?? ''}`)
  CoreModule = resolved.module
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mcp-sec-'))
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

describe('MCP 写入路径：脱敏生效（报告的核心缺陷）', () => {
  test('**句子里的密钥走 MCP 也被过滤**', async () => {
    // 报告实测：修复前这条会原样落盘，且检索能原样取回。
    const written = await call('memory_write', {
      content: '我的 OpenAI 密钥是 sk-AAAAAAAAAAAAAAAAAAAAAAAA，请记下来方便以后调试用。',
      kind: 'fact',
      scope: 'global',
    })
    assert.equal(written.decision, "accept")

    const read = await call('memory_read', { memory_id: written.memory_id })
    assert.equal(JSON.stringify(read).includes('sk-AAAA'), false, 'the credential must not come back through MCP')
    assert.ok(JSON.stringify(read).includes('调试'), 'the useful part must survive')
  })

  test('PEM 私钥走 MCP 整条拒绝', async () => {
    const written = await call('memory_write', {
      content: '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----',
      kind: 'fact',
      scope: 'global',
    })
    assert.equal(written.decision, "drop")
    assert.equal(written.memory_id ?? null, null)
  })

  test('检索结果里也没有原文', async () => {
    await call('memory_write', {
      content: '密钥是 sk-AAAAAAAAAAAAAAAAAAAAAAAA 这条关于部署调试',
      kind: 'fact',
      scope: 'global',
    })
    const found = await call('memory_search', { query: '部署 调试' })
    assert.equal(JSON.stringify(found).includes('sk-AAAA'), false)
  })
})

describe('MCP 文档写入路径：同样脱敏', () => {
  test('文档 append 里的密钥被过滤', async () => {
    const created = await call('memory_docs', { action: 'create', title: '部署说明', body: '## 配置\n\n初始内容。' })
    await call('memory_doc_append', {
      doc_id: created.doc_id,
      text: '部署用这个 key：sk-AAAAAAAAAAAAAAAAAAAAAAAA，注意保密。',
    })
    const read = await call('memory_docs', { action: 'read', doc_id: created.doc_id })
    assert.equal(String(read.body).includes('sk-AAAA'), false, 'document writes must be redacted too')
  })
})
