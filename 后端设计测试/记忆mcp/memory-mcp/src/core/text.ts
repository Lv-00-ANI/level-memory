const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g

/**
 * Deterministic token estimate. No tokenizer dependency: CJK counts one token
 * per character, latin text is estimated at 4 characters or 0.75 tokens per
 * word, whichever is larger. Calibration lives in `MemoryConfig.tokenCalibration`.
 */
export function estimateTokens(text: string, calibration = 1): number {
  if (!text) return 0
  const cjkCount = (text.match(CJK) ?? []).length
  const latin = text.replace(CJK, ' ')
  const words = latin.split(/\s+/).filter(Boolean).length
  const chars = latin.replace(/\s+/g, '').length
  const raw = cjkCount + Math.max(words * 0.75, chars / 4)
  return Math.max(1, Math.ceil(raw * calibration))
}

export function truncateToTokens(text: string, maxTokens: number, calibration = 1): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(text, calibration) <= maxTokens) return text
  const chars = Array.from(text)
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (estimateTokens(chars.slice(0, mid).join(''), calibration) <= maxTokens) low = mid
    else high = mid - 1
  }
  return chars.slice(0, low).join('')
}

/** Split a free-form query into FTS-safe terms. */
export function queryTerms(query: string): string[] {
  const seen = new Set<string>()
  const terms: string[] = []
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}_.:@/+-]+/u)) {
    const term = raw.replace(/^[._:@/+-]+|[._:@/+-]+$/g, '')
    if (term.length < 2 || seen.has(term)) continue
    seen.add(term)
    terms.push(term)
    if (terms.length >= 32) break
  }
  return terms
}

const IDENTIFIER = /[A-Za-z0-9][A-Za-z0-9_.:@/-]{2,}/g

/** Identifier-looking tokens that deserve the exact channel. */
export function identifierTokens(query: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of query.matchAll(IDENTIFIER)) {
    const token = match[0]
    if (!/[0-9_.:@/-]/.test(token) && token.length < 4) continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(token)
    if (out.length >= 8) break
  }
  return out
}

/**
 * FTS5 MATCH expression: every term quoted and OR-ed, so operators cannot leak
 * in. OR (not AND) because recall matters more than precision here; bm25 still
 * ranks documents that match more terms higher.
 */
export function ftsExpression(terms: string[]): string {
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ')
}

export function slugify(text: string, fallback = 'memo'): string {
  const ascii = text
    .normalize('NFKD')
    .replace(/[^\p{ASCII}]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return ascii.length >= 2 ? ascii : fallback
}

export function isoNow(clock: () => Date = () => new Date()): string {
  return clock().toISOString()
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
