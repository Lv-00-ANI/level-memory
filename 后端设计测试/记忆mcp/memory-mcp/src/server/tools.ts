import { MemError } from '../core/errors.ts'
import type { ChannelName } from '../core/types.ts'
import type { MemoryService } from '../service.ts'

export interface ToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown>
}

const STRING = (description: string): Record<string, unknown> => ({ type: 'string', description })
const STRING_ARRAY = (description: string): Record<string, unknown> => ({
  type: 'array',
  items: { type: 'string' },
  description,
})

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new MemError('E_ARGS', `${key} must be a string`)
  return value
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = optionalString(args, key)
  if (value === undefined || value === '') throw new MemError('E_ARGS', `${key} is required`)
  return value
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new MemError('E_ARGS', `${key} must be a number`)
  return value
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new MemError('E_ARGS', `${key} must be a boolean`)
  return value
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new MemError('E_ARGS', `${key} must be an array of strings`)
  }
  return value as string[]
}

/**
 * The frozen tool surface (ADR-04). Tools are registered once per connection
 * and never added/removed dynamically: changing the tool set invalidates the
 * prompt prefix from the first changed schema token.
 */
export function buildTools(service: MemoryService, pHash: string): ToolSpec[] {
  return [
    {
      name: 'memory_write',
      description:
        'Store a memory. Provide 3-8 facet atoms (namespace:value) to classify it as a concept; omit facets to keep it as an unclassified element.',
      inputSchema: {
        type: 'object',
        properties: {
          content: STRING('Markdown content of the memory'),
          facets: STRING_ARRAY('Attribute atoms such as domain:k8s, task:debug (max 8)'),
          label: STRING('Optional human name for the concept (must be globally unique)'),
          tags: STRING_ARRAY('Free-form tags (not used for classification)'),
          related: STRING_ARRAY('Related memory ids'),
          pin: { type: 'boolean', description: 'Always include this memory in S0' },
          sensitive: { type: 'boolean', description: 'Never auto-inject; explicit read only' },
          session: STRING('Explicit session id (overrides the hook binding)'),
        },
        required: ['content'],
        additionalProperties: false,
      },
      handler: async (args) =>
        service.write({
          content: requiredString(args, 'content'),
          facets: optionalStringArray(args, 'facets'),
          label: optionalString(args, 'label'),
          tags: optionalStringArray(args, 'tags'),
          related: optionalStringArray(args, 'related'),
          pin: optionalBoolean(args, 'pin'),
          sensitive: optionalBoolean(args, 'sensitive'),
          session: optionalString(args, 'session'),
        }),
    },
    {
      name: 'memory_read',
      description: 'Read one memory (optionally a specific version) with its frontmatter.',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          version: { type: 'number', description: 'Version to read; defaults to the latest' },
          session: STRING('Explicit session id'),
        },
        required: ['memory_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const result = service.read(requiredString(args, 'memory_id'), optionalNumber(args, 'version'), optionalString(args, 'session'))
        return {
          memory_id: result.entry.frontmatter.memory_id,
          version: result.entry.frontmatter.version,
          content_hash: result.entry.frontmatter.content_hash,
          facets: result.entry.frontmatter.facets,
          concept_id: result.concept,
          label: result.label,
          gaze: result.entry.frontmatter.gaze,
          tags: result.entry.frontmatter.tags,
          related: result.entry.frontmatter.related,
          content: result.entry.body,
        }
      },
    },
    {
      name: 'memory_update',
      description: 'Update a memory body and/or its facets. Requires the current base_version (optimistic concurrency).',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          content: STRING('New Markdown content'),
          base_version: { type: 'number', description: 'Version you based this edit on' },
          facets: STRING_ARRAY('New facet atoms; omit to keep existing facets'),
          label: STRING('New concept label'),
          reason: STRING('Why the memory changed'),
          session: STRING('Explicit session id'),
        },
        required: ['memory_id', 'content', 'base_version'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const memoryId = requiredString(args, 'memory_id')
        const baseVersion = optionalNumber(args, 'base_version')
        if (baseVersion === undefined) throw new MemError('E_ARGS', 'base_version is required')
        const latest = service.store.latestRecord(memoryId)
        if (!latest) throw new MemError('E_NOT_FOUND', `memory not found: ${memoryId}`)
        return service.update({
          memory_id: memoryId,
          content: requiredString(args, 'content'),
          base_version: baseVersion,
          facets: optionalStringArray(args, 'facets') ?? latest.facets,
          label: optionalString(args, 'label') ?? latest.label ?? undefined,
          reason: optionalString(args, 'reason'),
          session: optionalString(args, 'session'),
        })
      },
    },
    {
      name: 'memory_forget',
      description: 'Forget a memory: it leaves the lattice and the index, but the file and history stay (append-only audit).',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          reason: STRING('Why it is being forgotten'),
          session: STRING('Explicit session id'),
        },
        required: ['memory_id', 'reason'],
        additionalProperties: false,
      },
      handler: async (args) =>
        service.forget(requiredString(args, 'memory_id'), requiredString(args, 'reason'), optionalString(args, 'session')),
    },
    {
      name: 'memory_gaze',
      description:
        'Change the gaze state. up = classify from facets (concept); none = suspend (element: leaves the lattice, data untouched).',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          gaze: { type: 'string', enum: ['up', 'none'], description: 'Target gaze state' },
          session: STRING('Explicit session id'),
        },
        required: ['memory_id', 'gaze'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const gaze = requiredString(args, 'gaze')
        if (gaze !== 'up' && gaze !== 'none') throw new MemError('E_ARGS', 'gaze must be "up" or "none"')
        return service.gaze({ memory_id: requiredString(args, 'memory_id'), gaze, session: optionalString(args, 'session') })
      },
    },
    {
      name: 'memory_search',
      description:
        'Search memories. Classification narrows the domain; the exact channel stays global so identifiers are never lost.',
      inputSchema: {
        type: 'object',
        properties: {
          query: STRING('Free-text or identifier query'),
          concept: STRING('Concept id or label to restrict to'),
          k: { type: 'number', description: 'Max candidates (1-50, default 10)' },
          channels: STRING_ARRAY('Subset of fca, lexical, vector, exact'),
          include_sensitive: { type: 'boolean', description: 'Include sensitive memories' },
          session: STRING('Explicit session id'),
        },
        additionalProperties: false,
      },
      handler: async (args) =>
        service.search({
          query: optionalString(args, 'query'),
          concept: optionalString(args, 'concept'),
          k: optionalNumber(args, 'k'),
          channels: optionalStringArray(args, 'channels') as ChannelName[] | undefined,
          includeSensitive: optionalBoolean(args, 'include_sensitive'),
          session: optionalString(args, 'session'),
        }),
    },
    {
      name: 'memory_context',
      description:
        'Compile an injection block (S0/S1/slot) under a token budget. Pass next_cursor from the previous call to receive only the delta.',
      inputSchema: {
        type: 'object',
        properties: {
          cursor: { type: 'number', description: 'Memory-event cursor from the previous call' },
          concept: STRING('Restrict to one concept id or label'),
          budget_tokens: { type: 'number', description: 'Token budget for this injection' },
          session: STRING('Explicit session id'),
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const result = await service.context({
          cursor: optionalNumber(args, 'cursor'),
          concept: optionalString(args, 'concept'),
          budget: optionalNumber(args, 'budget_tokens'),
          session: optionalString(args, 'session'),
          pHash,
        })
        return {
          text: result.plan.text,
          next_cursor: result.plan.next_cursor,
          tokens: result.plan.tokens,
          budget: result.plan.budget,
          delivery: result.plan.delivery,
          degraded: result.plan.degraded,
          injection_id: result.plan.injection_id,
          session: result.session,
        }
      },
    },
    {
      name: 'memory_lattice',
      description: 'Inspect the concept lattice. Without arguments: roots and stats. vocabulary: attribute atoms. concept: one concept with parents/children/memories.',
      inputSchema: {
        type: 'object',
        properties: {
          concept: STRING('Concept id or label'),
          vocabulary: { type: 'boolean', description: 'List attribute atoms with frequencies' },
        },
        additionalProperties: false,
      },
      handler: async (args) =>
        service.lattice({ concept: optionalString(args, 'concept'), vocabulary: optionalBoolean(args, 'vocabulary') }),
    },
    {
      name: 'memory_audit',
      description: 'Read injection audit records: one injection by id, events since a sequence, or the most recent injections.',
      inputSchema: {
        type: 'object',
        properties: {
          injection_id: STRING('Injection id from memory_context'),
          since_seq: { type: 'number', description: 'List log events after this sequence' },
          session: STRING('Explicit session id'),
        },
        additionalProperties: false,
      },
      handler: async (args) =>
        service.audit({
          injection_id: optionalString(args, 'injection_id'),
          since_seq: optionalNumber(args, 'since_seq'),
          session: optionalString(args, 'session'),
        }),
    },
    {
      name: 'memory_stats',
      description: 'Runtime counters: memories, concepts, atoms, index, session, delivery and degradations.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => service.stats(),
    },
    {
      name: 'memory_session',
      description: 'Bind or inspect the session id used to attribute events to a per-session Git log.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['bind', 'status'], description: 'bind a session id, or show the resolved one' },
          session: STRING('Session id to bind (required for action=bind)'),
        },
        required: ['action'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const action = requiredString(args, 'action')
        if (action !== 'bind' && action !== 'status') throw new MemError('E_ARGS', 'action must be "bind" or "status"')
        return service.session(action, optionalString(args, 'session'))
      },
    },
  ]
}
