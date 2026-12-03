#!/usr/bin/env node
/**
 * `level-memory-mcp` —— MCP 服务的可执行入口。
 *
 * 用法：
 *   level-memory-mcp                          # stdio，用默认数据根
 *   MEMORY_HOME=/path level-memory-mcp        # 指定数据根
 *   level-memory-mcp --home /path
 *   level-memory-mcp --workspace /path/to/project   # 文档放进项目的 .level-memory
 *
 *   level-memory-mcp --transport http         # 常驻 HTTP（只绑 127.0.0.1）
 *   level-memory-mcp --transport http --port 8787
 *   level-memory-mcp --transport http --host 0.0.0.0 --token secret
 *
 * **stdio 模式下 stdout 只走协议消息**，所有诊断走 stderr（见
 * `server/jsonrpc.js`）。http 模式下 stdout 空闲，诊断照旧走 stderr。
 *
 * 绑定非回环地址**必须**给 token（`--token` 或 `MEMORY_HTTP_TOKEN`）——
 * 理由见 `server/http.js` 的「安全边界」。没给就直接失败，不裸奔。
 */

import { resolveCoreModule } from '../src/core-module.js'
import { serve } from '../src/server/index.js'
import { defaultMemoryHome } from '../src/home.js'

/** 取 `--flag <value>` 的值。 */
function flagValue(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== flag) continue
    const value = argv[i + 1]
    // 给了 flag 却没给值是个**输入错误**，不该静默当成"没给"。
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    return value
  }
  return undefined
}

const argv = process.argv.slice(2)
const home = flagValue(argv, '--home') ?? defaultMemoryHome()

// 传输选择。默认 stdio —— 与历史行为一致，不改变任何现有部署。
const transport = flagValue(argv, '--transport') ?? 'stdio'
if (transport !== 'stdio' && transport !== 'streamable-http' && transport !== 'http') {
  process.stderr.write(`[memory-mcp] unknown transport ${JSON.stringify(transport)}; use stdio or http\n`)
  process.exit(2)
}

// 工作区：给了就把文档层放进去（`<workspace>/.level-memory`）。
// MCP 没有会话概念，拿不到工作区是正常情形 —— 不给就回退 `<home>/docs`。
const workspace = flagValue(argv, '--workspace')

const portRaw = flagValue(argv, '--port')
const port = portRaw === undefined ? undefined : Number(portRaw)
if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
  process.stderr.write(`[memory-mcp] --port must be an integer 0..65535, got ${JSON.stringify(portRaw)}\n`)
  process.exit(2)
}

const token = flagValue(argv, '--token') ?? process.env.MEMORY_HTTP_TOKEN

const resolved = await resolveCoreModule()
if ('error' in resolved) {
  // 起不来时给出**可操作**的说明，而不是一个模块解析堆栈。
  process.stderr.write(`[memory-mcp] cannot start: ${resolved.error}\n`)
  process.exit(1)
}

/** SIGINT/SIGTERM 时优雅关闭。 */
const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => controller.abort())
}

try {
  await serve({
    CoreModule: resolved.module,
    home,
    ...(workspace === undefined ? {} : { workspace }),
    transport: transport === 'http' ? 'streamable-http' : 'stdio',
    ...(transport === 'http' ? { signal: controller.signal } : {}),
    ...(port === undefined ? {} : { port }),
    ...(flagValue(argv, '--host') === undefined ? {} : { host: flagValue(argv, '--host') }),
    ...(token === undefined ? {} : { token }),
    diagnostic: (chunk) => process.stderr.write(chunk),
  })
} catch (error) {
  process.stderr.write(`[memory-mcp] fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
}
