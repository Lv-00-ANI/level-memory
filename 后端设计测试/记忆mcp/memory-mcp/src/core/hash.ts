import { createHash } from 'node:crypto'

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function sha256Tagged(input: string | Uint8Array): string {
  return `sha256:${sha256Hex(input)}`
}

/**
 * JSON with recursively sorted object keys. Used for content hashing and for
 * comparing two structures by value, so that key order can never change a hash.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const item = source[key]
      if (item !== undefined) out[key] = sortValue(item)
    }
    return out
  }
  return value
}

export function shortHash(input: string, length = 8): string {
  return sha256Hex(input).slice(0, length)
}

/** 32-bit stable hash used by the token (identifier) index. */
export function tokenHash(token: string): number {
  return createHash('sha256').update(token.toLowerCase()).digest().readUInt32BE(0)
}
