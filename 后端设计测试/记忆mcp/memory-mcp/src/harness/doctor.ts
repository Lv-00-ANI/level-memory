import { accessSync, constants } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HarnessProfile, Manifest } from '../core/types.ts'
import { readTextIfExists } from '../core/fsx.ts'
import { sha256Hex } from '../core/hash.ts'
import { expandTarget, validateProfile } from './profile.ts'
import { planDelivery } from './planner.ts'
import { toYaml } from './emit/yaml.ts'

/**
 * `doctor` verifies an installed frontend. It never spawns processes or talks
 * to the network itself: the MCP handshake, hook smoke test and
 * `dsh --dump-config` are injected callbacks, which keeps the seven checks
 * deterministic and testable (design §5.6).
 */

export type DoctorStatus = 'pass' | 'fail' | 'skip'

export interface DoctorCheck {
  id: string
  status: DoctorStatus
  detail: string
}

export interface DoctorResult {
  ok: boolean
  checks: DoctorCheck[]
}

export interface DoctorRuntimeStats {
  delivery: string
  degraded: string[]
}

export interface DoctorOptions {
  memoryHome: string
  dshHome?: string
  profileName?: string
  scope?: 'profile' | 'global'
  manifestPath?: string
  manifest?: Manifest
  /** MCP initialize + tools/list + one memory_stats round trip. */
  handshake?: () => unknown
  /** `hook user-prompt` smoke test. */
  hookSmoke?: () => unknown
  /** `dsh --dump-config --profile <p>`; absent means "not installed". */
  dumpConfig?: (args: { profileName: string; dshHome?: string }) => unknown
  /** `memory_stats` payload, or a function returning it. */
  runtime?: DoctorRuntimeStats | (() => DoctorRuntimeStats)
}

const INJECTION_OPS = [
  'RETROACTIVE_INSERT',
  'TAIL_APPEND',
  'SLOT_REPLACE',
  'S0_REPLACE',
  'S1_REPLACE',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    const parent = dirname(path)
    if (parent === path) return false
    return writable(parent)
  }
}

function probeResult(value: unknown): { ok: boolean; detail: string } {
  if (typeof value === 'boolean') return { ok: value, detail: value ? 'ok' : 'probe returned false' }
  if (typeof value === 'number') return { ok: value === 0, detail: `exit code ${value}` }
  if (isRecord(value) && typeof value.ok === 'boolean') {
    return { ok: value.ok, detail: typeof value.detail === 'string' ? value.detail : value.ok ? 'ok' : 'probe failed' }
  }
  return { ok: true, detail: 'probe completed' }
}

function manifestArtifactsMismatch(manifest: Manifest): string[] {
  const problems: string[] = []
  for (const artifact of manifest.artifacts) {
    const text = readTextIfExists(artifact.path)
    if (text === null) {
      problems.push(`missing artifact ${artifact.kind}: ${artifact.path}`)
      continue
    }
    if (sha256Hex(text) !== artifact.sha256) {
      problems.push(`hash mismatch ${artifact.kind}: ${artifact.path}`)
    }
  }
  return problems
}

function blockPresent(manifest: Manifest): boolean {
  const target = readTextIfExists(manifest.targetPath)
  if (target === null) return false

  const patchArtifact = manifest.artifacts.find((item) => item.kind === 'cordis.patch.json')
  if (patchArtifact !== undefined) {
    const text = readTextIfExists(patchArtifact.path)
    if (text === null || sha256Hex(text) !== patchArtifact.sha256) return false
    try {
      const block = toYaml(JSON.parse(text))
      return sha256Hex(block) === manifest.blockSha256 && target.includes(block)
    } catch {
      return false
    }
  }

  const mcpArtifact = manifest.artifacts.find((item) => item.kind === 'mcp.json')
  if (mcpArtifact !== undefined) {
    const text = readTextIfExists(mcpArtifact.path)
    if (text === null || sha256Hex(text) !== mcpArtifact.sha256) return false
    try {
      const document = JSON.parse(text) as Record<string, unknown>
      const servers = document.mcpServers as Record<string, unknown>
      const config = servers[manifest.serverName]
      return sha256Hex(JSON.stringify(config)) === manifest.blockSha256 && target.includes(manifest.serverName)
    } catch {
      return false
    }
  }
  return false
}

/**
 * The runtime (`MemoryService.stats()`) reports the degradations that changed a
 * *placement* (S0/S1/slot → tail). `RETROACTIVE_INSERT` is unavailable by
 * definition and is tracked in the manifest but not echoed by the runtime, so
 * the consistency check compares the placement degradations only.
 */
function degradedPairs(entries: string[]): Set<string> {
  const pairs = new Set<string>()
  for (const entry of entries) {
    const found = INJECTION_OPS.filter((op) => op !== 'RETROACTIVE_INSERT')
      .map((op) => ({ op, index: entry.indexOf(op) }))
      .filter((item) => item.index >= 0)
      .sort((left, right) => left.index - right.index)
    if (found.length >= 2) pairs.add(`${found[0]!.op}->${found[1]!.op}`)
  }
  return pairs
}

function expectedPairs(manifest: Manifest): Set<string> {
  return new Set(
    manifest.degraded
      .filter((item) => item.requested !== 'RETROACTIVE_INSERT')
      .map((item) => `${item.requested}->${item.applied}`),
  )
}

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false
  for (const item of left) if (!right.has(item)) return false
  return true
}

function formatSet(value: Set<string>): string {
  return `[${[...value].sort().join(', ')}]`
}

function loadManifest(profile: HarnessProfile, opts: DoctorOptions): { manifest: Manifest | null; path: string; error?: string } {
  if (opts.manifest !== undefined) return { manifest: opts.manifest, path: opts.manifestPath ?? '(injected)' }
  const path = opts.manifestPath ?? join(opts.memoryHome, 'harness', profile.id, 'manifest.json')
  const text = readTextIfExists(path)
  if (text === null) return { manifest: null, path, error: 'manifest.json not found; run adapt/install first' }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return { manifest: null, path, error: 'manifest root must be an object' }
    return { manifest: parsed as unknown as Manifest, path }
  } catch (error) {
    return { manifest: null, path, error: `manifest is not valid JSON: ${errorMessage(error)}` }
  }
}

async function check(id: string, fn: () => Promise<{ status: DoctorStatus; detail: string }> | { status: DoctorStatus; detail: string }): Promise<DoctorCheck> {
  try {
    const result = await fn()
    return { id, status: result.status, detail: result.detail }
  } catch (error) {
    return { id, status: 'fail', detail: errorMessage(error) }
  }
}

export async function runDoctor(profile: HarnessProfile, opts: DoctorOptions): Promise<DoctorResult> {
  const checks: DoctorCheck[] = []

  checks.push(
    await check('profile', () => {
      const errors = validateProfile(profile)
      return errors.length === 0
        ? { status: 'pass', detail: `profile ${profile.id} (${profile.tier}) is valid` }
        : { status: 'fail', detail: errors.join('; ') }
    }),
  )

  checks.push(
    await check('target', () => {
      if (opts.dshHome === undefined || opts.dshHome.trim() === '') {
        return { status: 'skip', detail: 'dshHome not provided; cannot resolve the install target' }
      }
      const scope = opts.scope ?? 'profile'
      const target = profile.targets.find((item) => item.scope === scope)
      if (target === undefined) return { status: 'fail', detail: `profile has no target for scope ${scope}` }
      const path = expandTarget(profile, target, { dshHome: opts.dshHome, profileName: opts.profileName ?? 'web' })
      return writable(path)
        ? { status: 'pass', detail: `target is writable: ${path}` }
        : { status: 'fail', detail: `target is not writable: ${path}` }
    }),
  )

  checks.push(
    await check('manifest', () => {
      const loaded = loadManifest(profile, opts)
      if (loaded.manifest === null) return { status: 'fail', detail: `${loaded.error ?? 'manifest unavailable'} (${loaded.path})` }
      const manifest = loaded.manifest
      if (manifest.profile !== profile.id) {
        return { status: 'fail', detail: `manifest profile ${manifest.profile} != ${profile.id}` }
      }
      const problems = manifestArtifactsMismatch(manifest)
      if (!blockPresent(manifest)) problems.push('installed block not found in target (or block hash changed)')
      return problems.length === 0
        ? { status: 'pass', detail: `${manifest.artifacts.length} artifact hash(es) match ${loaded.path}` }
        : { status: 'fail', detail: problems.join('; ') }
    }),
  )

  checks.push(
    await check('degraded', async () => {
      const source = opts.runtime
      if (source === undefined) return { status: 'skip', detail: 'runtime stats not provided' }
      const runtime = typeof source === 'function' ? source() : source
      const loaded = loadManifest(profile, opts)
      if (loaded.manifest === null) return { status: 'fail', detail: 'manifest unavailable; cannot compare degradations' }
      const manifest = loaded.manifest
      const expectedDelivery = planDelivery(profile.capabilities).delivery
      const expected = expectedPairs(manifest)
      const actual = degradedPairs(runtime.degraded)
      const problems: string[] = []
      if (runtime.delivery !== manifest.delivery) {
        problems.push(`runtime delivery ${runtime.delivery} != manifest delivery ${manifest.delivery}`)
      }
      if (manifest.delivery !== expectedDelivery) {
        problems.push(`manifest delivery ${manifest.delivery} != planned ${expectedDelivery}`)
      }
      if (!setsEqual(expected, actual)) {
        problems.push(`degraded mismatch: manifest ${formatSet(expected)} vs runtime ${formatSet(actual)}`)
      }
      return problems.length === 0
        ? { status: 'pass', detail: `delivery ${manifest.delivery}; degradations match (${expected.size})` }
        : { status: 'fail', detail: problems.join('; ') }
    }),
  )

  checks.push(
    await check('mcp-handshake', async () => {
      if (opts.handshake === undefined) return { status: 'skip', detail: 'handshake probe not injected' }
      const result = probeResult(await opts.handshake())
      return { status: result.ok ? 'pass' : 'fail', detail: result.detail }
    }),
  )

  checks.push(
    await check('hook-smoke', async () => {
      if (!profile.capabilities.channels.hookContext) {
        return { status: 'skip', detail: 'profile does not advertise hookContext' }
      }
      if (opts.hookSmoke === undefined) return { status: 'skip', detail: 'hook smoke probe not injected' }
      const result = probeResult(await opts.hookSmoke())
      return { status: result.ok ? 'pass' : 'fail', detail: result.detail }
    }),
  )

  checks.push(
    await check('dump-config', async () => {
      if (!profile.verify.dumpConfig) return { status: 'skip', detail: 'disabled by profile.verify.dumpConfig' }
      if (opts.dumpConfig === undefined) {
        return { status: 'skip', detail: 'dsh CLI not available (no dumpConfig probe injected)' }
      }
      const result = probeResult(
        await opts.dumpConfig({ profileName: opts.profileName ?? 'web', dshHome: opts.dshHome }),
      )
      return { status: result.ok ? 'pass' : 'fail', detail: result.detail }
    }),
  )

  return { ok: checks.every((item) => item.status !== 'fail'), checks }
}
