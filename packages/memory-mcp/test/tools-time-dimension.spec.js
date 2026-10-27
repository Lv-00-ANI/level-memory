/**
 * 时间维度从 MCP 工具一路传到存储（U-P2-08）。
 *
 * core 的行为由 `memory-core/test/contract/time-dimension.spec.js` 覆盖；
 * 这里只钉住**工具层真的把参数传下去了** —— 声明在 schema 里不等于传到了
 * handler，这个项目已经吃过一次这个亏（`expected_version` 那轮）。
 *
 * @module test/tools-time-dimension.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../src/core-module.js'
import { buildTools } from '../src/server/tools.js'

const core = await resolveCoreModule()

/** 造服务与工具表。 */
function setup() {
  if ('error' in core) throw new Error(`memory-core unavailable: ${core.error}`)
  const home = mkdtempSync(join(tmpdir(), 'dsh-mcp-time-'))
  const service = new core.module.MemoryService({ home, now: () => '2026-10-27T12:00:00.000Z' })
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

describe('memory_write 的 valid_from / valid_until', () => {
  test('schema 里声明了（否则 additionalProperties: false 会拒绝）', () => {
    const context = setup()
    try {
      const tool = context.tool('memory_write')
      assert.ok('valid_from' in tool.inputSchema.properties)
      assert.ok('valid_until' in tool.inputSchema.properties)
      assert.equal(tool.inputSchema.properties.valid_from.type, 'string')
    } finally {
      context.cleanup()
    }
  })

  test('传下去并落库，memory_read 读得回', async () => {
    const context = setup()
    try {
      const written = await context.tool('memory_write').handler({
        content: '构建一律使用 pnpm',
        kind: 'fact',
        valid_from: '2020-03-15',
        valid_until: '2026-09-30',
      })
      assert.equal(written.stored, true)

      const record = await context.tool('memory_read').handler({ memory_id: written.memory_id })
      assert.equal(record.valid_from, '2020-03-15')
      assert.equal(record.valid_until, '2026-09-30')
      assert.equal(record.believed_at, '2026-10-27T12:00:00.000Z')
    } finally {
      context.cleanup()
    }
  })

  test('不传时不出现（"未声明"不是"永久有效"）', async () => {
    const context = setup()
    try {
      const written = await context.tool('memory_write').handler({
        content: '另一条记忆',
        kind: 'fact',
      })
      const record = await context.tool('memory_read').handler({ memory_id: written.memory_id })
      assert.equal('valid_from' in record, false)
      assert.equal('valid_until' in record, false)
    } finally {
      context.cleanup()
    }
  })

  test('非法顺序由 core 拒绝（工具层不重复校验）', async () => {
    const context = setup()
    try {
      await assert.rejects(
        () =>
          context.tool('memory_write').handler({
            content: '顺序颠倒的记忆',
            kind: 'fact',
            valid_from: '2026-09-01',
            valid_until: '2026-01-01',
          }),
        (error) => /must not be earlier than/.test(String(/** @type {any} */ (error).message)),
      )
    } finally {
      context.cleanup()
    }
  })
})
