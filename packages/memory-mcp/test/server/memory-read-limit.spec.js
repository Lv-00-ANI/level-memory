/**
 * 两个前端的"读一条记忆"工具的体积上限（P1-4）。
 *
 * ## 要钉住什么
 *
 * 工具**真的**用了 `sliceUtf8`，而不是只把函数写好了没人调。
 * （本项目有过这个形态：函数全绿、系统是死的。）
 *
 * 三条断言：
 * 1. 超长正文被截断，且 `truncated: true`
 * 2. `body_bytes` 是**全文**字节数，不是截断后的
 * 3. 按 `next_offset` 续读能拿到剩下的内容
 *
 * @module test/server/memory-read-limit.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../../src/core-module.js'
import { buildTools } from '../../src/server/tools.js'

const core = await resolveCoreModule()

/** 造服务与工具表。 */
function setup() {
  if ('error' in core) throw new Error(`memory-core unavailable: ${core.error}`)
  const home = mkdtempSync(join(tmpdir(), 'dsh-mcp-read-'))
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

/** 造一条长记忆（中文，每字 3 字节）。 */
async function writeLong(context, chars = 3000) {
  const body = `长记忆：${'中'.repeat(chars)}`
  const result = await context.tool('memory_write').handler({
    content: body,
    kind: 'fact',
    facets: ['domain:test'],
  })
  if (result.stored !== true) throw new Error(`write rejected: ${JSON.stringify(result)}`)
  return { memoryId: result.memory_id, body }
}

describe('memory_read：默认 4KB 上限', () => {
  test('超长正文被截断，且如实报告（truncated / body_bytes）', async () => {
    const context = setup()
    try {
      const { memoryId, body } = await writeLong(context)
      const record = await context.tool('memory_read').handler({ memory_id: memoryId })

      assert.equal(record.truncated, true, '超长必须标截断——不能让模型以为看到了全部')
      assert.equal(typeof record.body_bytes, 'number')
      assert.equal(record.body_bytes, Buffer.byteLength(body, 'utf8'), 'body_bytes 必须是全文字节数')
      assert.ok(
        Buffer.byteLength(record.body, 'utf8') <= 4096,
        `返回正文不能超过 4096 字节，实际 ${Buffer.byteLength(record.body, 'utf8')}`,
      )
      assert.ok(record.body.length > 0)
      assert.equal(typeof record.next_offset, 'number')
    } finally {
      context.cleanup()
    }
  })

  test('按 next_offset 续读能拿到剩下的内容，拼起来等于原文', async () => {
    const context = setup()
    try {
      const { memoryId, body } = await writeLong(context)
      const read = context.tool('memory_read')

      let offset = 0
      let assembled = ''
      for (let round = 0; round < 40; round += 1) {
        const record = await read.handler({ memory_id: memoryId, offset })
        assembled += record.body
        if (record.next_offset === undefined) break
        assert.ok(record.next_offset > offset, 'next_offset 必须推进')
        offset = record.next_offset
      }

      assert.equal(assembled, body, '逐窗口拼起来必须等于原文')
    } finally {
      context.cleanup()
    }
  })

  test('短正文不截断，且不带 next_offset', async () => {
    const context = setup()
    try {
      const result = await context.tool('memory_write').handler({
        content: '构建一律使用 pnpm',
        kind: 'fact',
        facets: ['domain:build'],
      })
      const record = await context.tool('memory_read').handler({ memory_id: result.memory_id })
      assert.equal(record.truncated, false)
      assert.equal(record.next_offset, undefined, '没截断就不该给续读 offset')
      assert.equal(record.body, '构建一律使用 pnpm')
    } finally {
      context.cleanup()
    }
  })

  test('max_bytes 可以调小（用于探路）', async () => {
    const context = setup()
    try {
      const { memoryId } = await writeLong(context)
      const record = await context.tool('memory_read').handler({ memory_id: memoryId, max_bytes: 64 })
      assert.ok(Buffer.byteLength(record.body, 'utf8') <= 64)
      assert.equal(record.truncated, true)
    } finally {
      context.cleanup()
    }
  })

  test('max_bytes 有硬上限（防止"读一条记忆"变成"导数据"）', async () => {
    const context = setup()
    try {
      const { memoryId, body } = await writeLong(context, 40000)
      const record = await context.tool('memory_read').handler({ memory_id: memoryId, max_bytes: 10_000_000 })
      assert.ok(
        Buffer.byteLength(record.body, 'utf8') <= 65536,
        `必须被硬上限截住，实际 ${Buffer.byteLength(record.body, 'utf8')}`,
      )
      assert.equal(record.body_bytes, Buffer.byteLength(body, 'utf8'))
    } finally {
      context.cleanup()
    }
  })

  test('schema 里声明了 offset 与 max_bytes（否则模型传了会被拒）', () => {
    const context = setup()
    try {
      const tool = context.tool('memory_read')
      assert.ok('offset' in tool.inputSchema.properties)
      assert.ok('max_bytes' in tool.inputSchema.properties)
      assert.equal(tool.inputSchema.properties.offset.type, 'integer')
    } finally {
      context.cleanup()
    }
  })
})
