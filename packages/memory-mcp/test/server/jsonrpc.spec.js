/**
 * MCP 协议层测试 —— 钉住"什么算协议错误、什么算业务错误"。
 *
 * 这条边界是 MCP 服务最容易做错的地方：
 * 把业务失败当协议错误，模型就看不到原因；把协议错误当业务结果，
 * 客户端就无法正确处理连接状态。
 *
 * @module test/server/jsonrpc.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_PROTOCOL_VERSION,
  McpServer,
  PROTOCOL_VERSIONS,
  RPC_ERRORS,
  JsonRpcError,
  errorResponse,
  isRecord,
  resultResponse,
  runStdioServer,
} from '../../src/server/jsonrpc.js'

/** 造一个最小服务端（工具行为可注入）。 */
function makeServer(overrides = {}) {
  return new McpServer({
    serverName: 'test',
    version: '0.0.1',
    instructions: '## 约定',
    tools: overrides.tools ?? [
      {
        name: 'echo',
        description: 'echo back',
        inputSchema: { type: 'object', properties: {} },
        handler: async (args) => ({ echoed: args.value }),
      },
      {
        name: 'boom',
        description: 'always fails',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => {
          const error = new Error('business failure')
          error.code = 'E_NOT_FOUND'
          throw error
        },
      },
    ],
    resources: [{ uri: 'memory://stats', name: 'stats', mimeType: 'application/json', description: 'x' }],
    readResource: (uri) => {
      if (uri === 'memory://stats') return { uri, mimeType: 'application/json', text: '{}' }
      throw new Error(`unknown resource: ${uri}`)
    },
  })
}

// ══════════════════════════════════════════════════════════════════
// 响应构造
// ══════════════════════════════════════════════════════════════════

describe('响应构造', () => {
  test('成功响应形状', () => {
    assert.deepEqual(resultResponse(1, { ok: true }), { jsonrpc: '2.0', id: 1, result: { ok: true } })
  })

  test('错误响应形状', () => {
    const response = errorResponse(2, -32601, 'nope')
    assert.equal(response.jsonrpc, '2.0')
    assert.equal(/** @type {any} */ (response.error).code, -32601)
    assert.equal('data' in /** @type {any} */ (response.error), false)
  })

  test('data 存在时才带上', () => {
    const response = errorResponse(3, -32602, 'bad', { hint: 'x' })
    assert.deepEqual(/** @type {any} */ (response.error).data, { hint: 'x' })
  })

  test('isRecord 排除数组与 null', () => {
    assert.equal(isRecord({}), true)
    assert.equal(isRecord([]), false)
    assert.equal(isRecord(null), false)
    assert.equal(isRecord('x'), false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 版本协商
// ══════════════════════════════════════════════════════════════════

describe('initialize：版本协商', () => {
  test('协商到客户端请求且受支持的版本', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    assert.equal(/** @type {any} */ (response).result.protocolVersion, '2025-06-18')
  })

  test('不支持的版本回落到最新（而不是拒绝）', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
    assert.equal(/** @type {any} */ (response).result.protocolVersion, DEFAULT_PROTOCOL_VERSION)
  })

  test('不传版本时用默认', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal(/** @type {any} */ (response).result.protocolVersion, DEFAULT_PROTOCOL_VERSION)
  })

  test('返回 serverInfo 与 instructions', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    const result = /** @type {any} */ (response).result
    assert.equal(result.serverInfo.name, 'test')
    assert.equal(result.instructions, '## 约定')
    assert.ok(result.capabilities.tools !== undefined)
  })

  test('协议版本表按新到旧排列', () => {
    assert.equal(PROTOCOL_VERSIONS[0], DEFAULT_PROTOCOL_VERSION)
    assert.ok(PROTOCOL_VERSIONS.length >= 2)
  })
})

// ══════════════════════════════════════════════════════════════════
// 错误边界（核心）
// ══════════════════════════════════════════════════════════════════

describe('错误边界：业务错误 vs 协议错误', () => {
  test('业务失败变成 isError 结果，不是 JSON-RPC 错误', async () => {
    const server = makeServer()
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'boom', arguments: {} },
    })
    const result = /** @type {any} */ (response).result
    assert.equal(result.isError, true, 'the model must be able to read a business failure')
    assert.equal(/** @type {any} */ (response).error, undefined, 'it must not be a protocol error')
    assert.equal(JSON.parse(result.content[0].text).code, 'E_NOT_FOUND')
  })

  test('未知方法返回协议错误', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'nope', params: {} })
    assert.equal(/** @type {any} */ (response).error.code, RPC_ERRORS.METHOD_NOT_FOUND)
  })

  test('未知工具返回协议错误（不是业务错误）', async () => {
    const server = makeServer()
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    })
    assert.equal(/** @type {any} */ (response).error.code, RPC_ERRORS.INVALID_PARAMS)
  })

  test('非对象请求返回 invalid request', async () => {
    const server = makeServer()
    const response = await server.handle('not an object')
    assert.equal(/** @type {any} */ (response).error.code, RPC_ERRORS.INVALID_REQUEST)
  })

  test('缺 method 返回 invalid request', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1 })
    assert.equal(/** @type {any} */ (response).error.code, RPC_ERRORS.INVALID_REQUEST)
  })

  test('未预期异常不把堆栈回给客户端', async () => {
    const server = new McpServer({
      serverName: 't',
      version: '0',
      instructions: '',
      tools: [
        {
          name: 'crash',
          description: '',
          inputSchema: {},
          handler: async () => {
            throw new Error('internal detail with C:\\secret\\path')
          },
        },
      ],
      resources: [],
      readResource: () => {
        throw new Error('x')
      },
    })
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crash' } })
    // 工具内的异常走 isError 路径，但 content 里只有 message，没有 stack。
    const text = /** @type {any} */ (response).result.content[0].text
    assert.equal(text.includes('at '), false, 'no stack frames may leak to the client')
  })
})

// ══════════════════════════════════════════════════════════════════
// 通知
// ══════════════════════════════════════════════════════════════════

describe('通知：不应答', () => {
  test('已知通知返回 null', async () => {
    const server = makeServer()
    assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), null)
  })

  test('未知通知也返回 null（通知永远不应答）', async () => {
    const server = makeServer()
    assert.equal(await server.handle({ jsonrpc: '2.0', method: 'no/such', params: {} }), null)
  })
})

// ══════════════════════════════════════════════════════════════════
// 工具与资源
// ══════════════════════════════════════════════════════════════════

describe('tools 与 resources', () => {
  test('tools/list 只暴露 name/description/inputSchema', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const tool = /** @type {any} */ (response).result.tools[0]
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name'])
  })

  test('工具表在构造后冻结（ADR-04）', () => {
    const server = makeServer()
    assert.equal(Object.isFrozen(server.tools), true)
  })

  test('tools/call 成功返回 structuredContent', async () => {
    const server = makeServer()
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { value: 'hi' } },
    })
    const result = /** @type {any} */ (response).result
    assert.deepEqual(result.structuredContent, { echoed: 'hi' })
    assert.equal(result.isError, false)
  })

  test('resources/list 返回清单', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'resources/list', params: {} })
    assert.equal(/** @type {any} */ (response).result.resources.length, 1)
  })

  test('resources/read 返回内容', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'memory://stats' } })
    assert.equal(/** @type {any} */ (response).result.contents[0].text, '{}')
  })

  test('未知资源返回协议错误', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'memory://nope' } })
    assert.equal(/** @type {any} */ (response).error.code, RPC_ERRORS.INVALID_PARAMS)
  })

  test('prompts/list 返回空（我们不用 prompts 能力）', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'prompts/list', params: {} })
    assert.deepEqual(/** @type {any} */ (response).result.prompts, [])
  })

  test('ping 有回应', async () => {
    const server = makeServer()
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    assert.deepEqual(/** @type {any} */ (response).result, {})
  })
})

// ══════════════════════════════════════════════════════════════════
// stdio 分帧
// ══════════════════════════════════════════════════════════════════

describe('runStdioServer：分帧与污染防护', () => {
  /** 用内存流跑一次。 */
  async function runWith(lines) {
    const server = makeServer()
    /** @type {string[]} */
    const out = []
    /** @type {string[]} */
    const diag = []
    const result = await runStdioServer(server, {
      input: (async function* () {
        for (const line of lines) yield line
      })(),
      output: { write: (chunk) => out.push(chunk) },
      diagnostic: (chunk) => diag.push(chunk),
    })
    return { result, out, diag }
  }

  test('一行一条消息、一行一条响应', async () => {
    const { out } = await runWith([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }),
    ])
    assert.equal(out.length, 2)
    for (const chunk of out) {
      assert.equal(chunk.endsWith('\n'), true)
      assert.doesNotThrow(() => JSON.parse(chunk.trim()))
    }
  })

  test('空行被忽略', async () => {
    const { out } = await runWith(['', '   ', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })])
    assert.equal(out.length, 1)
  })

  test('坏 JSON 返回 parse error 但不中断', async () => {
    const { out, result } = await runWith(['{not json', JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })])
    assert.equal(out.length, 2)
    assert.equal(JSON.parse(out[0].trim()).error.code, RPC_ERRORS.PARSE)
    assert.equal(result.errors, 1)
  })

  test('批量请求返回一个数组', async () => {
    const { out } = await runWith([
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ]),
    ])
    assert.equal(out.length, 1)
    const parsed = JSON.parse(out[0].trim())
    assert.equal(Array.isArray(parsed), true)
    assert.equal(parsed.length, 2)
  })

  test('通知不出现在输出里（stdout 只走响应）', async () => {
    const { out } = await runWith([JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })])
    assert.equal(out.length, 0)
  })

  test('诊断信息只进 diagnostic 流，不进 stdout', async () => {
    const { out, diag } = await runWith([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })])
    assert.equal(diag.length > 0, true, 'diagnostics must go somewhere')
    for (const chunk of out) {
      assert.equal(chunk.includes('[memory-mcp]'), false, 'stdout must carry protocol messages only')
    }
  })
})
