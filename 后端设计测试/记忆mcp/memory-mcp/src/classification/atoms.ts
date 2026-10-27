import type { FacetLimits } from '../core/config.ts'
import { MemError } from '../core/errors.ts'

/**
 * Attribute atoms are the only free input of the classifier (`obs`).
 *
 * An atom is `namespace:value`, both lowercase ASCII. The namespace vocabulary
 * is controlled (12 namespaces by default); an unknown namespace is accepted
 * but reported as `provisional` so the caller can see it was outside the
 * vocabulary instead of silently growing the lattice.
 */

const NAMESPACE = /^[a-z][a-z0-9-]*$/
const VALUE = /^[a-z0-9][a-z0-9._-]*$/

export interface ParsedAtom {
  atom: string
  namespace: string
  value: string
  provisional: boolean
}

export function normalizeAtom(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
}

export function parseAtom(raw: string, limits: FacetLimits): ParsedAtom {
  const atom = normalizeAtom(raw)
  const separator = atom.indexOf(':')
  if (separator <= 0 || separator === atom.length - 1) {
    throw new MemError('E_FACET', `invalid facet atom "${raw}"`, {
      hint: 'use namespace:value, e.g. domain:k8s',
    })
  }
  const namespace = atom.slice(0, separator)
  const value = atom.slice(separator + 1)
  if (!NAMESPACE.test(namespace)) {
    throw new MemError('E_FACET', `invalid facet namespace "${namespace}"`, { hint: 'lowercase a-z, 0-9, -' })
  }
  if (!VALUE.test(value)) {
    throw new MemError('E_FACET', `invalid facet value "${value}"`, { hint: 'lowercase a-z, 0-9, . _ -' })
  }
  if (atom.length > limits.maxLength) {
    throw new MemError('E_FACET', `facet atom too long (${atom.length} > ${limits.maxLength})`, { details: { atom } })
  }
  return { atom, namespace, value, provisional: !limits.namespaces.includes(namespace) }
}

/**
 * Normalize, deduplicate and validate a facet list. Order is canonical
 * (sorted) so that equality and hashing are order-independent.
 */
export function normalizeFacets(input: unknown, limits: FacetLimits): string[] {
  const raw = Array.isArray(input) ? input : typeof input === 'string' && input.trim() ? [input] : []
  const seen = new Set<string>()
  const atoms: string[] = []
  for (const item of raw) {
    const parsed = parseAtom(String(item), limits)
    if (!seen.has(parsed.atom)) {
      seen.add(parsed.atom)
      atoms.push(parsed.atom)
    }
  }
  if (atoms.length > limits.maxPerMemory) {
    throw new MemError('E_FACET', `too many facets: ${atoms.length} > ${limits.maxPerMemory}`, {
      hint: 'keep 3-8 atoms; move the rest into the body',
    })
  }
  return atoms.sort()
}

/** Apply the vocabulary alias table (`kubernetes:k8s` → `domain:k8s`). */
export function applyAliases(atoms: string[], aliases: Record<string, string>): string[] {
  const mapped = atoms.map((atom) => aliases[atom] ?? atom)
  return [...new Set(mapped)].sort()
}

export function atomKey(atoms: string[]): string {
  return [...atoms].sort().join('\u0000')
}

export function namespaceOf(atom: string): string {
  const separator = atom.indexOf(':')
  return separator > 0 ? atom.slice(0, separator) : ''
}

export function valueOf(atom: string): string {
  const separator = atom.indexOf(':')
  return separator > 0 ? atom.slice(separator + 1) : atom
}

export function isSubset(a: string[], b: string[]): boolean {
  if (a.length > b.length) return false
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1
      j += 1
      continue
    }
    if (a[i] > b[j]) {
      j += 1
      continue
    }
    return false
  }
  return i === a.length
}

export function isStrictSubset(a: string[], b: string[]): boolean {
  return a.length < b.length && isSubset(a, b)
}

/**
 * Which vocabulary atoms are mentioned by free text (used to route a query to
 * concepts). Matching is token-based, not substring-based, so `k8s` does not
 * match `k8sx`.
 */
export function atomsMentionedIn(text: string, vocabulary: string[]): string[] {
  const haystack = ` ${text.toLowerCase()} `
  const matched: string[] = []
  for (const atom of vocabulary) {
    const value = valueOf(atom)
    if (!value) continue
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const boundary = new RegExp(`(^|[^a-z0-9._-])${escaped}([^a-z0-9._-]|$)`)
    if (boundary.test(haystack) || haystack.includes(` ${atom} `)) matched.push(atom)
  }
  return matched.sort()
}
