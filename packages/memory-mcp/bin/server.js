#!/usr/bin/env node
/**
 * `level-memory-mcp` —— stdio MCP 服务的可执行入口。
 *
 * 用法：
 *   level-memory-mcp                     # 用默认数据根
 *   MEMORY_HOME=/path level-memory-mcp   # 指定数据根
 *   level-memory-mcp --home /path
 *
 * **stdout 只走协议消息**，所有诊断走 stderr（见 `server/jsonrpc.js` 的说明）。
 */

import { resolveCoreModule } from '../src/core-module.js'
import { serve } from '../src/server/index.js'
import { defaultMemoryHome } from '../src/home.js'

/** 解析 `--home <path>`。 */
function parseHome(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--home') return argv[i + 1]
  }
  return undefined
}

const home = parseHome(process.argv.slice(2)) ?? defaultMemoryHome()

const resolved = await resolveCoreModule()
if ('error' in resolved) {
  // 起不来时给出**可操作**的说明，而不是一个模块解析堆栈。
  process.stderr.write(`[memory-mcp] cannot start: ${resolved.error}\n`)
  process.exit(1)
}

try {
  await serve({
    CoreModule: resolved.module,
    home,
    diagnostic: (chunk) => process.stderr.write(chunk),
  })
} catch (error) {
  process.stderr.write(`[memory-mcp] fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
}
