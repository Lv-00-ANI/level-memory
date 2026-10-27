import { MemError } from '../core/errors.ts'
import type { MemoryService } from '../service.ts'

export interface ResourceSpec {
  uri: string
  name: string
  description: string
  mimeType: string
}

export const STATIC_RESOURCES: ResourceSpec[] = [
  { uri: 'memory://stats', name: 'Memory stats', description: 'Counters for memories, concepts, index and sessions', mimeType: 'application/json' },
  { uri: 'memory://lattice', name: 'Concept lattice', description: 'Root concepts and classification statistics', mimeType: 'application/json' },
  { uri: 'memory://entry/{memory_id}', name: 'Memory entry', description: 'One memory as Markdown; use @version to pin', mimeType: 'text/markdown' },
]

/**
 * Shared read-only resource surface. Resource URIs are stable API: DSH's
 * `mcp-resources` package advertises them next to the tools, and a change here
 * is a change to the model-visible prompt prefix.
 */
export function readResource(service: MemoryService, uri: string): { uri: string; mimeType: string; text: string } {
  if (uri === 'memory://stats') {
    return { uri, mimeType: 'application/json', text: JSON.stringify(service.stats(), null, 2) }
  }
  if (uri === 'memory://lattice') {
    return { uri, mimeType: 'application/json', text: JSON.stringify(service.lattice({}), null, 2) }
  }
  const entry = /^memory:\/\/entry\/([^@/]+)(?:@(\d+))?$/.exec(uri)
  if (!entry) throw new MemError('E_ARGS', `unsupported resource uri: ${uri}`)
  const version = entry[2] ? Number.parseInt(entry[2], 10) : undefined
  const result = service.read(entry[1], version)
  return { uri, mimeType: 'text/markdown', text: result.entry.body }
}
