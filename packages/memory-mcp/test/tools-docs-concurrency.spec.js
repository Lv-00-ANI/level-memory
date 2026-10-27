/**
 * 文档修改工具的并发校验（P1-3，MCP 侧）。
 *
 * 这一层要证明的是「`expected_version` 从工具参数一路传到 store」，
 * 而不是重复测 store 的校验逻辑（那在
 * `memory-core/test/contract/docs-concurrency.spec.js`）。
 *
 * 之所以要单独测：工具层有过一次"参数声明了但 handler 没接"的形态
 * （见 `test/server/tools.spec.js` 里那条"声明-使用对账"的旁证）。
 * 声明在 schema 里不等于真的传下去了。
 *
 * @module test/tools-docs-concurrency.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../src/core-module.js'
import { buildTools } from '../src/server/tools.js'

const core = await resolveCoreModule()

/** 造一个带临时目录的服务与工具表。 */
function setup() {
  if ('error' in core) throw new Error(`memory-core unavailable: ${core.error}`)
  const home = mkdtempSync(join(tmpdir(), 'dsh-mcp-conc-'))
  const service = new core.module.MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
  service.open()
  const built = buildTools(service, {
    instructionsHash: 'x',
    resolveSession: () => undefined,
    bindSession: () => {},
    capacity: () => ({
      systemPromptSegment: false,
      runtimeContext: false,
      usage: false,
      historyRewrite: false,
      replaceInPlace: false,
    }),
  })
  const tools = new Map(built.map((tool) => [tool.name, tool]))
  return {
    core: core.module,
    service,
    tool(name) {
      const found = tools.get(name)
      if (found === undefined) throw new Error(`no tool ${name}`)
      return found
    },
    cleanup() {
      service.close()
      try {
        rmSync(home, { recursive: true, force: true })
      } catch {
        // Windows 上句柄可能还没释放。
      }
    },
  }
}

describe('memory_doc_append 的 expected_version', () => {
  test('schema 里声明了 expected_version（否则模型传了也会被 additionalProperties 拒）', () => {
    const context = setup()
    try {
      const tool = context.tool('memory_doc_append')
      assert.ok('expected_version' in tool.inputSchema.properties)
      assert.equal(tool.inputSchema.properties.expected_version.type, 'integer')
    } finally {
      context.cleanup()
    }
  })

  test('版本不符 → 工具抛 E_VERSION_CONFLICT（不是静默覆盖）', async () => {
    const context = setup()
    try {
      const created = await context.tool('memory_docs').handler({ action: 'create', title: '并发约定', body: '初稿' })
      // 另一个写者先改。
      await context.tool('memory_doc_append').handler({ doc_id: created.doc_id, text: '别人的追加' })

      await assert.rejects(
        () =>
          context.tool('memory_doc_append').handler({
            doc_id: created.doc_id,
            text: '我的追加',
            expected_version: 1,
          }),
        (error) => /** @type {any} */ (error).code === 'E_VERSION_CONFLICT',
      )

      // 别人那份还在，我这份没进去。
      const doc = await context.tool('memory_docs').handler({ action: 'read', doc_id: created.doc_id })
      assert.ok(doc.body.includes('别人的追加'))
      assert.ok(!doc.body.includes('我的追加'), '冲突时不能写入')
    } finally {
      context.cleanup()
    }
  })

  test('版本正确 → 正常写入并推版本', async () => {
    const context = setup()
    try {
      const created = await context.tool('memory_docs').handler({ action: 'create', title: '正常路径', body: '初稿' })
      const appended = await context.tool('memory_doc_append').handler({
        doc_id: created.doc_id,
        text: '我的追加',
        expected_version: 1,
      })
      assert.equal(appended.version, 2)
    } finally {
      context.cleanup()
    }
  })

  test('不传 expected_version 时仍然能用（默认走 store 内部的版本校验）', async () => {
    const context = setup()
    try {
      const created = await context.tool('memory_docs').handler({ action: 'create', title: '默认路径', body: '初稿' })
      const appended = await context.tool('memory_doc_append').handler({ doc_id: created.doc_id, text: '追加' })
      assert.equal(appended.version, 2)
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_doc_annotate / memory_doc_supersede 的 expected_version', () => {
  test('annotate 声明并传递 expected_version', async () => {
    const context = setup()
    try {
      const tool = context.tool('memory_doc_annotate')
      assert.ok('expected_version' in tool.inputSchema.properties)

      const created = await context.tool('memory_docs').handler({ action: 'create', title: '标注并发', body: '第一段\n\n## 小节\n\n小节内容' })
      await context.tool('memory_doc_append').handler({ doc_id: created.doc_id, text: '第二段' })

      await assert.rejects(
        () =>
          tool.handler({ doc_id: created.doc_id, note: '注意', path: ['小节'], expected_version: 1 }),
        (error) => /** @type {any} */ (error).code === 'E_VERSION_CONFLICT',
      )
    } finally {
      context.cleanup()
    }
  })

  test('supersede 声明并传递 expected_version', async () => {
    const context = setup()
    try {
      const tool = context.tool('memory_doc_supersede')
      assert.ok('expected_version' in tool.inputSchema.properties)

      const created = await context.tool('memory_docs').handler({ action: 'create', title: '取代并发', body: '旧说法\n\n## 小节\n\n小节旧说法' })
      await context.tool('memory_doc_append').handler({ doc_id: created.doc_id, text: '补充' })

      await assert.rejects(
        () =>
          tool.handler({
            doc_id: created.doc_id,
            replacement: '新说法',
            path: ['小节'],
            expected_version: 1,
          }),
        (error) => /** @type {any} */ (error).code === 'E_VERSION_CONFLICT',
      )
    } finally {
      context.cleanup()
    }
  })
})

describe('expected_version 的输入校验', () => {
  test('小数被拒（INVALID_REQUEST，而不是伪装成并发冲突）', async () => {
    const context = setup()
    try {
      const created = await context.tool('memory_docs').handler({ action: 'create', title: '小数版本', body: 'x' })
      await assert.rejects(
        () => context.tool('memory_doc_append').handler({ doc_id: created.doc_id, text: 'y', expected_version: 1.5 }),
        (error) => /** @type {any} */ (error).code === 'E_INVALID_REQUEST',
      )
    } finally {
      context.cleanup()
    }
  })
})
