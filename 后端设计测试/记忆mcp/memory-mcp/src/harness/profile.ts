import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  DiscoveryKind,
  HarnessProfile,
  HarnessTarget,
  InstructionsChannel,
  LifecycleKind,
  TransportKind,
  VerifyKind,
} from '../core/types.ts'
import { MemError } from '../core/errors.ts'

/**
 * Harness frontend profile loading / validation.
 *
 * The profile is data, not code: every harness is described by one JSON file
 * under `harnesses/<id>/profile.json`. Validation is intentionally hand written
 * (no zod / no schema dependency) and reports *all* problems at once so a
 * `doctor` run is actionable.
 */

const TIERS = new Set<string>(['T0', 'T1', 'T2', 'T3'])
const DISCOVERY_KINDS = new Set<string>(['cordis-patch', 'mcp-json', 'toml', 'cli-flag', 'manual'] satisfies DiscoveryKind[])
const TRANSPORTS = new Set<string>(['stdio', 'streamable-http'] satisfies TransportKind[])
const INSTRUCTION_CHANNELS = new Set<string>(['mcp-server-instructions', 'none'] satisfies InstructionsChannel[])
const LIFECYCLES = new Set<string>(['plugin-managed', 'session-managed', 'external'] satisfies LifecycleKind[])
const VERIFY_KINDS = new Set<string>(['dump-config', 'mcp-handshake', 'file-parse'] satisfies VerifyKind[])
const TARGET_SCOPES = new Set<string>(['global', 'profile', 'project'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPositiveInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value > 0
}

function checkString(record: Record<string, unknown>, key: string, at: string, errors: string[]): void {
  if (!isNonEmptyString(record[key])) errors.push(`${at}.${key} must be a non-empty string`)
}

function checkBoolean(record: Record<string, unknown>, key: string, at: string, errors: string[]): void {
  if (typeof record[key] !== 'boolean') errors.push(`${at}.${key} must be a boolean`)
}

function checkEnum(record: Record<string, unknown>, key: string, allowed: Set<string>, at: string, errors: string[]): void {
  const value = record[key]
  if (typeof value !== 'string' || !allowed.has(value)) {
    errors.push(`${at}.${key} must be one of ${[...allowed].join(', ')} (got ${JSON.stringify(value)})`)
  }
}

function checkStringArray(record: Record<string, unknown>, key: string, at: string, errors: string[]): void {
  const value = record[key]
  if (!Array.isArray(value)) {
    errors.push(`${at}.${key} must be an array of strings`)
    return
  }
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') errors.push(`${at}.${key}[${i}] must be a string`)
  }
}

function checkTargetPath(path: string, at: string, errors: string[]): void {
  if (!isNonEmptyString(path)) {
    errors.push(`${at}.path must be a non-empty string`)
    return
  }
  const rest = path.replaceAll('{profile}', '').replaceAll('{home}', '')
  if (/[{}]/.test(rest)) {
    errors.push(`${at}.path may only use the {profile} and {home} placeholders (got ${JSON.stringify(path)})`)
  }
}

function validateCapabilities(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('capabilities must be an object')
    return
  }
  const caps = value
  checkEnum(caps, 'discovery', DISCOVERY_KINDS as Set<string>, 'capabilities', errors)
  if (!Array.isArray(caps.transport)) {
    errors.push('capabilities.transport must be an array')
  } else {
    if (caps.transport.length === 0) errors.push('capabilities.transport must not be empty')
    for (let i = 0; i < caps.transport.length; i += 1) {
      const item = caps.transport[i]
      if (typeof item !== 'string' || !TRANSPORTS.has(item as TransportKind)) {
        errors.push(`capabilities.transport[${i}] must be one of ${[...TRANSPORTS].join(', ')}`)
      }
    }
  }

  if (!isRecord(caps.channels)) {
    errors.push('capabilities.channels must be an object')
  } else {
    const channels = caps.channels
    for (const key of ['tools', 'resources', 'systemPromptSegment', 'projection', 'hookContext', 'cacheUsage']) {
      checkBoolean(channels, key, 'capabilities.channels', errors)
    }
    checkEnum(channels, 'instructions', INSTRUCTION_CHANNELS as Set<string>, 'capabilities.channels', errors)
  }

  if (!isRecord(caps.toolNaming)) {
    errors.push('capabilities.toolNaming must be an object')
  } else {
    checkString(caps.toolNaming, 'pattern', 'capabilities.toolNaming', errors)
    if (!isPositiveInteger(caps.toolNaming.maxLen)) {
      errors.push('capabilities.toolNaming.maxLen must be a positive integer')
    }
    checkString(caps.toolNaming, 'charset', 'capabilities.toolNaming', errors)
  }

  if (!isRecord(caps.envPolicy)) {
    errors.push('capabilities.envPolicy must be an object')
  } else {
    checkStringArray(caps.envPolicy, 'scrub', 'capabilities.envPolicy', errors)
    checkStringArray(caps.envPolicy, 'allow', 'capabilities.envPolicy', errors)
  }

  checkEnum(caps, 'lifecycle', LIFECYCLES as Set<string>, 'capabilities', errors)

  if (!Array.isArray(caps.verification)) {
    errors.push('capabilities.verification must be an array')
  } else {
    for (let i = 0; i < caps.verification.length; i += 1) {
      const item = caps.verification[i]
      if (typeof item !== 'string' || !VERIFY_KINDS.has(item as VerifyKind)) {
        errors.push(`capabilities.verification[${i}] must be one of ${[...VERIFY_KINDS].join(', ')}`)
      }
    }
  }
}

function validateTierConsistency(profile: Record<string, unknown>, errors: string[]): void {
  const tier = profile.tier
  if (typeof tier !== 'string' || !TIERS.has(tier)) return
  if (!isRecord(profile.capabilities)) return
  const caps = profile.capabilities
  if (!isRecord(caps.channels)) return
  const channels = caps.channels

  const expect = (key: string, wanted: boolean, message: string): void => {
    if (typeof channels[key] === 'boolean' && channels[key] !== wanted) errors.push(message)
  }

  if (tier === 'T0') {
    expect('tools', false, 'T0 is static-only: capabilities.channels.tools must be false')
    expect('hookContext', false, 'T0 is static-only: capabilities.channels.hookContext must be false')
    expect('systemPromptSegment', false, 'T0 is static-only: capabilities.channels.systemPromptSegment must be false')
    expect('projection', false, 'T0 is static-only: capabilities.channels.projection must be false')
    if (channels.instructions !== 'none') {
      errors.push("T0 is static-only: capabilities.channels.instructions must be 'none'")
    }
  } else if (tier === 'T1') {
    expect('tools', true, 'T1 requires capabilities.channels.tools = true')
    expect('hookContext', false, 'T1 has no hooks: capabilities.channels.hookContext must be false')
    expect('systemPromptSegment', false, 'T1 has no system prompt segment')
    expect('projection', false, 'T1 cannot rewrite history projection')
  } else if (tier === 'T2') {
    expect('tools', true, 'T2 requires capabilities.channels.tools = true')
    expect('hookContext', true, 'T2 requires capabilities.channels.hookContext = true (MCP + hooks)')
    expect('systemPromptSegment', false, 'T2 has no system prompt segment (that is T3)')
    expect('projection', false, 'T2 cannot rewrite history projection (that is T3)')
  } else if (tier === 'T3') {
    expect('tools', true, 'T3 requires capabilities.channels.tools = true')
    const advanced = ['systemPromptSegment', 'projection', 'cacheUsage'].some((key) => channels[key] === true)
    if (!advanced) {
      errors.push('T3 requires at least one of systemPromptSegment / projection / cacheUsage')
    }
  }
}

/** Return a list of validation errors; an empty list means the profile is usable. */
export function validateProfile(value: unknown): string[] {
  const errors: string[] = []
  if (!isRecord(value)) return ['profile must be a JSON object']

  const profile = value
  if (profile.schemaVersion !== 1) errors.push('schemaVersion must be 1')
  checkString(profile, 'id', 'profile', errors)
  if (isNonEmptyString(profile.id) && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile.id)) {
    errors.push('profile.id must match /^[a-z0-9][a-z0-9._-]{0,63}$/')
  }
  checkString(profile, 'displayName', 'profile', errors)
  checkEnum(profile, 'tier', TIERS, 'profile', errors)

  if (profile.match !== undefined) {
    if (!isRecord(profile.match)) {
      errors.push('match must be an object')
    } else {
      if (profile.match.versionRange !== undefined) {
        if (!isNonEmptyString(profile.match.versionRange)) {
          errors.push('match.versionRange must be a non-empty string')
        } else {
          const range = profile.match.versionRange
          try {
            satisfiesRange(range, '0.0.0')
          } catch (error) {
            errors.push(`match.versionRange is not a valid range: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      if (profile.match.homeEnv !== undefined && !isNonEmptyString(profile.match.homeEnv)) {
        errors.push('match.homeEnv must be a non-empty string')
      }
    }
  }

  validateCapabilities(profile.capabilities, errors)

  if (!Array.isArray(profile.targets)) {
    errors.push('targets must be an array')
  } else if (profile.targets.length === 0) {
    errors.push('targets must not be empty')
  } else {
    for (let i = 0; i < profile.targets.length; i += 1) {
      const target = profile.targets[i]
      if (!isRecord(target)) {
        errors.push(`targets[${i}] must be an object`)
        continue
      }
      checkEnum(target, 'scope', TARGET_SCOPES, `targets[${i}]`, errors)
      if (typeof target.path !== 'string') {
        errors.push(`targets[${i}].path must be a string`)
      } else {
        checkTargetPath(target.path, `targets[${i}]`, errors)
      }
    }
  }

  if (!isRecord(profile.entry)) {
    errors.push('entry must be an object')
  } else {
    checkString(profile.entry, 'plugin', 'entry', errors)
    checkString(profile.entry, 'id', 'entry', errors)
    checkString(profile.entry, 'serverName', 'entry', errors)
    if (isNonEmptyString(profile.entry.serverName) && !/^[A-Za-z0-9_-]+$/.test(profile.entry.serverName)) {
      errors.push('entry.serverName must match /^[A-Za-z0-9_-]+$/')
    }
  }

  if (!isRecord(profile.instructions)) {
    errors.push('instructions must be an object')
  } else {
    checkString(profile.instructions, 'profile', 'instructions', errors)
    checkBoolean(profile.instructions, 'includeProviderGuidance', 'instructions', errors)
  }

  if (!isRecord(profile.defaults)) {
    errors.push('defaults must be an object')
  } else {
    checkEnum(profile.defaults, 'transport', TRANSPORTS as Set<string>, 'defaults', errors)
    if (!isPositiveInteger(profile.defaults.toolCallTimeoutMs)) {
      errors.push('defaults.toolCallTimeoutMs must be a positive integer')
    }
    if (!isPositiveInteger(profile.defaults.maxInstructionBytes)) {
      errors.push('defaults.maxInstructionBytes must be a positive integer')
    } else if (profile.defaults.maxInstructionBytes > 32768) {
      errors.push('defaults.maxInstructionBytes must be <= 32768')
    }
    if (!isPositiveInteger(profile.defaults.maxInjectTokens)) {
      errors.push('defaults.maxInjectTokens must be a positive integer')
    }
  }

  if (!isRecord(profile.verify)) {
    errors.push('verify must be an object')
  } else {
    checkBoolean(profile.verify, 'dumpConfig', 'verify', errors)
    checkBoolean(profile.verify, 'handshake', 'verify', errors)
  }

  if (isRecord(profile.capabilities) && Array.isArray(profile.capabilities.transport) && isRecord(profile.defaults)) {
    const transport = profile.defaults.transport
    if (typeof transport === 'string' && !profile.capabilities.transport.includes(transport as TransportKind)) {
      errors.push(`defaults.transport ${JSON.stringify(transport)} is not listed in capabilities.transport`)
    }
  }

  validateTierConsistency(profile, errors)
  // Unknown fields are deliberately tolerated: profiles are forward compatible.
  return errors
}

/** Default root that contains `harnesses/<id>/profile.json`. */
export function profilesRoot(): string {
  return fileURLToPath(new URL('../../harnesses/', import.meta.url))
}

/**
 * Load and validate `harnesses/<id>/profile.json`.
 *
 * `rootDir` may be either the project root or the `harnesses/` directory; both
 * layouts are probed so tests can pass a temporary tree without knowing the
 * project convention.
 */
export function loadProfile(id: string, rootDir?: string): HarnessProfile {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
    throw new MemError('E_ARGS', `invalid harness profile id: ${JSON.stringify(id)}`, {
      hint: 'profile ids match /^[a-z0-9][a-z0-9._-]{0,63}$/',
    })
  }
  const base = rootDir ?? profilesRoot()
  const candidates = [join(base, 'harnesses', id, 'profile.json'), join(base, id, 'profile.json')]
  const file = candidates.find((candidate) => existsSync(candidate))
  if (file === undefined) {
    throw new MemError('E_PROFILE', `harness profile not found: ${id}`, { details: { candidates } })
  }

  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    throw new MemError('E_IO', `cannot read harness profile ${file}`, { cause: error })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new MemError('E_PROFILE', `harness profile is not valid JSON: ${file}`, { cause: error })
  }

  const errors = validateProfile(parsed)
  if (errors.length > 0) {
    throw new MemError('E_PROFILE', `invalid harness profile ${id}: ${errors.length} validation error(s)`, {
      details: { file, errors },
    })
  }

  const profile = parsed as HarnessProfile
  if (profile.id !== id) {
    throw new MemError('E_PROFILE', `harness profile id mismatch: expected ${id}, found ${profile.id}`, {
      details: { file },
    })
  }
  return profile
}

/**
 * Expand a profile target path. Only the `{profile}` and `{home}` placeholders
 * are allowed (design §5.3); anything else is a profile error rather than a
 * silently mangled path.
 */
export function expandTarget(
  profile: HarnessProfile,
  target: HarnessTarget,
  opts: { dshHome: string; profileName: string },
): string {
  if (!isNonEmptyString(opts.dshHome)) {
    throw new MemError('E_ARGS', 'expandTarget requires a non-empty dshHome')
  }
  if (!isNonEmptyString(opts.profileName) || /[\\/]/.test(opts.profileName) || opts.profileName === '.' || opts.profileName === '..') {
    throw new MemError('E_ARGS', `invalid profile name: ${JSON.stringify(opts.profileName)}`)
  }
  if (!TARGET_SCOPES.has(target.scope)) {
    throw new MemError('E_PROFILE', `invalid target scope in profile ${profile.id}: ${JSON.stringify(target.scope)}`)
  }

  const replaced = target.path.replaceAll('{profile}', opts.profileName).replaceAll('{home}', opts.dshHome)
  if (/[{}]/.test(replaced)) {
    throw new MemError('E_PROFILE', `unknown placeholder in target path of profile ${profile.id}: ${target.path}`, {
      hint: 'only {profile} and {home} are supported',
    })
  }
  return isAbsolute(replaced) ? normalize(replaced) : resolve(opts.dshHome, replaced)
}

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  pre: string[]
}

function parseVersion(version: string): ParsedVersion {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version).trim())
  if (match === null) {
    throw new MemError('E_PROFILE', `invalid semantic version: ${JSON.stringify(version)}`)
  }
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    pre: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function comparePreIdentifiers(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) {
      const delta = Number.parseInt(left, 10) - Number.parseInt(right, 10)
      if (delta !== 0) return delta < 0 ? -1 : 1
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1
    } else if (left !== right) {
      return left < right ? -1 : 1
    }
  }
  return 0
}

/** Semver-ish comparison, including prerelease ordering (`-rc.1 < -rc.2 < 1.0.0`). */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  return comparePreIdentifiers(left.pre, right.pre)
}

/**
 * Minimal range support requested by the design: space separated comparators
 * such as `>=0.2.0-rc.0 <1.0.0`. `=`/`==`, `>`, `<`, `>=`, `<=` are accepted;
 * a bare version means equality.
 */
export function satisfiesRange(range: string, version: string): boolean {
  const trimmed = String(range).trim()
  if (trimmed === '') return true
  const comparators = trimmed.split(/[\s,]+/).filter((part) => part.length > 0)
  for (const comparator of comparators) {
    const match = /^(>=|<=|==|>|<|=)?(.+)$/.exec(comparator)
    if (match === null) throw new MemError('E_PROFILE', `invalid version comparator: ${comparator}`)
    const operator = match[1] ?? '='
    const target = match[2]!
    const delta = compareVersions(version, target)
    if (operator === '=' || operator === '==') {
      if (delta !== 0) return false
    } else if (operator === '>=') {
      if (delta < 0) return false
    } else if (operator === '<=') {
      if (delta > 0) return false
    } else if (operator === '>') {
      if (delta <= 0) return false
    } else if (operator === '<') {
      if (delta >= 0) return false
    }
  }
  return true
}
