import { DEFAULT_PROTOCOL_VERSION, McpServer } from './mcp.ts'
import type { MemoryService } from '../service.ts'

export interface HandshakeResult {
  ok: boolean
  protocolVersion: string
  serverName: string
  tools: string[]
  stats?: Record<string, unknown>
  error?: string
}

/**
 * In-process MCP handshake used by `doctor`: initialize → tools/list → one
 * `memory_stats` round trip. No subprocess and no pipes, so it also works in
 * confined environments where spawning a stdio child is not allowed.
 */
export async function mcpHandshake(
  service: MemoryService,
  options: { instructions: string; version?: string },
): Promise<HandshakeResult> {
  const server = new McpServer(service, {
    serverName: service.config.serverName,
    version: options.version ?? '1.0.0',
    instructions: options.instructions,
  })
  try {
    const init = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: DEFAULT_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'doctor', version: '1' } },
    })
    const initResult = init?.result as { protocolVersion?: string; serverInfo?: { name?: string } } | undefined
    if (!initResult?.protocolVersion) return { ok: false, protocolVersion: '', serverName: '', tools: [], error: 'initialize failed' }

    const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = ((list?.result as { tools?: { name: string }[] } | undefined)?.tools ?? []).map((tool) => tool.name)

    const call = await server.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'memory_stats', arguments: {} },
    })
    const callResult = call?.result as { isError?: boolean; content?: { text: string }[] } | undefined
    if (callResult?.isError) return { ok: false, protocolVersion: initResult.protocolVersion, serverName: initResult.serverInfo?.name ?? '', tools, error: 'memory_stats failed' }
    const text = callResult?.content?.[0]?.text ?? '{}'
    return {
      ok: tools.includes('memory_stats'),
      protocolVersion: initResult.protocolVersion,
      serverName: initResult.serverInfo?.name ?? '',
      tools,
      stats: JSON.parse(text) as Record<string, unknown>,
    }
  } catch (error) {
    return {
      ok: false,
      protocolVersion: '',
      serverName: '',
      tools: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
