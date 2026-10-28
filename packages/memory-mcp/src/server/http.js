/**
 * `streamable-http` 传输 —— 让 MCP 服务常驻、可跨进程/跨机、支持多客户端。
 *
 * ## 它解决的现实问题
 *
 * stdio 传输的生命周期绑在一个子进程上：客户端重启、崩溃、或者想同时开
 * 两个窗口，就是两条独立进程、两份 sqlite 连接、两套内存。对本项目尤其
 * 不合适 —— 记忆是**共享状态**，多进程各持一个索引，写入要靠文件锁去抢
 * （见 `memory-core/src/docs/lock.js`）。
 *
 * HTTP 传输下服务是**一个常驻进程**，客户端只是连上来。
 *
 * ## 与 stdio 的关键差异（不是"换个壳"）
 *
 * | | stdio | HTTP |
 * |---|---|---|
 * | 消息分帧 | 换行分隔 | HTTP 请求体 |
 * | 并发 | 天然串行（一个管道） | **可能并发**，所以每条请求独立处理 |
 * | 生命周期 | 连接即会话 | 服务比连接活得久 |
 * | 暴露面 | 进程内 | **网络端口** ← 这是新的风险面 |
 *
 * ## 安全边界（必须说清）
 *
 * 默认**只绑 `127.0.0.1`**。记忆库里有用户的决策与偏好，把它挂到
 * `0.0.0.0` 等于把个人记忆暴露给整个局域网 —— 那不该是默认值，也不该是
 * "顺手改一下"。
 *
 * 绑非回环地址时**必须**给 `--token`（或 `MEMORY_HTTP_TOKEN`），且用
 * 定时比较（`timingSafeEqual`）校验 `Authorization: Bearer`。没给 token
 * 就拒绝绑定 —— 与其让人无声地裸奔，不如起不来。
 *
 * 这不是完整的鉴权方案（没有 TLS、没有用户体系），它是**防止误配置**的
 * 最低门槛。真要多用户接入，应该放在反向代理后面。
 *
 * ## 协议范围（诚实声明）
 *
 * MCP 的 streamable-http 支持服务端推送（SSE）。这里**只实现了请求-响应**：
 *
 * - `POST /mcp` → 单个 JSON 响应（批量请求回 JSON 数组）
 * - `GET /mcp` → `405`（明确拒绝，而不是挂着一个永不推送的空流）
 *
 * 本项目的工具都是**同步返回**的（没有长时间运行的任务），所以 SSE 带不来
 * 任何东西。挂一个不推送的 SSE 端点只会让客户端以为支持流式，然后等超时。
 *
 * @module server/http
 */

import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'

import { RPC_ERRORS, errorResponse } from './jsonrpc.js'

/** 默认监听地址：只回环。 */
export const DEFAULT_HTTP_HOST = '127.0.0.1'

/** 默认端口（0 = 让系统分配，便于测试与多实例）。 */
export const DEFAULT_HTTP_PORT = 0

/** MCP 的 HTTP 路径。 */
export const HTTP_PATH = '/mcp'

/** 请求体上限（字节）。 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * 常量时间比较字符串。
 *
 * 为什么不用 `===`：字符串比较会在第一个不同的字节处返回，攻击者能按
 * 响应时间逐字节猜出 token。`timingSafeEqual` 要求等长，所以先比长度
 * （长度本身不是秘密）。
 *
 * @param {string} provided
 * @param {string} expected
 * @returns {boolean}
 */
function tokenMatches(provided, expected) {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * 从请求里取 token。
 *
 * @param {import('node:http').IncomingMessage} request
 * @returns {string | undefined}
 */
function tokenOf(request) {
  const header = request.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice('Bearer '.length).trim()
  // 也接受 `X-Memory-Token`：有些客户端不方便改 Authorization。
  const custom = request.headers['x-memory-token']
  if (typeof custom === 'string') return custom.trim()
  return undefined
}

/**
 * 读请求体（带上限）。
 *
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<{ body: string } | { error: string }>}
 */
function readBody(request) {
  return new Promise((resolvePromise) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }

    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // 不销毁 socket：先回 413，让客户端知道原因。销毁会让它看到一个
        // 连接重置，那比"请求太大"更难查。
        finish({ error: 'body too large' })
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => finish({ body: Buffer.concat(chunks).toString('utf8') }))
    request.on('error', (error) => finish({ error: error instanceof Error ? error.message : String(error) }))
  })
}

/**
 * 建一个 HTTP 传输。
 *
 * @param {import('./jsonrpc.js').McpServer} server 已经建好的 MCP 服务。
 * @param {object} [options]
 * @param {string} [options.host] 监听地址（默认回环）。
 * @param {number} [options.port] 端口（默认 0，让系统分配）。
 * @param {string} [options.token] 要求客户端携带的 token。
 * @param {(chunk: string) => void} [options.diagnostic]
 * @returns {{ listen: () => Promise<{ url: string, host: string, port: number }>, close: () => Promise<void>, handler: (req: any, res: any) => Promise<void> }}
 */
export function createHttpTransport(server, options = {}) {
  const host = options.host ?? DEFAULT_HTTP_HOST
  const port = options.port ?? DEFAULT_HTTP_PORT
  const token = options.token
  const diagnostic = options.diagnostic ?? (() => {})

  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  if (!isLoopback && (token === undefined || token.length === 0)) {
    // 与其让人把记忆库裸奔到局域网，不如起不来。
    throw new Error(
      `refusing to bind ${host}: it is not a loopback address, so a token is required ` +
        '(pass --token, set MEMORY_HTTP_TOKEN, or bind 127.0.0.1)',
    )
  }

  /**
   * 处理一条 HTTP 请求。
   *
   * 拆成独立函数是为了能**直接单测**，不必真起 socket。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handler(req, res) {
    /** 统一的 JSON 回包。 */
    const send = (status, payload) => {
      const text = payload === undefined ? '' : JSON.stringify(payload)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        // 不做 CORS 通配：这不是浏览器 API，放开只会增加暴露面。
        'cache-control': 'no-store',
        ...(text.length === 0 ? {} : { 'content-length': Buffer.byteLength(text) }),
      })
      res.end(text)
    }

    if (token !== undefined && token.length > 0) {
      const provided = tokenOf(req)
      if (provided === undefined || !tokenMatches(provided, token)) {
        send(401, { error: 'unauthorized' })
        return
      }
    }

    // 路径不在 /mcp 上就 404：加一个根路径的友好页会让人以为那是入口。
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    if (url.pathname !== HTTP_PATH) {
      send(404, { error: `not found; the MCP endpoint is ${HTTP_PATH}` })
      return
    }

    if (req.method === 'GET') {
      // 明确拒绝，而不是挂一个永不推送的 SSE 流。
      send(405, {
        error:
          'this server does not implement server-initiated streaming; ' +
          `send JSON-RPC messages with POST ${HTTP_PATH}`,
      })
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }

    const read = await readBody(req)
    if ('error' in read) {
      send(read.error === 'body too large' ? 413 : 400, { error: read.error })
      return
    }

    let parsed
    try {
      parsed = JSON.parse(read.body)
    } catch {
      send(200, errorResponse(null, RPC_ERRORS.PARSE, 'parse error'))
      return
    }

    // 批量：逐条处理，只回非通知的。与 stdio 的行为保持一致。
    if (Array.isArray(parsed)) {
      /** @type {Record<string, unknown>[]} */
      const responses = []
      for (const item of parsed) {
        const response = await server.handle(item)
        if (response !== null) responses.push(response)
      }
      // 全是通知时，MCP 规定回 202 且无正文。
      if (responses.length === 0) {
        res.writeHead(202)
        res.end()
        return
      }
      send(200, responses)
      return
    }

    const response = await server.handle(parsed)
    if (response === null) {
      // 通知没有响应体。
      res.writeHead(202)
      res.end()
      return
    }
    send(200, response)
  }

  const httpServer = createServer((req, res) => {
    handler(req, res).catch((error) => {
      // 处理器自身出错时不能挂住连接。
      diagnostic(`[memory-mcp] http handler error: ${error instanceof Error ? error.message : String(error)}\n`)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      }
      res.end(JSON.stringify({ error: 'internal error' }))
    })
  })

  return {
    handler,
    /**
     * 开始监听，返回真实地址（端口为 0 时是系统分配的那个）。
     *
     * @returns {Promise<{ url: string, host: string, port: number }>}
     */
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        httpServer.once('error', rejectListen)
        httpServer.listen(port, host, () => {
          const address = httpServer.address()
          const actualPort = typeof address === 'object' && address !== null ? address.port : port
          const url = `http://${host}:${actualPort}${HTTP_PATH}`
          diagnostic(`[memory-mcp] streamable-http listening on ${url}\n`)
          resolveListen({ url, host, port: actualPort })
        })
      })
    },
    /**
     * 关闭监听。
     *
     * @returns {Promise<void>}
     */
    close() {
      return new Promise((resolveClose) => {
        httpServer.close(() => resolveClose())
      })
    },
  }
}
