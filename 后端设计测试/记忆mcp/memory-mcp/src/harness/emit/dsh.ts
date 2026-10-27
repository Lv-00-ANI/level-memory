import { join } from 'node:path'
import type { DeliveryMode, HarnessProfile } from '../../core/types.ts'
import { toYaml } from './yaml.ts'

/** DSH cordis patch emitter (design §6.2 / §6.3). */

export interface DshEntryOptions {
  nodeBinary: string
  serverEntry: string
  workspaceRoot: string
  memoryHome: string
  delivery: DeliveryMode
}

export interface DshEntry {
  id: string
  name: string
  config: Record<string, unknown>
}

export interface DshPatchOptions extends DshEntryOptions {
  /** Presence means "also wire the UserPromptSubmit hook bridge". */
  hooksConfigPath?: string
}

export interface DshPatch {
  ir: unknown[]
  yaml: string
  json: string
}

export const HOOKS_PLUGIN = '@deepseek-ai/dsh-hooks-claude-code'
export const HOOKS_ENTRY_ID = 'hooks-claude-code'

/** The instructions file the MCP child process must be pointed at explicitly. */
export function instructionsPathFor(profile: HarnessProfile, memoryHome: string): string {
  return join(memoryHome, 'harness', profile.id, 'instructions.md')
}

export function buildDshEntry(profile: HarnessProfile, opts: DshEntryOptions): DshEntry {
  return {
    id: profile.entry.id,
    name: profile.entry.plugin,
    config: {
      serverName: profile.entry.serverName,
      transport: profile.defaults.transport,
      command: opts.nodeBinary,
      args: [opts.serverEntry, 'serve', '--stdio'],
      cwd: opts.workspaceRoot,
      env: {
        // DSH scrubs `*TOKEN*` and `DSH_*` from child environments; everything
        // the backend needs must be explicit (design §6.2, 实现约定 §3).
        MEMORY_HOME: opts.memoryHome,
        MEMORY_DELIVERY: opts.delivery,
        MEMORY_MCP_INSTRUCTIONS: instructionsPathFor(profile, opts.memoryHome),
      },
      toolCallTimeoutMs: profile.defaults.toolCallTimeoutMs,
      maxInstructionBytes: profile.defaults.maxInstructionBytes,
      failOnStartupError: false,
    },
  }
}

export function buildHooksEntry(hooksConfigPath: string): DshEntry {
  return {
    id: HOOKS_ENTRY_ID,
    name: HOOKS_PLUGIN,
    config: { configPath: hooksConfigPath },
  }
}

/**
 * Build the patch IR plus both serializations. JSON is authoritative; YAML is
 * rendered from the very same IR (ADR-12).
 */
export function buildDshPatch(profile: HarnessProfile, opts: DshPatchOptions): DshPatch {
  const insert: DshEntry[] = [buildDshEntry(profile, opts)]
  if (opts.hooksConfigPath !== undefined) insert.push(buildHooksEntry(opts.hooksConfigPath))
  const ir: unknown[] = [{ insert }]
  return {
    ir,
    yaml: toYaml(ir),
    json: JSON.stringify(ir, null, 2),
  }
}

function quoteCommandPart(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

/**
 * `hooks.json` owned by this service. `UserPromptSubmit` is the only event the
 * backend uses; the command prints `additionalContext` as JSON on stdout.
 */
export function buildHooksJson(opts: { nodeBinary: string; serverEntry: string }): string {
  const command = `${quoteCommandPart(opts.nodeBinary)} ${quoteCommandPart(opts.serverEntry)} hook user-prompt`
  const document = {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [{ type: 'command', command, timeout: 10 }],
        },
      ],
    },
  }
  return `${JSON.stringify(document, null, 2)}\n`
}
