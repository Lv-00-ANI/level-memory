#!/usr/bin/env node
/**
 * CLI entry. Commands are thin wrappers over `MemoryService` or the harness
 * compiler; argument parsing lives in `args.ts`.
 *
 * Two invariants matter more than the command list:
 * - `serve` writes protocol messages to stdout only (logs go to stderr).
 * - `hook user-prompt` always exits 0 with an empty `additionalContext` on any
 *   failure, so a broken memory store can never block the user's prompt.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, type MemoryConfig } from '../core/config.ts'
import { MemError, isMemError } from '../core/errors.ts'
import { atomicWrite, ensureDir, readTextIfExists } from '../core/fsx.ts'
import { sha256Hex } from '../core/hash.ts'
import { MemoryService } from '../service.ts'
import { composeServerInstructions } from '../server/instructions.ts'
import { mcpHandshake } from '../server/handshake.ts'
import { runStdioServer } from '../server/mcp.ts'
import { flagBoolean, flagString, parseArgs } from './args.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SERVER_ENTRY = join(PROJECT_ROOT, 'src', 'cli', 'index.ts')
const VERSION = '1.0.0'

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv)
  const config = loadConfig({ home: flagString(args.flags, 'home') })
  switch (args.command) {
    case 'init':
      return commandInit(config)
    case 'serve':
      return commandServe(config, args.flags)
    case 'status':
      return commandStatus(config, args.flags)
    case 'remember':
      return commandRemember(config, args.positionals, args.flags)
    case 'recall':
      return commandRecall(config, args.positionals, args.flags)
    case 'gaze':
      return commandGaze(config, args.positionals, args.flags)
    case 'index':
      return commandIndex(config, args.positionals, args.flags)
    case 'session':
      return commandSession(config, args.positionals, args.flags)
    case 'hook':
      return commandHook(config, args.positionals)
    case 'adapt':
      return commandAdapt(config, args.positionals, args.flags)
    case 'doctor':
      return commandDoctor(config, args.positionals, args.flags)
    case 'uninstall':
      return commandUninstall(config, args.positionals, args.flags)
    case 'harness':
      return commandHarness(config, args.positionals)
    case 'help':
    default:
      printHelp()
      return args.command === 'help' ? 0 : 2
  }
}

async function commandInit(config: MemoryConfig): Promise<number> {
  const service = await MemoryService.open(config)
  const stats = service.stats()
  service.close()
  process.stdout.write(`memory home: ${config.home}\n`)
  process.stdout.write(`memories: ${stats.memories}  concepts: ${stats.concepts}  atoms: ${stats.atoms}\n`)
  return 0
}

async function commandServe(config: MemoryConfig, flags: Record<string, string | boolean>): Promise<number> {
  const transport = flagString(flags, 'transport') ?? (flagBoolean(flags, 'stdio') ? 'stdio' : 'stdio')
  if (transport !== 'stdio') {
    process.stderr.write('only --transport stdio is implemented\n')
    return 2
  }
  const service = await MemoryService.open(config)
  const instructions = composeServerInstructions(config)
  await runStdioServer(service, { serverName: config.serverName, version: VERSION, instructions })
  service.close()
  return 0
}


async function commandStatus(config: MemoryConfig, flags: Record<string, string | boolean>): Promise<number> {
  const service = await MemoryService.open(config)
  const stats = service.stats()
  service.close()
  if (flagBoolean(flags, 'json')) process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`)
  else {
    process.stdout.write(`home       ${config.home}\n`)
    process.stdout.write(`memories   ${stats.memories} (${stats.versions} versions)\n`)
    process.stdout.write(`concepts   ${stats.concepts} (${stats.labels} labels, ${stats.atoms} atoms)\n`)
    process.stdout.write(`delivery   ${stats.delivery}\n`)
    process.stdout.write(`session    ${stats.session.active.session_id} (${stats.session.active.source})\n`)
  }
  return 0
}

async function commandRemember(config: MemoryConfig, positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const content = positionals.join(' ').trim()
  if (!content) throw new MemError('E_ARGS', 'remember needs content')
  const facets = flagString(flags, 'facets')?.split(',').map((atom) => atom.trim()).filter(Boolean)
  const service = await MemoryService.open(config)
  const result = await service.write({
    content,
    facets,
    label: flagString(flags, 'label'),
    pin: flagBoolean(flags, 'pin'),
  })
  service.close()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

async function commandRecall(config: MemoryConfig, positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const query = positionals.join(' ').trim()
  if (!query) throw new MemError('E_ARGS', 'recall needs a query')
  const k = Number.parseInt(flagString(flags, 'k') ?? '5', 10)
  const service = await MemoryService.open(config)
  const result = await service.search({ query, k })
  service.close()
  if (flagBoolean(flags, 'json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }
  for (const candidate of result.candidates) {
    process.stdout.write(`${candidate.memory_id}  ${candidate.score.toFixed(4)}  [${candidate.channels.join(',')}]  ${candidate.title}\n`)
  }
  return 0
}

async function commandGaze(config: MemoryConfig, positionals: string[], _flags: Record<string, string | boolean>): Promise<number> {
  const [memoryId, gaze] = positionals
  if (!memoryId || (gaze !== 'up' && gaze !== 'none')) throw new MemError('E_ARGS', 'usage: gaze <memory_id> up|none')
  const service = await MemoryService.open(config)
  const result = await service.gaze({ memory_id: memoryId, gaze })
  service.close()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

async function commandIndex(config: MemoryConfig, positionals: string[], _flags: Record<string, string | boolean>): Promise<number> {
  const action = positionals[0]
  if (action !== 'rebuild') throw new MemError('E_ARGS', 'usage: index rebuild')
  const service = await MemoryService.open(config)
  const result = await service.rebuild()
  service.close()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

async function commandSession(config: MemoryConfig, positionals: string[], _flags: Record<string, string | boolean>): Promise<number> {
  const [action, sessionId] = positionals
  if (action !== 'bind' && action !== 'status') throw new MemError('E_ARGS', 'usage: session bind <id> | session status')
  const service = await MemoryService.open(config)
  const result = service.session(action, sessionId)
  service.close()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

async function commandHook(config: MemoryConfig, positionals: string[]): Promise<number> {
  const event = positionals[0]
  if (event !== 'user-prompt') throw new MemError('E_ARGS', 'usage: hook user-prompt')
  const empty = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '' } }
  try {
    const payload = await readStdinJson()
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : ''
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : ''
    if (!prompt || isDuplicateHook(config, sessionId, prompt)) {
      process.stdout.write(`${JSON.stringify(empty)}\n`)
      return 0
    }
    const service = await MemoryService.open(config)
    try {
      if (sessionId) service.session('bind', sessionId)
      const context = await service.context({ budget: config.hook.budgetTokens })
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context.plan.text },
        })}\n`,
      )
    } finally {
      service.close()
    }
  } catch (error) {
    process.stderr.write(`memory-mcp hook: ${isMemError(error) ? error.message : String(error)}\n`)
    process.stdout.write(`${JSON.stringify(empty)}\n`)
  }
  return 0
}

async function commandAdapt(config: MemoryConfig, positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const profileId = positionals[0]
  if (!profileId) throw new MemError('E_ARGS', 'usage: adapt <profile> [--profile-name web] [--scope profile|global]')
  const harness = await import('../harness/index.ts')
  const profile = harness.loadProfile(profileId, PROJECT_ROOT)
  const scope = (flagString(flags, 'scope') as 'profile' | 'global' | undefined) ?? 'profile'
  const result = harness.installHarness(profile, {
    memoryHome: config.home,
    dshHome: flagString(flags, 'dsh-home') ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    profileName: flagString(flags, 'profile-name') ?? 'web',
    scope,
    nodeBinary: flagString(flags, 'node') ?? process.execPath,
    serverEntry: SERVER_ENTRY,
    workspaceRoot: flagString(flags, 'workspace') ?? process.cwd(),
    withHooks: flagBoolean(flags, 'with-hooks'),
    dryRun: flagBoolean(flags, 'dry-run'),
    verify: !flagBoolean(flags, 'no-verify'),
  })
  process.stdout.write(`${JSON.stringify({ manifest: result.manifest, dryRun: result.dryRun }, null, 2)}\n`)
  return 0
}

async function commandDoctor(config: MemoryConfig, positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const profileId = positionals[0]
  if (!profileId) throw new MemError('E_ARGS', 'usage: doctor <profile>')
  const harness = await import('../harness/index.ts')
  const profile = harness.loadProfile(profileId, PROJECT_ROOT)

  // The generated patch sets MEMORY_DELIVERY for the server process. `doctor`
  // must inspect the runtime that configuration would produce, not the shell's
  // default, or the degradation comparison is meaningless.
  const manifestPath = join(config.harnessDir, profileId, 'manifest.json')
  let delivery = config.delivery
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { delivery?: typeof delivery }
      if (manifest.delivery) delivery = manifest.delivery
    } catch {
      // keep the shell default; the manifest check will report the problem
    }
  }
  const runtimeConfig = loadConfig({ home: config.home, delivery })
  const service = await MemoryService.open(runtimeConfig)
  const stats = service.stats()
  const instructions = composeServerInstructions(runtimeConfig)
  try {
    const report = await harness.runDoctor(profile, {
      memoryHome: config.home,
      dshHome: flagString(flags, 'dsh-home') ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'),
      profileName: flagString(flags, 'profile-name') ?? 'web',
      manifestPath,
      runtime: { delivery: stats.delivery, degraded: stats.degraded },
      handshake: async () => mcpHandshake(service, { instructions }),
      hookSmoke: async () => {
        const context = await service.context({ budget: runtimeConfig.hook.budgetTokens })
        return { ok: context.plan.text.length >= 0 }
      },
    })
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return report.ok ? 0 : 1
  } finally {
    service.close()
  }
}

async function commandUninstall(config: MemoryConfig, positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const profileId = positionals[0]
  if (!profileId) throw new MemError('E_ARGS', 'usage: uninstall <profile>')
  const harness = await import('../harness/index.ts')
  const result = harness.uninstallHarness(join(config.harnessDir, profileId, 'manifest.json'))
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

async function commandHarness(_config: MemoryConfig, _positionals: string[]): Promise<number> {
  const { readdirSync } = await import('node:fs')
  const dir = join(PROJECT_ROOT, 'harnesses')
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  for (const entry of entries) process.stdout.write(`${entry}\n`)
  return 0
}

async function readStdinJson(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * Hook idempotency: a retried hook invocation with the same prompt must not
 * inject the block twice.
 */
function isDuplicateHook(config: MemoryConfig, sessionId: string, prompt: string): boolean {
  const file = join(config.stateDir, 'hook-dedupe.json')
  const hash = sha256Hex(`${sessionId}\n${prompt}`)
  const raw = readTextIfExists(file)
  if (raw) {
    try {
      const previous = JSON.parse(raw) as { hash?: string; at?: string }
      if (previous.hash === hash && previous.at) {
        const age = Date.now() - Date.parse(previous.at)
        if (Number.isFinite(age) && age >= 0 && age <= config.hook.dedupWindowMs) return true
      }
    } catch {
      // fall through and overwrite
    }
  }
  ensureDir(config.stateDir)
  atomicWrite(file, `${JSON.stringify({ hash, at: new Date().toISOString() })}\n`)
  return false
}

function printHelp(): void {
  process.stdout.write(`memory-mcp ${VERSION}

usage:
  memory-mcp init [--home <dir>]
  memory-mcp serve --transport stdio
  memory-mcp status [--json]
  memory-mcp remember <text> [--facets a,b] [--label name] [--pin]
  memory-mcp recall <query> [--k 5] [--json]
  memory-mcp gaze <memory_id> up|none
  memory-mcp index rebuild
  memory-mcp session bind <id> | session status
  memory-mcp hook user-prompt            (reads JSON on stdin, prints hookSpecificOutput)
  memory-mcp adapt <profile> [--profile-name web] [--scope profile|global] [--dsh-home <dir>] [--with-hooks] [--dry-run]
  memory-mcp doctor <profile> [--profile-name web] [--dsh-home <dir>]
  memory-mcp uninstall <profile>
  memory-mcp harness
`)
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    const memError = isMemError(error) ? error : new MemError('E_ARGS', error instanceof Error ? error.message : String(error))
    process.stderr.write(`${JSON.stringify(memError.toJSON(), null, 2)}\n`)
    process.exitCode = 1
  })
