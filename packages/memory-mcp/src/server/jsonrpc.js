/**
 * JSON-RPC 2.0 over newline-delimited JSON —— MCP 的传输层。
 *
 * ## 三条刻意的约束
 *
 * 1. **stdout 只走协议消息**。任何诊断（日志、警告、堆栈）走 stderr。
 *    理由：stdout 上多出一行非 JSON，客户端就解析失败，整个连接报废。
 *    这是 MCP 服务最常见的翻车点。
 * 2. **业务错误是 `isError: true` 的工具结果，不是 JSON-RPC 错误**。
 *    理由：前者模型能读到（"记忆不存在"是有用信息），后者只能让客户端报错。
 * 3. **工具表在构造时冻结**（ADR-04）。理由：动态增删工具会让 prompt 前缀
 *    从第一个变化的 schema token 起失效——那正是本系统要避免的事。
 *
 * ## 为什么手写而不引 SDK
 *
 * 零依赖是硬约束（设计 C2）。协议本身很少：分帧、请求/响应、错误码、
 * 几个方法与通知。实验项目已验证手写可行（7.4 KB 覆盖完整闭环）。
 *
 * @module server/jsonrpc
 */

/**
 * 支持的协议版本，按新到旧。
 *
 * 客户端提议的版本不在表里时**回落到最新的支持版本**（而不是拒绝）：
 * 协议规定服务端可以这么回应，且拒绝只会让连接直接失败。
 */
export const PROTOCOL_VERSIONS = Object.freeze(['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05'])

/** 默认协议版本（最新的）。 */
export const DEFAULT_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]

/** JSON-RPC 标准错误码。 */
export const RPC_ERRORS = Object.freeze({
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
})

/**
 * JSON-RPC 错误（协议层，不是业务层）。
 *
 * 业务失败**不要**用这个类——那是工具结果里 `isError: true` 的事。
 */
export class JsonRpcError extends Error {
  /**
   * @param {number} code
   * @param {string} message
   * @param {unknown} [data]
   */
  constructor(code, message, data) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    /** @type {unknown} */
    this.data = data
  }
}

/**
 * 造一个 JSON-RPC 错误响应。
 *
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {Record<string, unknown>}
 */
export function errorResponse(id, code, message, data) {
  /** @type {Record<string, unknown>} */
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id, error }
}

/**
 * 造一个 JSON-RPC 成功响应。
 *
 * @param {string | number | null} id
 * @param {unknown} result
 * @returns {Record<string, unknown>}
 */
export function resultResponse(id, result) {
  return { jsonrpc: '2.0', id, result }
}

/**
 * 判断是否为普通对象（排除数组与 null）。
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * MCP 服务端 —— 处理一条 JSON-RPC 消息。
 *
 * 与传输分离：`handle()` 是纯函数式的（输入消息 → 输出响应或 null），
 * 这样单测不需要起进程。
 */
export class McpServer {
  /**
   * @param {object} options
   * @param {string} options.serverName
   * @param {string} options.version
   * @param {string} options.instructions `initialize` 返回的 server instructions（P 段）。
   * @param {readonly any[]} options.tools 工具表（构造后冻结）。
   * @param {(uri: string) => { uri: string, mimeType: string, text: string }} options.readResource
   * @param {readonly { uri: string, name: string, mimeType: string, description: string }[]} options.resources
   */
  constructor(options) {
    /** @type {string} */
    this.serverName = options.serverName
    /** @type {string} */
    this.version = options.version
    /** @type {string} */
    this.instructions = options.instructions
    /** @type {readonly any[]} 冻结的工具表 —— 见模块头第 3 条。 */
    this.tools = Object.freeze([...options.tools])
    /** @type {(uri: string) => { uri: string, mimeType: string, text: string }} */
    this.readResource = options.readResource
    /** @type {readonly any[]} */
    this.resources = Object.freeze([...(options.resources ?? [])])
    /** @type {string | undefined} 最近一次 initialize 协商出的协议版本。 */
    this.negotiatedVersion = undefined
  }

  /**
   * 处理一条消息。
   *
   * @param {unknown} request
   * @returns {Promise<Record<string, unknown> | null>} `null` = 通知，不应答。
   */
  async handle(request) {
    if (!isRecord(request)) {
      return errorResponse(null, RPC_ERRORS.INVALID_REQUEST, 'invalid request: expected an object')
    }
    const hasId = request.id !== undefined && request.id !== null
    if (typeof request.method !== 'string') {
      return hasId ? errorResponse(/** @type {any} */ (request.id), RPC_ERRORS.INVALID_REQUEST, 'invalid request: missing method') : null
    }
    // 通知没有 id，服务端不应答（含处理失败时）。
    const isNotification = !hasId

    try {
      const result = await this.dispatch(request.method, request.params)
      return isNotification ? null : resultResponse(/** @type {any} */ (request.id), result)
    } catch (error) {
      if (isNotification) return null
      if (error instanceof JsonRpcError) {
        return errorResponse(/** @type {any} */ (request.id), error.code, error.message, error.data)
      }
      // 未预期异常不把堆栈回给客户端（可能有内部路径）。
      const message = error instanceof Error ? error.message : String(error)
      return errorResponse(/** @type {any} */ (request.id), RPC_ERRORS.INTERNAL, 'internal error', { message })
    }
  }

  /**
   * 方法分派。
   *
   * @param {string} method
   * @param {unknown} params
   * @returns {Promise<unknown>}
   */
  async dispatch(method, params) {
    switch (method) {
      case 'initialize':
        return this.initialize(params)
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/progress':
        return {}
      case 'ping':
        return {}
      case 'tools/list':
        return {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        }
      case 'tools/call':
        return this.callTool(params)
      case 'resources/list':
        return { resources: this.resources }
      case 'resources/read':
        return this.readResourceByUri(params)
      case 'prompts/list':
        // 我们不用 prompts 能力：记忆注入走 instructions + tools。
        return { prompts: [] }
      default:
        throw new JsonRpcError(RPC_ERRORS.METHOD_NOT_FOUND, `method not found: ${method}`)
    }
  }

  /**
   * `initialize` —— 版本协商 + 能力声明 + instructions（P 段）。
   *
   * @param {unknown} params
   * @returns {Record<string, unknown>}
   */
  initialize(params) {
    const requested = isRecord(params) && typeof params.protocolVersion === 'string'
      ? params.protocolVersion
      : DEFAULT_PROTOCOL_VERSION
    const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION
    this.negotiatedVersion = protocolVersion
    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: this.serverName, version: this.version },
      instructions: this.instructions,
    }
  }

  /**
   * `tools/call` —— 业务错误变成 `isError: true` 的结果，不是协议错误。
   *
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async callTool(params) {
    if (!isRecord(params) || typeof params.name !== 'string') {
      throw new JsonRpcError(RPC_ERRORS.INVALID_PARAMS, 'tools/call requires a tool name')
    }
    const tool = this.tools.find((candidate) => candidate.name === params.name)
    if (tool === undefined) {
      throw new JsonRpcError(RPC_ERRORS.INVALID_PARAMS, `unknown tool: ${params.name}`)
    }
    const args = isRecord(params.arguments) ? params.arguments : {}

    try {
      const value = await tool.handler(args)
      return {
        content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
        structuredContent: isRecord(value) ? value : { value },
        isError: false,
      }
    } catch (error) {
      // 业务失败：回给模型看，让它知道该怎么改。
      const payload = isRecord(error) && 'code' in error
        ? { code: String(/** @type {any} */ (error).code), message: error instanceof Error ? error.message : String(error) }
        : { code: 'E_ARGS', message: error instanceof Error ? error.message : String(error) }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        isError: true,
      }
    }
  }

  /**
   * `resources/read`。
   *
   * @param {unknown} params
   * @returns {Record<string, unknown>}
   */
  readResourceByUri(params) {
    if (!isRecord(params) || typeof params.uri !== 'string') {
      throw new JsonRpcError(RPC_ERRORS.INVALID_PARAMS, 'resources/read requires a uri')
    }
    try {
      const content = this.readResource(params.uri)
      return { contents: [{ uri: content.uri, mimeType: content.mimeType, text: content.text }] }
    } catch (error) {
      throw new JsonRpcError(RPC_ERRORS.INVALID_PARAMS, error instanceof Error ? error.message : String(error), {
        uri: params.uri,
      })
    }
  }
}

/**
 * 在 stdin/stdout 上跑服务直到 EOF。
 *
 * @param {McpServer} server
 * @param {object} [streams]
 * @param {AsyncIterable<string>} [streams.input] 默认读 process.stdin 的行。
 * @param {{ write: (chunk: string) => void }} [streams.output] 默认写 process.stdout。
 * @param {(chunk: string) => void} [streams.diagnostic] 默认写 process.stderr。
 * @returns {Promise<{ handled: number, errors: number }>}
 */
export async function runStdioServer(server, streams = {}) {
  const { createInterface } = await import('node:readline')
  const lines = streams.input ?? createInterface({ input: process.stdin, crlfDelay: Infinity })
  const write = streams.output === undefined
    ? (chunk) => process.stdout.write(chunk)
    : streams.output.write.bind(streams.output)
  const diagnostic = streams.diagnostic ?? ((chunk) => process.stderr.write(chunk))

  let handled = 0
  let errors = 0

  for await (const rawLine of lines) {
    const line = String(rawLine).trim()
    if (line.length === 0) continue

    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      errors += 1
      write(`${JSON.stringify(errorResponse(null, RPC_ERRORS.PARSE, 'parse error'))}\n`)
      continue
    }

    // 批量请求：逐条处理，只回非 null 的那些。
    if (Array.isArray(parsed)) {
      /** @type {Record<string, unknown>[]} */
      const responses = []
      for (const item of parsed) {
        const response = await server.handle(item)
        if (response !== null) responses.push(response)
      }
      if (responses.length > 0) {
        write(`${JSON.stringify(responses)}\n`)
        handled += responses.length
      }
      continue
    }

    const response = await server.handle(parsed)
    if (response !== null) {
      write(`${JSON.stringify(response)}\n`)
      handled += 1
    }
  }

  diagnostic(`[memory-mcp] stdio closed after ${handled} response(s)\n`)
  return { handled, errors }
}
