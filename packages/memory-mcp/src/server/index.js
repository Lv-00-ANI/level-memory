/**
 * MCP 前端入口 —— 把统一后端暴露成独立 MCP 服务。
 *
 * ## 这个前端的定位（设计 §3）
 *
 * 它是**前端 B**：外部客户端（DSH 的 mcp-client、Claude Code、Cursor…）通过
 * stdio JSON-RPC 访问同一批记忆。它**不含业务逻辑**（设计 C5）——
 * 检索、分类、注入决策全在 `memory-core` 里，这里只做"搬通道"。
 *
 * ## 与原生插件的能力差异（必须诚实）
 *
 * | 能力 | 原生插件 | MCP |
 * |---|---|---|
 * | prompt 段（P/S0/S1/SLOT） | ✅ | ❌ 只有 `initialize.instructions` |
 * | 运行时上下文快照 | ✅ | ❌ |
 * | 看见 usage（Z2） | ✅ | ❌ |
 * | 自动抽取 | ✅ | ❌ 只能显式 `memory_write` |
 * | 工具调用 | ✅ | ✅ |
 *
 * 所以 MCP 侧的 `capability` 位里 `systemPromptSegment` / `runtimeContext` /
 * `usage` 都是 `false`。注入编译器据此走保守模式并记录降级——
 * 不会假装自己能做到。
 *
 * @module server
 */

import { buildTools } from './tools.js'
import { createHttpTransport } from './http.js'
import { McpServer, runStdioServer } from './jsonrpc.js'
import { buildInstructions, instructionsHash, STATIC_RESOURCES, readResource } from './instructions.js'

/** 服务名（出现在 `initialize.serverInfo`）。 */
export const SERVER_NAME = 'level-memory'

/** 服务版本。 */
export const SERVER_VERSION = '0.1.0'

/**
 * MCP 前端的能力位。
 *
 * 全部 `false` 的项代表"MCP 通道给不了"。编译器据此降级并留痕（I6）。
 * @type {import('@lv-00-ani/memory-core').CapacityBits}
 */
export const MCP_CAPACITY = Object.freeze({
  tools: true,
  instructions: true,
  systemPromptSegment: false,
  runtimeContext: false,
  hookContext: false,
  usage: false,
  historyRewrite: false,
  replaceInPlace: false,
})

/**
 * 组装 MCP 服务。
 *
 * @param {object} options
 * @param {any} options.CoreModule 已解析出来的 memory-core 模块。
 * @param {string} options.home 数据根（`$MEMORY_HOME`）。
 * @param {(level: string, message: string, detail?: unknown) => void} [options.log]
 * @param {() => string} [options.now]
 * @param {string} [options.workspace] 工作区路径。给了就把文档层放到
 *   `<workspace>/.level-memory`；不给则回退 `<home>/docs`（MCP 没有会话，
 *   拿不到工作区是**正常**情形，不是错误）。
 * @returns {{ server: McpServer, service: any, close: () => void }}
 */
export function createMcpService(options) {
  const service = new options.CoreModule.MemoryService({
    home: options.home,
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
  })
  service.open()

  const instructions = buildInstructions()
  const pHash = instructionsHash(instructions)

  // ── 会话绑定 ──
  //
  // MCP 协议没有"会话"概念，但我们的作用域需要它（默认 session 隔离）。
  // 所以给一个显式绑定通道：`memory_session {action:'bind'}`。
  // 未绑定时记忆落在 `global` 作用域——那是唯一不会误导的选择。
  /** @type {string | undefined} */
  let boundSession

  const tools = buildTools(service, {
    instructionsHash: pHash,
    resolveSession: () => boundSession,
    bindSession: (session) => {
      boundSession = session
    },
    capacity: () => MCP_CAPACITY,
  })

  const server = new McpServer({
    serverName: SERVER_NAME,
    version: SERVER_VERSION,
    instructions,
    tools,
    resources: STATIC_RESOURCES,
    readResource: (uri) => readResource(service, uri),
  })

  return {
    server,
    service,
    close: () => {
      try {
        service.close()
      } catch {
        // 关闭失败不该让进程崩。
      }
    },
  }
}

/**
 * 跑 stdio 服务直到 EOF。
 *
 * @param {object} options
 * @param {any} options.CoreModule
 * @param {string} options.home
 * @param {AsyncIterable<string>} [options.input] 测试可注入。
 * @param {{ write: (chunk: string) => void }} [options.output]
 * @param {(chunk: string) => void} [options.diagnostic]
 * @returns {Promise<{ handled: number, errors: number }>}
 */
export async function serve(options) {
  const app = createMcpService({
    CoreModule: options.CoreModule,
    home: options.home,
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    log: (level, message, detail) => {
      const line = `[memory-mcp] ${level}: ${message}${detail === undefined ? '' : ` ${formatDetail(detail)}`}\n`
      ;(options.diagnostic ?? ((chunk) => process.stderr.write(chunk)))(line)
    },
  })
  // 传输是**可选的**（U-CAP-01）：默认 stdio，与历史行为一致。
  // 选 http 时服务常驻，直到 `options.signal` 被 abort 或进程退出。
  const transport = options.transport ?? 'stdio'
  try {
    if (transport === 'streamable-http') {
      const http = createHttpTransport(app.server, {
        ...(options.host === undefined ? {} : { host: options.host }),
        ...(options.port === undefined ? {} : { port: options.port }),
        ...(options.token === undefined ? {} : { token: options.token }),
        ...(options.diagnostic === undefined ? {} : { diagnostic: options.diagnostic }),
      })
      const address = await http.listen()
      // 常驻：等一个 abort 信号（方便测试与优雅关闭），否则永远不返回。
      await new Promise((resolveDone) => {
        const stop = () => {
          void http.close().then(() => resolveDone(undefined))
        }
        if (options.signal !== undefined) {
          if (options.signal.aborted) {
            stop()
            return
          }
          options.signal.addEventListener('abort', stop, { once: true })
        }
      })
      return { transport, ...address }
    }
    return { transport: 'stdio', ...(await runStdioServer(app.server, {
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.output === undefined ? {} : { output: options.output }),
      ...(options.diagnostic === undefined ? {} : { diagnostic: options.diagnostic }),
    })) }
  } finally {
    app.close()
  }
}

/**
 * 把错误细节格式化成一行（诊断用，绝不进 stdout）。
 *
 * @param {unknown} detail
 * @returns {string}
 */
function formatDetail(detail) {
  if (detail instanceof Error) return detail.stack ?? detail.message
  if (typeof detail === 'string') return detail
  try {
    return JSON.stringify(detail)
  } catch {
    return String(detail)
  }
}

export { McpServer, runStdioServer, buildTools }
