/**
 * `streamable-http` 传输（U-CAP-01）。
 *
 * ## 为什么要有它
 *
 * stdio 把服务生命周期绑在客户端子进程上：开两个窗口 = 两个进程 + 两份
 * sqlite + 两套内存，写入还得靠文件锁去抢。记忆是**共享状态**，那不合适。
 *
 * HTTP 下服务是**一个常驻进程**，客户端只是连上来。
 *
 * ## 测试怎么跑
 *
 * 真起一个 `node:http` 服务（端口 0 让系统分配），然后用 `fetch` 打它。
 * 不 mock 传输层 —— 那样测的是 mock 而不是实现。
 *
 * ## 这里钉住的四件事
 *
 * | 判据 | 为什么重要 |
 * |---|---|
 * | `initialize` / `tools/list` / `tools/call` 走通 | 协议闭环 |
 * | 通知回 `202` 无正文 | MCP 规定；回 200 + `null` 会让客户端困惑 |
 * | 非回环地址必须给 token | 否则记忆库裸奔到局域网 |
 * | `GET /mcp` 明确 405 | 挂一个不推送的 SSE 端点比拒绝更糟 |
 *
 * @module test/server/http.spec
 */

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../../src/core-module.js'
import { createMcpService } from '../../src/server/index.js'
import { createHttpTransport, HTTP_PATH, MAX_BODY_BYTES } from '../../src/server/http.js'

const core = await resolveCoreModule()
if ('error' in core) throw new Error(`memory-core unavailable: ${core.error}`)

/** @type {string} */
let home
/** @type {any} */
let app
/** @type {any} */
let transport
/** @type {string} */
let endpoint

/**
 * 打一条 JSON-RPC。
 *
 * @param {unknown} payload
 * @param {object} [options]
 * @returns {Promise<{ status: number, json: any, text: string }>}
 */
async function rpc(payload, options = {}) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...(options.headers ?? {}),
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
  const text = await response.text()
  let json
  try {
    json = text.length === 0 ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text }
}

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'dsh-http-'))
  app = createMcpService({
    CoreModule: core.module,
    home,
    log: () => {},
  })
  transport = createHttpTransport(app.server, { port: 0 })
  const address = await transport.listen()
  endpoint = address.url
})

after(async () => {
  try {
    await transport?.close()
  } catch {
    // ignore
  }
  try {
    app?.close()
  } catch {
    // ignore
  }
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上句柄可能还没释放。
  }
})

describe('协议闭环', () => {
  test('initialize 走得通', async () => {
    const { status, json } = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })
    assert.equal(status, 200)
    assert.equal(json.jsonrpc, '2.0')
    assert.equal(json.id, 1)
    assert.equal(json.result.serverInfo.name, 'level-memory')
    assert.ok(Array.isArray(json.result.protocolVersion) === false)
  })

  test('tools/list 返回工具表', async () => {
    const { json } = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.ok(Array.isArray(json.result.tools))
    assert.ok(json.result.tools.length >= 10, `expected the tool table, got ${json.result.tools.length}`)
  })

  test('tools/call 真的能写能读', async () => {
    const written = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'memory_write',
        arguments: { content: 'HTTP 传输下也能写记忆', kind: 'fact' },
      },
    })
    assert.equal(written.json.result.isError, false)
    const payload = written.json.result.structuredContent
    assert.equal(payload.stored, true)

    const read = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'memory_read', arguments: { memory_id: payload.memory_id } },
    })
    assert.equal(read.json.result.isError, false)
    assert.match(read.json.result.structuredContent.body, /HTTP 传输/)
  })

  test('通知回 202 且无正文（MCP 规定）', async () => {
    const { status, text } = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(status, 202)
    assert.equal(text, '', 'a notification must not carry a body')
  })

  test('批量请求逐条响应', async () => {
    const { status, json } = await rpc([
      { jsonrpc: '2.0', id: 'a', method: 'tools/list' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'prompts/list' },
    ])
    assert.equal(status, 200)
    assert.ok(Array.isArray(json))
    assert.deepEqual(json.map((entry) => entry.id), ['a', 'b'], 'the notification must not appear')
  })

  test('非法 JSON 回 parse error（不是崩溃）', async () => {
    const { status, json } = await rpc('{ not json')
    assert.equal(status, 200)
    assert.equal(json.error.code, -32700)
  })

  test('未知方法回 method-not-found', async () => {
    const { json } = await rpc({ jsonrpc: '2.0', id: 5, method: 'nonexistent/method' })
    assert.equal(json.error.code, -32601)
  })
})

describe('传输层的边界', () => {
  test('GET /mcp 明确 405（不挂一个不推送的 SSE 流）', async () => {
    const response = await fetch(endpoint, { method: 'GET' })
    assert.equal(response.status, 405)
    const body = await response.json()
    assert.match(body.error, /does not implement server-initiated streaming/)
  })

  test('别的路径回 404 并指出正确端点', async () => {
    const response = await fetch(endpoint.replace(HTTP_PATH, '/'), { method: 'POST', body: '{}' })
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.match(body.error, new RegExp(HTTP_PATH.replace('/', '\\/')))
  })

  test('超大请求体回 413（不是静默截断）', async () => {
    // 只发 MAX_BODY_BYTES 多一点点的内容，避免测试自己吃满内存。
    const big = 'x'.repeat(MAX_BODY_BYTES + 1024)
    const { status } = await rpc(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', padding: big }))
    assert.equal(status, 413)
  })

  test('回包带 no-store（记忆是敏感数据，不该被中间层缓存）', async () => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
  })
})

describe('安全边界：非回环地址必须给 token', () => {
  test('绑 0.0.0.0 而没给 token → 直接拒绝', () => {
    assert.throws(
      () => createHttpTransport(app.server, { host: '0.0.0.0', port: 0 }),
      /refusing to bind 0\.0\.0\.0/,
    )
  })

  test('给了 token 时请求必须带对 token（否则 401）', async () => {
    const guarded = createHttpTransport(app.server, { host: '127.0.0.1', port: 0, token: 'secret-token' })
    const address = await guarded.listen()
    try {
      const withoutToken = await fetch(address.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(withoutToken.status, 401)

      const wrongToken = await fetch(address.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(wrongToken.status, 401)

      const rightToken = await fetch(address.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(rightToken.status, 200)
    } finally {
      await guarded.close()
    }
  })

  test('`X-Memory-Token` 也可以（有些客户端改不了 Authorization）', async () => {
    const guarded = createHttpTransport(app.server, { port: 0, token: 'abc' })
    const address = await guarded.listen()
    try {
      const response = await fetch(address.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-memory-token': 'abc' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(response.status, 200)
    } finally {
      await guarded.close()
    }
  })
})
