import { join } from 'node:path'
import type { DeliveryMode, HarnessProfile } from '../../core/types.ts'

/** Generic MCP client emitter (`mcpServers` shape, stdio only). */

export interface GenericMcpOptions {
  nodeBinary: string
  serverEntry: string
  workspaceRoot: string
  memoryHome: string
  delivery: DeliveryMode
}

export function buildMcpJson(profile: HarnessProfile, opts: GenericMcpOptions): string {
  const serverName = profile.entry.serverName
  const document = {
    mcpServers: {
      [serverName]: {
        command: opts.nodeBinary,
        args: [opts.serverEntry, 'serve', '--stdio'],
        cwd: opts.workspaceRoot,
        env: {
          MEMORY_HOME: opts.memoryHome,
          MEMORY_DELIVERY: opts.delivery,
          MEMORY_MCP_INSTRUCTIONS: join(opts.memoryHome, 'harness', profile.id, 'instructions.md'),
        },
      },
    },
  }
  return `${JSON.stringify(document, null, 2)}\n`
}
