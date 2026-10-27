// MCP 端到端冒烟：起服务、发几条真实 JSON-RPC、断言回包。
// 用法：node scripts/smoke.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../src/core-module.js'
import { createMcpService } from '../src/server/index.js'

const resolved = await resolveCoreModule()
if ('error' in resolved) {
  console.error('[smoke] cannot resolve memory-core:', resolved.error)
  process.exit(1)
}

const home = mkdtempSync(join(tmpdir(), 'mcp-smoke-'))
const app = createMcpService({ CoreModule: resolved.module, home })

const send = async (message) => app.server.handle(message)

let failures = 0
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ✓ ${label}`)
  } else {
    console.error(`  ✗ ${label}${detail === undefined ? '' : `: ${detail}`}`)
    failures += 1
  }
}

try {
  // ── 1. initialize ──
  const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
  check('initialize 成功', init?.result !== undefined, JSON.stringify(init))
  check('协商到请求的版本', init?.result?.protocolVersion === '2025-11-25', init?.result?.protocolVersion)
  check('返回 instructions（P 段）', String(init?.result?.instructions).includes('记忆服务约定'))
  check('声明 tools 能力', init?.result?.capabilities?.tools !== undefined)

  // ── 2. tools/list ──
  const list = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const names = (list?.result?.tools ?? []).map((tool) => tool.name)
  check('列出工具', names.length >= 10, `got ${names.length}`)
  check('含 memory_write', names.includes('memory_write'))
  check('含 memory_search', names.includes('memory_search'))
  check('含 memory_context', names.includes('memory_context'))

  // ── 3. tools/call：写入 ──
  const write = await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'memory_write',
      arguments: { content: '构建一律使用 pnpm 而不是 npm', kind: 'fact', facets: ['domain:build', 'tool:pnpm'] },
    },
  })
  const writePayload = JSON.parse(write?.result?.content?.[0]?.text ?? '{}')
  check('写入成功', writePayload.stored === true, JSON.stringify(writePayload))
  check('返回 memory_id', typeof writePayload.memory_id === 'string')
  check('返回 concept_id', typeof writePayload.concept_id === 'string', JSON.stringify(writePayload))

  // ── 4. tools/call：中文检索 ──
  const search = await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: '构建用哪个包管理器', k: 5 } },
  })
  const searchPayload = JSON.parse(search?.result?.content?.[0]?.text ?? '{}')
  check('检索命中', (searchPayload.hits ?? []).length > 0, JSON.stringify(searchPayload).slice(0, 200))
  check('检索结果含 pnpm', String(searchPayload.hits?.[0]?.body ?? '').includes('pnpm'))

  // ── 5. tools/call：注入编译 ──
  const context = await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'memory_context', arguments: { query: '构建', budget_tokens: 600 } },
  })
  const contextPayload = JSON.parse(context?.result?.content?.[0]?.text ?? '{}')
  check('注入计划非空', String(contextPayload.text ?? '').length > 0)
  check('注入含记忆内容', String(contextPayload.text ?? '').includes('pnpm'))
  check('记录降级（MCP 没有系统提示段）', Array.isArray(contextPayload.degraded))

  // ── 6. 业务错误是 isError 结果，不是协议错误 ──
  const bad = await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'memory_read', arguments: { memory_id: 'mem_doesnotexist' } },
  })
  check('业务错误走 isError', bad?.result?.isError === true, JSON.stringify(bad))
  check('不是协议错误', bad?.error === undefined)

  // ── 7. 协议错误 ──
  const unknown = await send({ jsonrpc: '2.0', id: 7, method: 'no/such/method', params: {} })
  check('未知方法返回协议错误', unknown?.error?.code === -32601, JSON.stringify(unknown))

  // ── 8. 通知不应答 ──
  const note = await send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  check('通知返回 null', note === null)

  // ── 9. resources ──
  const resources = await send({ jsonrpc: '2.0', id: 8, method: 'resources/list', params: {} })
  check('列出资源', (resources?.result?.resources ?? []).length === 3)
  const stats = await send({ jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'memory://stats' } })
  const statsText = stats?.result?.contents?.[0]?.text ?? ''
  check('读取 stats 资源', statsText.includes('storage'))
} finally {
  app.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

if (failures > 0) {
  console.error(`[smoke] FAILED (${failures})`)
  process.exit(1)
}
console.log('[smoke] PASSED')
