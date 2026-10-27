import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { McpServer } from '../src/server/mcp.ts'
import { MemoryService } from '../src/service.ts'

const INSTRUCTIONS = 'test instructions: static, no timestamps.'

async function withServer<T>(fn: (server: McpServer, service: MemoryService, home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(process.cwd(), '.tmp-mcp-'))
  const config = loadConfig({ home, env: { MEMORY_HOME: home } })
  const service = await MemoryService.open(config)
  const server = new McpServer(service, { serverName: 'memory', version: '1.0.0', instructions: INSTRUCTIONS })
  try {
    return await fn(server, service, home)
  } finally {
    service.close()
    rmSync(home, { recursive: true, force: true })
  }
}

async function call(server: McpServer, method: string, params?: unknown, id: number | null = 1): Promise<Record<string, unknown>> {
  const response = await server.handle({ jsonrpc: '2.0', id, method, params })
  assert.ok(response, `no response for ${method}`)
  return response
}

function toolResult(response: Record<string, unknown>): Record<string, unknown> {
  const result = response.result as { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> }
  assert.equal(result.isError ?? false, false, result.content?.[0]?.text)
  return JSON.parse(result.content[0].text) as Record<string, unknown>
}

test('initialize negotiates a protocol version and returns instructions', async () => {
  await withServer(async (server) => {
    const response = await call(server, 'initialize', { protocolVersion: '2025-11-25' })
    const result = response.result as Record<string, unknown>
    assert.equal(result.protocolVersion, '2025-11-25')
    assert.equal(result.instructions, INSTRUCTIONS)
    assert.deepEqual(result.serverInfo, { name: 'memory', version: '1.0.0' })
    const capabilities = result.capabilities as { tools: unknown; resources: unknown }
    assert.ok(capabilities.tools)
    assert.ok(capabilities.resources)

    const unknown = await call(server, 'initialize', { protocolVersion: '1999-01-01' })
    assert.equal((unknown.result as Record<string, unknown>).protocolVersion, '2026-07-28')
  })
})

test('tools/list exposes the frozen 11-tool surface', async () => {
  await withServer(async (server) => {
    const response = await call(server, 'tools/list')
    const tools = (response.result as { tools: { name: string }[] }).tools
    assert.equal(tools.length, 11)
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        'memory_audit',
        'memory_context',
        'memory_forget',
        'memory_gaze',
        'memory_lattice',
        'memory_read',
        'memory_search',
        'memory_session',
        'memory_stats',
        'memory_update',
        'memory_write',
      ].sort(),
    )
  })
})

test('write → search → read → context → audit over MCP', async () => {
  await withServer(async (server) => {
    const written = toolResult(
      await call(server, 'tools/call', {
        name: 'memory_write',
        arguments: {
          content: '# Pod CrashLoopBackOff\n用 kubectl logs --previous 排查。',
          facets: ['domain:k8s', 'task:debug', 'artifact:pod'],
          label: 'k8s-pod',
        },
      }),
    )
    assert.match(String(written.concept_id), /^c_[0-9a-f]{12}$/)

    const element = toolResult(
      await call(server, 'tools/call', { name: 'memory_write', arguments: { content: '未分类的随手记' } }),
    )
    assert.equal(element.concept_id, null)
    assert.equal(element.gaze, 'none')

    const search = toolResult(await call(server, 'tools/call', { name: 'memory_search', arguments: { query: 'kubectl' } }))
    const candidates = search.candidates as { memory_id: string }[]
    assert.equal(candidates[0]?.memory_id, written.memory_id)

    const read = toolResult(
      await call(server, 'tools/call', { name: 'memory_read', arguments: { memory_id: written.memory_id } }),
    )
    assert.match(String(read.content), /kubectl logs/)

    const context = toolResult(await call(server, 'tools/call', { name: 'memory_context', arguments: { budget_tokens: 200 } }))
    assert.match(String(context.text), /\[memory:S1\]/)
    assert.equal(context.delivery, 'tail')
    assert.equal((context.degraded as unknown[]).length, 3)

    const audit = toolResult(
      await call(server, 'tools/call', {
        name: 'memory_audit',
        arguments: { injection_id: context.injection_id },
      }),
    )
    assert.equal(audit.injection_id, context.injection_id)
    assert.equal((audit.degraded as unknown[]).length, 3)
  })
})

test('business errors are tool results; protocol errors are JSON-RPC errors', async () => {
  await withServer(async (server) => {
    const missing = await call(server, 'tools/call', { name: 'memory_read', arguments: { memory_id: 'nope' } })
    const result = missing.result as { isError: boolean; content: { text: string }[] }
    assert.equal(result.isError, true)
    assert.equal((JSON.parse(result.content[0].text) as { code: string }).code, 'E_NOT_FOUND')

    const unknownTool = await call(server, 'tools/call', { name: 'nope' })
    assert.equal((unknownTool.error as { code: number }).code, -32602)

    const unknownMethod = await call(server, 'does/not/exist')
    assert.equal((unknownMethod.error as { code: number }).code, -32601)
  })
})

test('resources list and read', async () => {
  await withServer(async (server, service) => {
    const written = await service.write({
      content: '# 记忆条目\n正文',
      facets: ['domain:test', 'task:check'],
    })
    const list = await call(server, 'resources/list')
    assert.equal((list.result as { resources: unknown[] }).resources.length, 3)

    const stats = await call(server, 'resources/read', { uri: 'memory://stats' })
    const statsContent = (stats.result as { contents: { text: string; mimeType: string }[] }).contents[0]
    assert.equal(statsContent.mimeType, 'application/json')
    assert.equal(JSON.parse(statsContent.text).memories, 1)

    const entry = await call(server, 'resources/read', { uri: `memory://entry/${written.memory_id}` })
    assert.match((entry.result as { contents: { text: string }[] }).contents[0].text, /记忆条目/)

    const bad = await call(server, 'resources/read', { uri: 'memory://nope' })
    assert.equal((bad.error as { code: number }).code, -32602)
  })
})

test('hook mode produces an additionalContext payload', async () => {
  const home = mkdtempSync(join(process.cwd(), '.tmp-hook-'))
  try {
    const config = loadConfig({ home, env: { MEMORY_HOME: home, MEMORY_DELIVERY: 'hook-tail' } })
    const service = await MemoryService.open(config)
    await service.write({ content: '# deploy\nk8s 部署步骤', facets: ['domain:k8s', 'task:deploy'], label: 'k8s-deploy' })
    service.close()

    const payload = JSON.stringify({ session_id: 's-hook', hook_event_name: 'UserPromptSubmit', prompt: 'k8s 怎么部署' })
    const result = runCli(['hook', 'user-prompt'], { home, input: payload })
    const parsed = JSON.parse(result.stdout.trim()) as { hookSpecificOutput: { additionalContext: string } }
    assert.equal('additionalContext' in parsed.hookSpecificOutput, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('stdio transport: a batch of requests gets one response line each', async () => {
  const home = mkdtempSync(join(process.cwd(), '.tmp-stdio-'))
  try {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'memory_write', arguments: { content: 'stdio write', facets: ['domain:test', 'task:stdio'] } },
      },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    ]
    const input = `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`
    const result = runCli(['serve', '--stdio'], { home, input })
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trim().split('\n').filter(Boolean)
    assert.equal(lines.length, 3)
    const responses = lines.map((line) => JSON.parse(line) as { id: number; result?: unknown; error?: unknown })
    assert.deepEqual(
      responses.map((response) => response.id),
      [1, 2, 3],
    )
    assert.ok(responses.every((response) => response.error === undefined))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

/** Run the CLI with file-descriptor stdio (pipes are unavailable under the sandbox). */
function runCli(args: string[], options: { home: string; input: string }): { status: number; stdout: string; stderr: string } {
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const inPath = join(process.cwd(), `.tmp-cli-${id}.in`)
  const outPath = join(process.cwd(), `.tmp-cli-${id}.out`)
  const errPath = join(process.cwd(), `.tmp-cli-${id}.err`)
  writeFileSync(inPath, options.input)
  const inFd = openSync(inPath, 'r')
  const outFd = openSync(outPath, 'w')
  const errFd = openSync(errPath, 'w')
  try {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'src', 'cli', 'index.ts'), ...args], {
      cwd: process.cwd(),
      env: { ...process.env, MEMORY_HOME: options.home },
      stdio: [inFd, outFd, errFd],
      windowsHide: true,
    })
    return {
      status: result.status ?? 1,
      stdout: readFileSync(outPath, 'utf8'),
      stderr: readFileSync(errPath, 'utf8') + (result.error ? String(result.error) : ''),
    }
  } finally {
    closeSync(inFd)
    closeSync(outFd)
    closeSync(errFd)
    for (const path of [inPath, outPath, errPath]) rmSync(path, { force: true })
  }
}
