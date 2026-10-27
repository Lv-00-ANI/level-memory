/**
 * Hand written YAML emitter (no parsing).
 *
 * The project forbids a YAML dependency, so generated artifacts are produced
 * from one IR: the JSON serialization is authoritative and this emitter is only
 * its human-readable rendering (ADR-12). The subset is deliberately small:
 * objects, block arrays, strings, numbers, booleans and null.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isComposite(value: unknown): boolean {
  return Array.isArray(value) || isRecord(value)
}

function isEmptyComposite(value: unknown): boolean {
  return (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0)
}

const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const RESERVED_KEYS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~'])

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function emitKey(key: string): string {
  return SAFE_KEY.test(key) && !RESERVED_KEYS.has(key.toLowerCase()) ? key : quote(key)
}

function emitScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null'
    return String(value)
  }
  if (typeof value === 'bigint') return quote(String(value))
  return quote(String(value))
}

function emitObjectEntries(entries: [string, unknown][], indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const [key, value] of entries) {
    const renderedKey = `${pad}${emitKey(key)}`
    if (!isComposite(value)) {
      lines.push(`${renderedKey}: ${emitScalar(value)}`)
    } else if (isEmptyComposite(value)) {
      lines.push(`${renderedKey}: ${Array.isArray(value) ? '[]' : '{}'}`)
    } else {
      lines.push(`${renderedKey}:`)
      lines.push(...emitNode(value, indent + 2))
    }
  }
  return lines
}

function emitArrayItems(items: unknown[], indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const item of items) {
    if (!isComposite(item)) {
      lines.push(`${pad}- ${emitScalar(item)}`)
      continue
    }
    if (isEmptyComposite(item)) {
      lines.push(`${pad}- ${Array.isArray(item) ? '[]' : '{}'}`)
      continue
    }
    if (Array.isArray(item)) {
      lines.push(`${pad}-`)
      lines.push(...emitNode(item, indent + 2))
      continue
    }
    const entries = Object.entries(item as Record<string, unknown>)
    const [firstKey, firstValue] = entries[0]!
    // Block sequence of mappings: keep the first key on the dash line and align
    // the remaining keys two columns to the right (canonical YAML layout).
    if (!isComposite(firstValue)) {
      lines.push(`${pad}- ${emitKey(firstKey)}: ${emitScalar(firstValue)}`)
    } else if (isEmptyComposite(firstValue)) {
      lines.push(`${pad}- ${emitKey(firstKey)}: ${Array.isArray(firstValue) ? '[]' : '{}'}`)
    } else {
      lines.push(`${pad}- ${emitKey(firstKey)}:`)
      lines.push(...emitNode(firstValue, indent + 4))
    }
    if (entries.length > 1) {
      lines.push(...emitObjectEntries(entries.slice(1), indent + 2))
    }
  }
  return lines
}

function emitNode(value: unknown, indent: number): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${' '.repeat(indent)}[]`]
    return emitArrayItems(value, indent)
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    if (entries.length === 0) return [`${' '.repeat(indent)}{}`]
    return emitObjectEntries(entries, indent)
  }
  return [`${' '.repeat(indent)}${emitScalar(value)}`]
}

/** Render a JSON-shaped value as block-style YAML (2-space indent, trailing newline). */
export function toYaml(value: unknown): string {
  const lines = emitNode(value, 0)
  return `${lines.join('\n')}\n`
}
