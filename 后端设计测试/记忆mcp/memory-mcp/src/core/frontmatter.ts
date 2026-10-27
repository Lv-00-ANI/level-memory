import { MemError } from './errors.ts'
import { sha256Tagged, stableStringify } from './hash.ts'

/**
 * A deliberately small YAML-subset frontmatter parser.
 *
 * Supported: `key: scalar`, inline arrays `[a, b]`, single/double quoted
 * strings, booleans, integers, floats, null. Everything else is rejected with
 * an explicit error instead of being guessed at.
 */

export interface ParsedDocument {
  data: Record<string, unknown>
  body: string
}

const KEY = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/

export function parseDocument(text: string, source = '<memory>'): ParsedDocument {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    throw new MemError('E_ARGS', `${source}: frontmatter must start with '---'`)
  }
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) {
    throw new MemError('E_ARGS', `${source}: frontmatter is not closed with '---'`)
  }
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n/, '')
  const data: Record<string, unknown> = {}

  for (const [index, rawLine] of header.split('\n').entries()) {
    const line = rawLine.trimEnd()
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\s/.test(line)) {
      throw new MemError('E_ARGS', `${source}: nested frontmatter is not supported (line ${index + 2})`, {
        hint: 'use inline arrays such as facets: [domain:k8s, task:debug]',
      })
    }
    const match = KEY.exec(line)
    if (!match) {
      throw new MemError('E_ARGS', `${source}: cannot parse frontmatter line ${index + 2}: ${line}`)
    }
    const key = match[1]
    const valueText = match[2]
    if (valueText === '|' || valueText === '>' || valueText.startsWith('|') || valueText.startsWith('>')) {
      throw new MemError('E_ARGS', `${source}: block scalars are not supported (line ${index + 2})`, {
        hint: 'keep metadata on one line',
      })
    }
    data[key] = parseValue(valueText, `${source}:${key}`)
  }

  return { data, body }
}

function parseValue(raw: string, where: string): unknown {
  const value = raw.trim()
  if (value === '') return ''
  if (value === '[]') return []
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new MemError('E_ARGS', `${where}: unterminated inline array`)
    return splitInlineArray(value.slice(1, -1)).map((item) => parseScalar(item, where))
  }
  return parseScalar(value, where)
}

function parseScalar(raw: string, where: string): unknown {
  const value = raw.trim()
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new MemError('E_ARGS', `${where}: unterminated single quote`)
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) throw new MemError('E_ARGS', `${where}: unterminated double quote`)
    try {
      return JSON.parse(value)
    } catch {
      throw new MemError('E_ARGS', `${where}: invalid double-quoted string`)
    }
  }
  if (value === 'null' || value === '~') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10)
  if (/^-?\d+\.\d+$/.test(value)) return Number.parseFloat(value)
  return value
}

function splitInlineArray(inner: string): string[] {
  const items: string[] = []
  let current = ''
  let quote: string | null = null
  for (const char of inner) {
    if (quote) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === ',') {
      items.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim()) items.push(current)
  return items
}

const KEY_ORDER = [
  'memory_id',
  'version',
  'content_hash',
  'facets',
  'concept_id',
  'label',
  'gaze',
  'created_at',
  'updated_at',
  'source_session',
  'tags',
  'related',
  'pin',
  'sensitive',
]

export function serializeDocument(data: Record<string, unknown>, body: string): string {
  const keys = [
    ...KEY_ORDER.filter((key) => data[key] !== undefined),
    ...Object.keys(data).filter((key) => !KEY_ORDER.includes(key) && data[key] !== undefined),
  ]
  const lines = ['---']
  for (const key of keys) lines.push(`${key}: ${serializeValue(data[key])}`)
  lines.push('---')
  return `${lines.join('\n')}\n${body}`
}

function serializeValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => serializeScalar(item)).join(', ')}]`
  return serializeScalar(value)
}

function serializeScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const text = String(value)
  if (text === '') return "''"
  if (/^[A-Za-z0-9][A-Za-z0-9 _./:@+-]*$/.test(text) && !/^(true|false|null|~)$/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) {
    return text
  }
  return `'${text.replace(/'/g, "''")}'`
}

/**
 * Content hash: body plus the identity-bearing metadata. `version`,
 * `updated_at`, `content_hash`, `gaze`, `label` and `concept_id` are excluded:
 * gaze and naming are derived/observational state, not content.
 */
export function contentHashOf(data: Record<string, unknown>, body: string): string {
  const identity = {
    facets: normalizeStringArray(data.facets).sort(),
    tags: normalizeStringArray(data.tags).sort(),
    related: normalizeStringArray(data.related).sort(),
    pin: data.pin === true,
    sensitive: data.sensitive === true,
    body: body.replace(/\r\n/g, '\n').replace(/\s+$/g, ''),
  }
  return sha256Tagged(stableStringify(identity))
}

export function normalizeStringArray(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean)
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}
