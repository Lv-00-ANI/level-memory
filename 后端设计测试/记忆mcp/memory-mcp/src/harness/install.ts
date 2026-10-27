import { spawnSync } from 'node:child_process'
import { copyFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Artifact, HarnessProfile, HarnessTarget, Manifest } from '../core/types.ts'
import { MemError } from '../core/errors.ts'
import { atomicWrite, ensureDir, readTextIfExists, withFileLock } from '../core/fsx.ts'
import { sha256Hex } from '../core/hash.ts'
import { expandTarget } from './profile.ts'
import { planDelivery } from './planner.ts'
import { buildDshPatch, buildHooksJson } from './emit/dsh.ts'
import { buildMcpJson } from './emit/generic.ts'
import { composeInstructions } from './emit/instructions.ts'
import { toYaml } from './emit/yaml.ts'

/**
 * Install / uninstall the harness frontend artifacts.
 *
 * Merge policy (实现约定 §3):
 * 1. missing target          → write our block;
 * 2. target `[]`             → replace with our block (backup first);
 * 3. block sequence target   → append one top-level item, never rewrite existing lines;
 * 4. multi-line flow target  → refuse (`E_PROFILE`), do not guess;
 * 5. backup `<target>.bak-<UTC>` before every write;
 * 6. optional `dsh --dump-config` verification, rollback on failure;
 * 7. `manifest.json` records block + target hashes and the degradation list;
 * 8. uninstall only removes a block whose hash still matches the manifest.
 */

export interface DumpConfigProbe {
  ok: boolean
  detail?: string
}

export interface InstallOptions {
  memoryHome: string
  dshHome: string
  profileName: string
  scope: 'profile' | 'global'
  nodeBinary: string
  serverEntry: string
  workspaceRoot: string
  withHooks: boolean
  dryRun: boolean
  verify: boolean
  /** Test/CLI seam: injected `dsh --dump-config` probe. */
  dumpConfig?: (args: { profileName: string; dshHome: string }) => DumpConfigProbe
  /** Clock seam; defaults to `new Date()`. */
  now?: () => Date
}

export interface InstallResult {
  manifest: Manifest
  artifacts: Artifact[]
  dryRun: boolean
}

interface PlannedArtifacts {
  artifacts: Artifact[]
  targetPath: string
  targetContent: string
  block: string
  blockSha256: string
  targetBefore: string | null
}

function utcStamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, '')
}

function artifact(path: string, kind: string, content: string): Artifact {
  return { kind, path, content, sha256: sha256Hex(content) }
}

function findTarget(profile: HarnessProfile, scope: InstallOptions['scope']): HarnessTarget {
  const target = profile.targets.find((candidate) => candidate.scope === scope)
  if (target === undefined) {
    throw new MemError('E_PROFILE', `profile ${profile.id} has no target for scope ${scope}`, {
      details: { available: profile.targets.map((item) => item.scope) },
    })
  }
  return target
}

/** Reject a flow-style top-level sequence; accept only block sequences and `[]`. */
function isBlockSequence(text: string): boolean {
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed === '---' || trimmed === '...') continue
    return trimmed.startsWith('-')
  }
  return false
}

function mergeYamlTarget(targetPath: string, before: string | null, block: string): string {
  if (before === null || before.trim() === '') return block
  const trimmed = before.trimStart()
  if (trimmed.startsWith('[]')) return block
  if (trimmed.startsWith('[')) {
    throw new MemError('E_PROFILE', `refusing to merge into a multi-line flow sequence: ${targetPath}`, {
      hint: 'replace the file with a block sequence or merge manually; memory-mcp never rewrites user lines',
    })
  }
  if (!isBlockSequence(before)) {
    throw new MemError('E_PROFILE', `target is not a top-level YAML block sequence: ${targetPath}`, {
      hint: 'DSH cordis.patch.yml must be a sequence of patch items',
    })
  }
  const separator = before.endsWith('\n') ? '' : '\n'
  return `${before}${separator}${block}`
}

function mergeMcpJsonTarget(targetPath: string, before: string | null, generated: string): { content: string; block: string } {
  const generatedDocument = JSON.parse(generated) as Record<string, unknown>
  const servers = generatedDocument.mcpServers as Record<string, unknown>
  const serverName = Object.keys(servers)[0]!
  const serverConfig = servers[serverName]!
  const block = JSON.stringify(serverConfig)

  if (before === null || before.trim() === '') {
    return { content: generated, block }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(before)
  } catch (error) {
    throw new MemError('E_PROFILE', `target is not valid JSON: ${targetPath}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MemError('E_PROFILE', `target JSON root must be an object: ${targetPath}`)
  }
  const document = parsed as Record<string, unknown>
  const existingServers =
    typeof document.mcpServers === 'object' && document.mcpServers !== null && !Array.isArray(document.mcpServers)
      ? (document.mcpServers as Record<string, unknown>)
      : {}
  existingServers[serverName] = serverConfig
  document.mcpServers = existingServers
  return { content: `${JSON.stringify(document, null, 2)}\n`, block }
}

function planArtifacts(profile: HarnessProfile, opts: InstallOptions): PlannedArtifacts {
  const target = findTarget(profile, opts.scope)
  const targetPath = expandTarget(profile, target, { dshHome: opts.dshHome, profileName: opts.profileName })
  let before: string | null
  try {
    before = readTextIfExists(targetPath)
  } catch (error) {
    throw new MemError('E_IO', `cannot read install target: ${targetPath}`, { cause: error })
  }
  const plan = planDelivery(profile.capabilities)
  const dir = join(opts.memoryHome, 'harness', profile.id)
  const artifacts: Artifact[] = []

  artifacts.push(artifact(join(dir, 'instructions.md'), 'instructions', composeInstructions(profile)))

  let block: string
  let targetContent: string

  if (profile.capabilities.discovery === 'cordis-patch') {
    const hooksPath = join(dir, 'hooks.json')
    const patch = buildDshPatch(profile, {
      nodeBinary: opts.nodeBinary,
      serverEntry: opts.serverEntry,
      workspaceRoot: opts.workspaceRoot,
      memoryHome: opts.memoryHome,
      delivery: plan.delivery,
      hooksConfigPath: opts.withHooks ? hooksPath : undefined,
    })
    artifacts.push(artifact(join(dir, 'cordis.patch.json'), 'cordis.patch.json', patch.json))
    artifacts.push(artifact(join(dir, 'cordis.patch.yml'), 'cordis.patch.yml', patch.yaml))
    if (opts.withHooks) {
      artifacts.push(artifact(hooksPath, 'hooks.json', buildHooksJson({ nodeBinary: opts.nodeBinary, serverEntry: opts.serverEntry })))
    }
    block = patch.yaml
    targetContent = mergeYamlTarget(targetPath, before, block)
  } else if (profile.capabilities.discovery === 'mcp-json') {
    const generated = buildMcpJson(profile, {
      nodeBinary: opts.nodeBinary,
      serverEntry: opts.serverEntry,
      workspaceRoot: opts.workspaceRoot,
      memoryHome: opts.memoryHome,
      delivery: plan.delivery,
    })
    artifacts.push(artifact(join(dir, 'mcp.json'), 'mcp.json', generated))
    const merged = mergeMcpJsonTarget(targetPath, before, generated)
    block = merged.block
    targetContent = merged.content
  } else {
    throw new MemError('E_PROFILE', `install does not support discovery ${profile.capabilities.discovery} for profile ${profile.id}`, {
      hint: 'supported discovery kinds: cordis-patch, mcp-json',
    })
  }

  artifacts.push(artifact(targetPath, 'target', targetContent))

  return {
    artifacts,
    targetPath,
    targetContent,
    block,
    blockSha256: sha256Hex(block),
    targetBefore: before,
  }
}

function probeDsh(dshHome: string, profileName: string): DumpConfigProbe | null {
  const binary = process.env.DSH_BIN ?? process.env.DSH_CLI
  if (binary === undefined || binary.trim() === '') return null
  try {
    const result = spawnSync(binary, ['--dump-config', '--profile', profileName], {
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    })
    if (result.error !== undefined) return null
    return {
      ok: result.status === 0,
      detail: (result.status === 0 ? result.stdout : result.stderr || result.stdout || '').slice(0, 2000),
    }
  } catch {
    return null
  }
}

function restoreFile(path: string, previous: string | null): void {
  if (previous === null) {
    rmSync(path, { force: true })
  } else {
    atomicWrite(path, previous)
  }
}

function backupPathFor(targetPath: string, now: Date): string {
  return `${targetPath}.bak-${utcStamp(now)}`
}

export function installHarness(profile: HarnessProfile, opts: InstallOptions): InstallResult {
  const now = (opts.now ?? (() => new Date()))()
  const plan = planDelivery(profile.capabilities)
  const planned = planArtifacts(profile, opts)
  const dir = join(opts.memoryHome, 'harness', profile.id)
  const manifestPath = join(dir, 'manifest.json')

  const manifest: Manifest = {
    schemaVersion: 1,
    profile: profile.id,
    profileTier: profile.tier,
    serverName: profile.entry.serverName,
    generatedAt: now.toISOString(),
    nodeBinary: opts.nodeBinary,
    serverEntry: opts.serverEntry,
    home: opts.memoryHome,
    scope: findTarget(profile, opts.scope).scope,
    targetPath: planned.targetPath,
    blockSha256: planned.blockSha256,
    targetBeforeSha256: planned.targetBefore === null ? null : sha256Hex(planned.targetBefore),
    delivery: plan.delivery,
    degraded: plan.degraded,
    artifacts: planned.artifacts.map((item) => ({ kind: item.kind, path: item.path, sha256: item.sha256 })),
  }

  if (opts.dryRun) {
    return { manifest, artifacts: planned.artifacts, dryRun: true }
  }

  const lockPath = join(opts.memoryHome, 'harness', '.install.lock')
  withFileLock(lockPath, () => {
    const previous = new Map<string, string | null>()
    for (const item of planned.artifacts) {
      previous.set(item.path, readTextIfExists(item.path))
    }
    previous.set(manifestPath, readTextIfExists(manifestPath))

    if (planned.targetBefore !== null) {
      try {
        ensureDir(dirname(planned.targetPath))
        copyFileSync(planned.targetPath, backupPathFor(planned.targetPath, now))
      } catch (error) {
        throw new MemError('E_IO', `cannot back up install target: ${planned.targetPath}`, { cause: error })
      }
    }

    try {
      for (const item of planned.artifacts) atomicWrite(item.path, item.content)

      // Post-write self check: the JSON copy is the authoritative artifact, so
      // read it back from disk and prove it still parses before reporting ok.
      for (const item of planned.artifacts) {
        if (item.kind !== 'cordis.patch.json' && item.kind !== 'mcp.json') continue
        const written = readTextIfExists(item.path)
        if (written === null) {
          throw new MemError('E_IO', `artifact disappeared after write: ${item.path}`)
        }
        try {
          JSON.parse(written)
        } catch (error) {
          throw new MemError('E_PROFILE', `artifact is not parseable JSON after write: ${item.path}`, { cause: error })
        }
      }

      if (opts.verify) {
        const probe =
          opts.dumpConfig !== undefined
            ? opts.dumpConfig({ profileName: opts.profileName, dshHome: opts.dshHome })
            : probeDsh(opts.dshHome, opts.profileName)
        if (probe !== null && !probe.ok) {
          throw new MemError('E_PROFILE', `dsh --dump-config failed for profile ${opts.profileName}`, {
            details: { target: planned.targetPath, detail: probe.detail ?? '' },
          })
        }
      }

      atomicWrite(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    } catch (error) {
      // Rollback everything we touched during this attempt, then rethrow.
      for (const item of planned.artifacts) restoreFile(item.path, previous.get(item.path) ?? null)
      restoreFile(manifestPath, previous.get(manifestPath) ?? null)
      if (error instanceof MemError) throw error
      throw new MemError('E_PROFILE', `install failed and was rolled back: ${planned.targetPath}`, {
        cause: error,
        details: { target: planned.targetPath },
      })
    }
  })

  return { manifest, artifacts: planned.artifacts, dryRun: false }
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

function readManifest(input: string | Manifest): { manifest: Manifest; manifestPath: string | null } {
  if (typeof input !== 'string') return { manifest: input, manifestPath: null }
  const text = readTextIfExists(input)
  if (text === null) {
    throw new MemError('E_IO', `manifest not found: ${input}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new MemError('E_PROFILE', `manifest is not valid JSON: ${input}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MemError('E_PROFILE', `manifest root must be an object: ${input}`)
  }
  return { manifest: parsed as Manifest, manifestPath: input }
}

function artifactText(manifest: Manifest, kind: string): string | null {
  const artifact = manifest.artifacts.find((item) => item.kind === kind)
  if (artifact === undefined) return null
  const text = readTextIfExists(artifact.path)
  if (text === null) return null
  if (sha256Hex(text) !== artifact.sha256) return null
  return text
}

/** Rebuild the exact YAML block from the authoritative JSON artifact. */
function yamlBlockFor(manifest: Manifest): string | null {
  const text = artifactText(manifest, 'cordis.patch.json')
  if (text === null) return null
  let ir: unknown
  try {
    ir = JSON.parse(text)
  } catch {
    return null
  }
  const block = toYaml(ir)
  return sha256Hex(block) === manifest.blockSha256 ? block : null
}

function mcpServerConfigFor(manifest: Manifest): Record<string, unknown> | null {
  const text = artifactText(manifest, 'mcp.json')
  if (text === null) return null
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof document !== 'object' || document === null) return null
  const servers = (document as Record<string, unknown>).mcpServers
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) return null
  const config = (servers as Record<string, unknown>)[manifest.serverName]
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return null
  const value = config as Record<string, unknown>
  return sha256Hex(JSON.stringify(value)) === manifest.blockSha256 ? value : null
}

function findBackup(targetPath: string, expectedSha: string | null): string | null {
  const dir = dirname(targetPath)
  const prefix = `${basename(targetPath)}.bak-`
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
  } catch {
    return null
  }
  for (let i = names.length - 1; i >= 0; i -= 1) {
    const backup = join(dir, names[i]!)
    const text = readTextIfExists(backup)
    if (text === null) continue
    if (expectedSha === null || sha256Hex(text) === expectedSha) return backup
  }
  return null
}

function restoreBackup(targetPath: string, expectedSha: string | null): boolean {
  const backup = findBackup(targetPath, expectedSha)
  if (backup === null) {
    rmSync(targetPath, { force: true })
    return false
  }
  const text = readTextIfExists(backup)
  if (text === null) return false
  atomicWrite(targetPath, text)
  return true
}

function cleanupArtifacts(manifest: Manifest, manifestPath: string | null): void {
  for (const artifact of manifest.artifacts) {
    if (artifact.kind === 'target') continue
    const text = readTextIfExists(artifact.path)
    if (text !== null && sha256Hex(text) === artifact.sha256) rmSync(artifact.path, { force: true })
  }
  if (manifestPath !== null) rmSync(manifestPath, { force: true })
}

function uninstallYaml(manifest: Manifest, manifestPath: string | null): { removed: boolean; restored: boolean } {
  const targetPath = manifest.targetPath
  const content = readTextIfExists(targetPath)
  if (content === null) return { removed: false, restored: false }
  const block = yamlBlockFor(manifest)
  if (block === null) return { removed: false, restored: false }

  const parts = content.split(block)
  if (parts.length === 1) return { removed: false, restored: false }
  const after = parts.join('')

  if (after.trim() === '') {
    const restored = restoreBackup(targetPath, manifest.targetBeforeSha256)
    cleanupArtifacts(manifest, manifestPath)
    return { removed: true, restored }
  }
  // The append path may have inserted one separator newline. If dropping it
  // reproduces the recorded pre-install hash exactly, prefer that byte state.
  let finalContent = after
  if (manifest.targetBeforeSha256 !== null && sha256Hex(finalContent) !== manifest.targetBeforeSha256) {
    const withoutTrailingNewline = finalContent.endsWith('\n') ? finalContent.slice(0, -1) : finalContent
    if (sha256Hex(withoutTrailingNewline) === manifest.targetBeforeSha256) finalContent = withoutTrailingNewline
  }
  atomicWrite(targetPath, finalContent)
  cleanupArtifacts(manifest, manifestPath)
  return { removed: true, restored: false }
}

function uninstallMcpJson(manifest: Manifest, manifestPath: string | null): { removed: boolean; restored: boolean } {
  const targetPath = manifest.targetPath
  const content = readTextIfExists(targetPath)
  if (content === null) return { removed: false, restored: false }
  const config = mcpServerConfigFor(manifest)
  if (config === null) return { removed: false, restored: false }

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return { removed: false, restored: false }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { removed: false, restored: false }
  }
  const document = parsed as Record<string, unknown>
  const servers = document.mcpServers
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    return { removed: false, restored: false }
  }
  const map = servers as Record<string, unknown>
  if (!(manifest.serverName in map)) return { removed: false, restored: false }
  if (sha256Hex(JSON.stringify(map[manifest.serverName])) !== sha256Hex(JSON.stringify(config))) {
    return { removed: false, restored: false }
  }
  delete map[manifest.serverName]
  const onlyServers = Object.keys(document).length === 1
  const after = Object.keys(map).length === 0 && onlyServers ? '' : `${JSON.stringify(document, null, 2)}\n`

  if (after === '') {
    const restored = restoreBackup(targetPath, manifest.targetBeforeSha256)
    cleanupArtifacts(manifest, manifestPath)
    return { removed: true, restored }
  }
  atomicWrite(targetPath, after)
  cleanupArtifacts(manifest, manifestPath)
  return { removed: true, restored: false }
}

/**
 * Remove exactly the block this service installed. If the target is left empty
 * the pre-install backup is restored; a changed block is never deleted.
 */
export function uninstallHarness(input: string | Manifest): { removed: boolean; restored: boolean } {
  const { manifest, manifestPath } = readManifest(input)
  const lockPath = join(manifest.home, 'harness', '.install.lock')
  return withFileLock(lockPath, () => {
    const isCordis = yamlBlockFor(manifest) !== null
    if (isCordis) return uninstallYaml(manifest, manifestPath)
    return uninstallMcpJson(manifest, manifestPath)
  })
}
