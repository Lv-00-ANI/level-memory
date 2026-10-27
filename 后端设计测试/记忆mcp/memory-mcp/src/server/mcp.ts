import { createInterface } from 'node:readline'
import { MemError, isMemError } from '../core/errors.ts'
import type { MemoryService } from '../service.ts'
import { instructionsHash } from './instructions.ts'
import { readResource, STATIC_RESOURCES } from './resources.ts'
import { buildTools, type ToolSpec } from './tools.ts'

export const PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05']
export const DEFAULT_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export class JsonRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    this.data = data
  }
}

export interface McpServerOptions {
  serverName: string
  version: string
  instructions: string
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

/**
 * Hand-written MCP server (JSON-RPC 2.0 over newline-delimited JSON).
 *
 * Deliberate properties:
 * - stdout carries protocol messages only; anything else goes to stderr.
 * - the tool list is frozen at construction (ADR-04).
 * - business errors become `isError: true` tool results, not JSON-RPC errors,
 *   so the model can read them; protocol errors stay JSON-RPC errors.
 */
export class McpServer {
  private readonly tools: ToolSpec[]
  private readonly pHash: string
  private readonly service: MemoryService
  private readonly options: McpServerOptions

  constructor(service: MemoryService, options: McpServerOptions) {
    this.service = service
    this.options = options
    this.pHash = instructionsHash(options.instructions)
    this.tools = buildTools(service, this.pHash)
  }

  get instructionHash(): string {
    return this.pHash
  }

  async handle(request: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const hasId = request.id !== undefined && request.id !== null
    if (typeof request.method !== 'string') {
      return hasId ? errorResponse(request.id ?? null, -32600, 'invalid request: missing method') : null
    }
    const isNotification = !hasId
    try {
      const result = await this.dispatch(request.method, request.params)
      if (isNotification) return null
      return { jsonrpc: '2.0', id: request.id ?? null, result }
    } catch (error) {
      if (isNotification) return null
      if (error instanceof JsonRpcError) {
        return errorResponse(request.id ?? null, error.code, error.message, error.data)
      }
      const converted = isMemError(error) ? error : new MemError('E_ARGS', error instanceof Error ? error.message : String(error))
      return errorResponse(request.id ?? null, -32603, converted.message, converted.toJSON())
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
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
        return { tools: this.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) }
      case 'tools/call':
        return this.callTool(params)
      case 'resources/list':
        return { resources: STATIC_RESOURCES }
      case 'resources/read':
        return this.readResource(params)
      case 'prompts/list':
        return { prompts: [] }
      default:
        throw new JsonRpcError(-32601, `method not found: ${method}`)
    }
  }

  private initialize(params: unknown): Record<string, unknown> {
    const requested = isRecord(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION
    const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION
    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: this.options.serverName, version: this.options.version },
      instructions: this.options.instructions,
    }
  }

  private async callTool(params: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(params) || typeof params.name !== 'string') {
      throw new JsonRpcError(-32602, 'tools/call requires a tool name')
    }
    const tool = this.tools.find((candidate) => candidate.name === params.name)
    if (!tool) throw new JsonRpcError(-32602, `unknown tool: ${params.name}`)
    const args = isRecord(params.arguments) ? params.arguments : {}
    try {
      const value = await tool.handler(args)
      return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: isRecord(value) ? value : { value },
        isError: false,
      }
    } catch (error) {
      const memError = isMemError(error) ? error : new MemError('E_ARGS', error instanceof Error ? error.message : String(error))
      return {
        content: [{ type: 'text', text: JSON.stringify(memError.toJSON()) }],
        isError: true,
      }
    }
  }

  private readResource(params: unknown): Record<string, unknown> {
    if (!isRecord(params) || typeof params.uri !== 'string') {
      throw new JsonRpcError(-32602, 'resources/read requires a uri')
    }
    try {
      const content = readResource(this.service, params.uri)
      return { contents: [{ uri: content.uri, mimeType: content.mimeType, text: content.text }] }
    } catch (error) {
      const memError = isMemError(error) ? error : new MemError('E_ARGS', String(error))
      throw new JsonRpcError(-32602, memError.message, memError.toJSON())
    }
  }
}

function errorResponse(id: string | number | null, code: number, message: string, data?: unknown): Record<string, unknown> {
  const error: JsonRpcErrorObject = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id, error }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Serve MCP over stdin/stdout until EOF. Never writes diagnostics to stdout.
 */
export async function runStdioServer(service: MemoryService, options: McpServerOptions): Promise<void> {
  const server = new McpServer(service, options)
  const readline = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of readline) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      process.stdout.write(`${JSON.stringify(errorResponse(null, -32700, 'parse error'))}\n`)
      continue
    }
    if (Array.isArray(parsed)) {
      const responses: Record<string, unknown>[] = []
      for (const item of parsed) {
        const response = await server.handle(item as JsonRpcRequest)
        if (response) responses.push(response)
      }
      if (responses.length > 0) process.stdout.write(`${JSON.stringify(responses)}\n`)
      continue
    }
    const response = await server.handle(parsed as JsonRpcRequest)
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`)
  }
}
