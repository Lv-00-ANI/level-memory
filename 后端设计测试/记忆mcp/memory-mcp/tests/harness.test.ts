import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { HarnessCapabilities, HarnessProfile, Manifest } from '../src/core/types.ts'
import { isMemError } from '../src/core/errors.ts'
import { sha256Hex } from '../src/core/hash.ts'
import * as harness from '../src/harness/index.ts'

interface CleanupContext {
  after(fn: () => void): void
}

function tempRoot(t: CleanupContext): string {
  const root = mkdtempSync(join(process.cwd(), '.tmp-harness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const BASE_CHANNELS: HarnessCapabilities['channels'] = {
  tools: true,
  instructions: 'mcp-server-instructions',
  resources: true,
  systemPromptSegment: false,
  projection: false,
  hookContext: false,
  cacheUsage: false,
}

function capabilities(overrides: Partial<HarnessCapabilities['channels']> = {}): HarnessCapabilities {
  return {
    discovery: 'cordis-patch',
    transport: ['stdio'],
    channels: { ...BASE_CHANNELS, ...overrides },
    toolNaming: { pattern: 'mcp__{server}__{tool}', maxLen: 64, charset: '[A-Za-z0-9_-]' },
    envPolicy: { scrub: [], allow: [] },
    lifecycle: 'plugin-managed',
    verification: ['file-parse'],
  }
}

function mutated(base: HarnessProfile, fn: (copy: any) => void): unknown {
  const copy = structuredClone(base) as any
  fn(copy)
  return copy
}

function dshProfile(): HarnessProfile {
  return harness.loadProfile('dsh')
}

interface InstallFixture {
  root: string
  memoryHome: string
  dshHome: string
  targetPath: string
  opts: harness.InstallOptions
}

function installFixture(t: CleanupContext, overrides: Partial<harness.InstallOptions> = {}): InstallFixture {
  const root = tempRoot(t)
  const memoryHome = join(root, 'memory')
  const dshHome = join(root, 'dsh')
  const opts: harness.InstallOptions = {
    memoryHome,
    dshHome,
    profileName: 'web',
    scope: 'profile',
    nodeBinary: process.execPath,
    serverEntry: join(process.cwd(), 'src', 'cli', 'index.ts'),
    workspaceRoot: process.cwd(),
    withHooks: false,
    dryRun: false,
    verify: false,
    ...overrides,
  }
  return { root, memoryHome, dshHome, targetPath: join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), opts }
}

// ---------------------------------------------------------------------------
// profile
// ---------------------------------------------------------------------------

test('shipped dsh profile loads and validates', () => {
  const profile = dshProfile()
  assert.equal(profile.id, 'dsh')
  assert.equal(profile.tier, 'T2')
  assert.equal(profile.capabilities.channels.hookContext, true)
  assert.equal(profile.capabilities.channels.systemPromptSegment, false)
  assert.equal(profile.capabilities.discovery, 'cordis-patch')
  assert.equal(profile.entry.serverName, 'memory')
  assert.equal(profile.targets.length, 2)
  assert.deepEqual(harness.validateProfile(profile), [])
})

test('profile validation reports missing, enum, tier and template errors', () => {
  const base = dshProfile()

  assert.ok(harness.validateProfile(mutated(base, (copy) => delete copy.entry)).length > 0)
  assert.ok(harness.validateProfile(mutated(base, (copy) => (copy.tier = 'T9'))).length > 0)
  assert.ok(harness.validateProfile(mutated(base, (copy) => (copy.capabilities.transport = ['websocket']))).length > 0)
  assert.ok(harness.validateProfile(mutated(base, (copy) => (copy.capabilities.discovery = 'magic'))).length > 0)
  assert.ok(
    harness.validateProfile(mutated(base, (copy) => (copy.capabilities.channels.hookContext = false))).length > 0,
    'T2 without hookContext must be rejected',
  )
  assert.ok(
    harness.validateProfile(
      mutated(base, (copy) => {
        copy.tier = 'T0'
        copy.capabilities.channels.tools = true
        copy.capabilities.channels.instructions = 'none'
      }),
    ).length > 0,
    'T0 must be static-only',
  )
  assert.ok(
    harness.validateProfile(mutated(base, (copy) => (copy.targets[0].path = 'profiles/{foo}/cordis.patch.yml'))).length > 0,
  )
  assert.ok(
    harness.validateProfile(mutated(base, (copy) => (copy.capabilities.transport = ['streamable-http']))).length > 0,
    'defaults.transport must be listed in capabilities.transport',
  )
  assert.ok(harness.validateProfile(mutated(base, (copy) => (copy.schemaVersion = 2))).length > 0)
  assert.ok(harness.validateProfile({ tier: 'T2' }).length > 0)
})

test('unknown profile fields are tolerated but unknown enums are not', () => {
  const base = dshProfile()
  assert.deepEqual(
    harness.validateProfile(
      mutated(base, (copy) => {
        copy.futureField = { anything: true }
        copy.capabilities.channels.futureChannel = true
      }),
    ),
    [],
  )
})

test('expandTarget supports {profile}/{home} and rejects unknown placeholders', () => {
  const profile = dshProfile()
  const dshHome = join(process.cwd(), '.tmp-dsh-home')
  const path = harness.expandTarget(profile, profile.targets[0]!, { dshHome, profileName: 'web' })
  assert.ok(path.endsWith(join('profiles', 'web', 'cordis.patch.yml')))
  assert.ok(path.startsWith(dshHome))

  assert.throws(
    () => harness.expandTarget(profile, { scope: 'profile', path: 'x/{nope}.yml' }, { dshHome, profileName: 'web' }),
    (error: unknown) => isMemError(error) && error.code === 'E_PROFILE',
  )
})

test('compareVersions / satisfiesRange handle prereleases', () => {
  assert.ok(harness.compareVersions('0.2.0-rc.1', '0.2.0') < 0)
  assert.ok(harness.compareVersions('0.2.0', '0.2.0-rc.9') > 0)
  assert.equal(harness.compareVersions('1.2.3', '1.2.3'), 0)
  assert.equal(harness.satisfiesRange('>=0.2.0-rc.0 <1.0.0', '0.3.4'), true)
  assert.equal(harness.satisfiesRange('>=0.2.0-rc.0 <1.0.0', '1.0.0'), false)
  assert.equal(harness.satisfiesRange('=1.2.3', '1.2.3'), true)
  assert.throws(() => harness.satisfiesRange('~1.2', '1.2.3'))
})

// ---------------------------------------------------------------------------
// planner
// ---------------------------------------------------------------------------

test('planner: systemPromptSegment → segment', () => {
  const plan = harness.planDelivery(capabilities({ systemPromptSegment: true, hookContext: true }))
  assert.equal(plan.delivery, 'segment')
  assert.deepEqual(plan.applied, ['TAIL_APPEND', 'S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE'])
  assert.deepEqual(
    plan.degraded.map((item) => item.requested),
    ['RETROACTIVE_INSERT'],
  )
  assert.equal(plan.degraded[0]!.missingChannel, 'projection')
})

test('planner: hookContext → hook-tail with three segment degradations', () => {
  const plan = harness.planDelivery(capabilities({ hookContext: true }))
  assert.equal(plan.delivery, 'hook-tail')
  assert.deepEqual(plan.applied, ['TAIL_APPEND'])
  assert.equal(plan.degraded.length, 4)
  for (const requested of ['S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE']) {
    const degradation = plan.degraded.find((item) => item.requested === requested)
    assert.ok(degradation)
    assert.equal(degradation.applied, 'TAIL_APPEND')
    assert.equal(degradation.missingChannel, 'system-prompt-segment')
  }
  const retro = plan.degraded.find((item) => item.requested === 'RETROACTIVE_INSERT')
  assert.equal(retro?.missingChannel, 'projection')
})

test('planner: neither channel → tail', () => {
  const plan = harness.planDelivery(capabilities())
  assert.equal(plan.delivery, 'tail')
  assert.deepEqual(plan.applied, ['TAIL_APPEND'])
  assert.equal(plan.degraded.length, 4)
})

// ---------------------------------------------------------------------------
// YAML emitter
// ---------------------------------------------------------------------------

test('toYaml renders block structures, quotes strings, and ends with newline', () => {
  const yaml = harness.toYaml({
    name: "it's",
    enabled: true,
    count: 3,
    nothing: null,
    emptyObject: {},
    emptyArray: [],
    items: ['a', { id: 'x', flags: [true, false] }],
  })
  assert.equal(
    yaml,
    [
      "name: 'it''s'",
      'enabled: true',
      'count: 3',
      'nothing: null',
      'emptyObject: {}',
      'emptyArray: []',
      'items:',
      "  - 'a'",
      "  - id: 'x'",
      '    flags:',
      '      - true',
      '      - false',
      '',
    ].join('\n'),
  )
  assert.ok(yaml.endsWith('\n'))
})

test('toYaml keeps 2-space indentation for nested objects and arrays', () => {
  const yaml = harness.toYaml([{ insert: [{ id: 'a', config: { env: { MEMORY_HOME: 'C:\\h' } } }] }])
  assert.equal(
    yaml,
    ["- insert:", "    - id: 'a'", '      config:', '        env:', "          MEMORY_HOME: 'C:\\h'", ''].join('\n'),
  )
})

// ---------------------------------------------------------------------------
// emitters
// ---------------------------------------------------------------------------

test('DSH patch JSON is authoritative and carries the expected entry', () => {
  const profile = dshProfile()
  const patch = harness.buildDshPatch(profile, {
    nodeBinary: 'C:\\node.exe',
    serverEntry: 'C:\\repo\\src\\cli\\index.ts',
    workspaceRoot: 'C:\\repo',
    memoryHome: 'C:\\home',
    delivery: 'hook-tail',
  })
  const ir = JSON.parse(patch.json) as Array<{ insert: Array<Record<string, any>> }>
  assert.equal(patch.yaml, harness.toYaml(ir))
  assert.equal(ir[0]!.insert.length, 1)
  const entry = ir[0]!.insert[0]!
  assert.equal(entry.id, 'memory-mcp')
  assert.equal(entry.name, '@deepseek-ai/dsh-mcp-client')
  assert.equal(entry.config.serverName, 'memory')
  assert.equal(entry.config.transport, 'stdio')
  assert.equal(entry.config.command, 'C:\\node.exe')
  assert.deepEqual(entry.config.args, ['C:\\repo\\src\\cli\\index.ts', 'serve', '--stdio'])
  assert.equal(entry.config.cwd, 'C:\\repo')
  assert.equal(entry.config.env.MEMORY_HOME, 'C:\\home')
  assert.equal(entry.config.env.MEMORY_DELIVERY, 'hook-tail')
  assert.equal(entry.config.env.MEMORY_MCP_INSTRUCTIONS, harness.instructionsPathFor(profile, 'C:\\home'))
  assert.equal(entry.config.toolCallTimeoutMs, 60000)
  assert.equal(entry.config.maxInstructionBytes, 32768)
  assert.equal(entry.config.failOnStartupError, false)

  const withHooks = harness.buildDshPatch(profile, {
    nodeBinary: 'C:\\node.exe',
    serverEntry: 'C:\\repo\\src\\cli\\index.ts',
    workspaceRoot: 'C:\\repo',
    memoryHome: 'C:\\home',
    delivery: 'hook-tail',
    hooksConfigPath: 'C:\\home\\harness\\dsh\\hooks.json',
  })
  const hooked = JSON.parse(withHooks.json) as Array<{ insert: Array<Record<string, any>> }>
  assert.equal(hooked[0]!.insert.length, 2)
  assert.equal(hooked[0]!.insert[1]!.name, '@deepseek-ai/dsh-hooks-claude-code')
  assert.equal(hooked[0]!.insert[1]!.config.configPath, 'C:\\home\\harness\\dsh\\hooks.json')
})

test('hooks.json is parseable and invokes the hook subcommand', () => {
  const document = JSON.parse(
    harness.buildHooksJson({ nodeBinary: 'C:\\node.exe', serverEntry: 'C:\\repo\\src\\cli\\index.ts' }),
  ) as any
  const hook = document.hooks.UserPromptSubmit[0].hooks[0]
  assert.equal(hook.type, 'command')
  assert.equal(hook.timeout, 10)
  assert.match(hook.command, /hook user-prompt$/)
  assert.match(hook.command, /"C:\\node\.exe"/)
})

test('generic mcp.json uses the mcpServers shape', () => {
  const profile = dshProfile()
  const document = JSON.parse(
    harness.buildMcpJson(profile, {
      nodeBinary: 'C:\\node.exe',
      serverEntry: 'C:\\repo\\src\\cli\\index.ts',
      workspaceRoot: 'C:\\repo',
      memoryHome: 'C:\\home',
      delivery: 'tail',
    }),
  ) as any
  const server = document.mcpServers[profile.entry.serverName]
  assert.equal(server.command, 'C:\\node.exe')
  assert.deepEqual(server.args, ['C:\\repo\\src\\cli\\index.ts', 'serve', '--stdio'])
  assert.equal(server.env.MEMORY_DELIVERY, 'tail')
})

test('instructions are static, byte-identical across calls, and within the cap', () => {
  const profile = dshProfile()
  const first = harness.composeInstructions(profile)
  const second = harness.composeInstructions(profile)
  assert.equal(first, second)
  assert.ok(Buffer.byteLength(first, 'utf8') <= 32768)
  assert.doesNotMatch(first, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.match(first, /memory_write/)
  assert.match(first, /UserPromptSubmit/)
})

// ---------------------------------------------------------------------------
// install / uninstall
// ---------------------------------------------------------------------------

test('install writes the target when it does not exist', (t) => {
  const fixture = installFixture(t)
  const result = harness.installHarness(dshProfile(), fixture.opts)
  assert.equal(result.dryRun, false)
  assert.equal(existsSync(fixture.targetPath), true)
  const content = readFileSync(fixture.targetPath, 'utf8')
  assert.ok(content.startsWith('- insert:'))
  assert.equal(result.manifest.blockSha256, sha256Hex(content))
  assert.equal(result.manifest.targetBeforeSha256, null)
  assert.equal(result.manifest.delivery, 'hook-tail')
  assert.equal(result.manifest.degraded.length, 4)
  for (const artifact of result.artifacts) {
    assert.equal(existsSync(artifact.path), true, `missing artifact ${artifact.kind}`)
    assert.equal(sha256Hex(readFileSync(artifact.path, 'utf8')), artifact.sha256)
  }
  const manifest = JSON.parse(
    readFileSync(join(fixture.memoryHome, 'harness', 'dsh', 'manifest.json'), 'utf8'),
  ) as Manifest
  assert.equal(manifest.blockSha256, result.manifest.blockSha256)
  assert.ok(manifest.artifacts.some((item) => item.kind === 'target'))
})

test('install replaces an empty [] target and uninstall restores it from backup', (t) => {
  const fixture = installFixture(t)
  mkdirSync(join(fixture.dshHome, 'profiles', 'web'), { recursive: true })
  writeFileSync(fixture.targetPath, '[]\n', 'utf8')
  const result = harness.installHarness(dshProfile(), fixture.opts)
  const installed = readFileSync(fixture.targetPath, 'utf8')
  assert.notEqual(installed.trim(), '[]')
  assert.ok(installed.includes('- insert:'))
  assert.equal(result.manifest.blockSha256, sha256Hex(installed))
  assert.equal(result.manifest.targetBeforeSha256, sha256Hex('[]\n'))
  assert.equal(result.manifest.degraded.length, 4)

  const uninstalled = harness.uninstallHarness(join(fixture.memoryHome, 'harness', 'dsh', 'manifest.json'))
  assert.equal(uninstalled.removed, true)
  assert.equal(uninstalled.restored, true)
  assert.equal(readFileSync(fixture.targetPath, 'utf8'), '[]\n')
})

test('install appends to an existing block sequence without rewriting user lines', (t) => {
  const fixture = installFixture(t)
  const existing = "# user's own patch\n- insert:\n    - id: other\n      name: '@example/other'\n"
  mkdirSync(join(fixture.dshHome, 'profiles', 'web'), { recursive: true })
  writeFileSync(fixture.targetPath, existing, 'utf8')
  const result = harness.installHarness(dshProfile(), fixture.opts)
  const installed = readFileSync(fixture.targetPath, 'utf8')
  assert.ok(installed.startsWith(existing))
  assert.equal(installed.split('- insert:').length - 1, 2)
  assert.equal(result.manifest.targetBeforeSha256, sha256Hex(existing))

  const patchJson = join(fixture.memoryHome, 'harness', 'dsh', 'cordis.patch.json')
  const block = harness.toYaml(JSON.parse(readFileSync(patchJson, 'utf8')))
  assert.equal(result.manifest.blockSha256, sha256Hex(block))

  const uninstalled = harness.uninstallHarness(join(fixture.memoryHome, 'harness', 'dsh', 'manifest.json'))
  assert.equal(uninstalled.removed, true)
  assert.equal(uninstalled.restored, false)
  const after = readFileSync(fixture.targetPath, 'utf8')
  assert.equal(after, existing)
  assert.doesNotMatch(after, /memory-mcp/)
})

test('install refuses a multi-line flow sequence', (t) => {
  const fixture = installFixture(t)
  const existing = "[\n  { id: 'other' }\n]\n"
  mkdirSync(join(fixture.dshHome, 'profiles', 'web'), { recursive: true })
  writeFileSync(fixture.targetPath, existing, 'utf8')
  assert.throws(
    () => harness.installHarness(dshProfile(), fixture.opts),
    (error: unknown) => isMemError(error) && error.code === 'E_PROFILE',
  )
  assert.equal(readFileSync(fixture.targetPath, 'utf8'), existing)
})

test('dry run computes artifacts without writing anything', (t) => {
  const fixture = installFixture(t)
  const result = harness.installHarness(dshProfile(), { ...fixture.opts, dryRun: true })
  assert.equal(result.dryRun, true)
  assert.equal(existsSync(fixture.targetPath), false)
  assert.equal(existsSync(join(fixture.memoryHome, 'harness')), false)
  assert.ok(result.artifacts.every((artifact) => artifact.content.length > 0))
})

test('failed dsh --dump-config verification rolls the target back', (t) => {
  const fixture = installFixture(t)
  const existing = '- insert:\n    - id: other\n'
  mkdirSync(join(fixture.dshHome, 'profiles', 'web'), { recursive: true })
  writeFileSync(fixture.targetPath, existing, 'utf8')
  assert.throws(
    () =>
      harness.installHarness(dshProfile(), {
        ...fixture.opts,
        verify: true,
        dumpConfig: () => ({ ok: false, detail: 'boom' }),
      }),
    (error: unknown) => isMemError(error) && error.code === 'E_PROFILE',
  )
  assert.equal(readFileSync(fixture.targetPath, 'utf8'), existing)
  assert.equal(existsSync(join(fixture.memoryHome, 'harness', 'dsh', 'manifest.json')), false)
})

test('install/uninstall of a generic mcp-json profile', (t) => {
  const root = tempRoot(t)
  const generic = structuredClone(dshProfile())
  generic.id = 'generic'
  generic.tier = 'T1'
  generic.capabilities.discovery = 'mcp-json'
  generic.capabilities.channels.hookContext = false
  generic.capabilities.channels.tools = true
  generic.targets = [{ scope: 'profile', path: 'mcp/mcp.json' }]
  generic.verify = { dumpConfig: false, handshake: true }

  const memoryHome = join(root, 'memory')
  const dshHome = join(root, 'dsh')
  const result = harness.installHarness(generic, {
    memoryHome,
    dshHome,
    profileName: 'web',
    scope: 'profile',
    nodeBinary: process.execPath,
    serverEntry: join(process.cwd(), 'src', 'cli', 'index.ts'),
    workspaceRoot: process.cwd(),
    withHooks: false,
    dryRun: false,
    verify: false,
  })
  const target = join(dshHome, 'mcp', 'mcp.json')
  const document = JSON.parse(readFileSync(target, 'utf8')) as any
  assert.ok(document.mcpServers.memory)
  assert.equal(result.manifest.blockSha256, sha256Hex(JSON.stringify(document.mcpServers.memory)))

  const uninstalled = harness.uninstallHarness(result.manifest)
  assert.equal(uninstalled.removed, true)
  assert.equal(existsSync(target), false)
})

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

test('doctor passes for a fresh install when probes succeed', async (t) => {
  const fixture = installFixture(t)
  const profile = dshProfile()
  harness.installHarness(profile, fixture.opts)
  const result = await harness.runDoctor(profile, {
    memoryHome: fixture.memoryHome,
    dshHome: fixture.dshHome,
    profileName: 'web',
    runtime: {
      delivery: 'hook-tail',
      degraded: ['S0_REPLACE→TAIL_APPEND', 'S1_REPLACE→TAIL_APPEND', 'SLOT_REPLACE→TAIL_APPEND'],
    },
    handshake: () => ({ ok: true, detail: 'initialize ok' }),
    hookSmoke: () => ({ ok: true, detail: 'additionalContext ok' }),
    dumpConfig: () => ({ ok: true, detail: 'ok' }),
  })
  assert.equal(result.ok, true, JSON.stringify(result.checks))
  assert.equal(result.checks.length, 7)
  assert.ok(result.checks.every((item) => item.status === 'pass'))
})

test('doctor detects target tampering and skipped probes', async (t) => {
  const fixture = installFixture(t)
  const profile = dshProfile()
  harness.installHarness(profile, fixture.opts)
  writeFileSync(fixture.targetPath, '- insert:\n    - id: tampered\n', 'utf8')
  const result = await harness.runDoctor(profile, {
    memoryHome: fixture.memoryHome,
    dshHome: fixture.dshHome,
    profileName: 'web',
  })
  assert.equal(result.ok, false)
  const manifestCheck = result.checks.find((item) => item.id === 'manifest')
  assert.equal(manifestCheck?.status, 'fail')
  assert.equal(result.checks.find((item) => item.id === 'mcp-handshake')?.status, 'skip')
  assert.equal(result.checks.find((item) => item.id === 'hook-smoke')?.status, 'skip')
  assert.equal(result.checks.find((item) => item.id === 'dump-config')?.status, 'skip')
})

test('doctor flags a degradation mismatch against runtime stats', async (t) => {
  const fixture = installFixture(t)
  const profile = dshProfile()
  harness.installHarness(profile, fixture.opts)
  const result = await harness.runDoctor(profile, {
    memoryHome: fixture.memoryHome,
    dshHome: fixture.dshHome,
    profileName: 'web',
    runtime: { delivery: 'tail', degraded: [] },
  })
  assert.equal(result.ok, false)
  assert.equal(result.checks.find((item) => item.id === 'degraded')?.status, 'fail')
})
