import type { MemoryConfig } from '../core/config.ts'
import { MemError } from '../core/errors.ts'
import { ftsExpression, identifierTokens, queryTerms } from '../core/text.ts'
import type { Candidate, ChannelName, SearchRequest, SearchResult } from '../core/types.ts'
import type { ClassificationEngine } from '../classification/engine.ts'
import { cosine, type Embedder } from '../store/embeddings.ts'
import type { SqliteIndex } from '../store/sqlite-index.ts'

export interface RetrievalDeps {
  config: MemoryConfig
  index: SqliteIndex
  engine: ClassificationEngine
  embedder: Embedder
}

interface Ranked {
  memory_id: string
  rank: number
}

/**
 * Three-channel retrieval with RRF fusion and reserved slots.
 *
 * Classification narrows the candidate domain (FCA + lexical + vector all run
 * inside the matched concept extents); the exact channel is deliberately global
 * so identifiers are never lost to a misclassification.
 */
export async function searchMemories(deps: RetrievalDeps, request: SearchRequest): Promise<SearchResult> {
  const started = Date.now()
  const { config, index, engine } = deps
  const k = clamp(request.k ?? 10, 1, 50)
  const requestedChannels = request.channels ?? ['fca', 'lexical', 'vector', 'exact']
  const channels = [...new Set(requestedChannels)]

  const resolved = resolveConcepts(engine, request)
  const allowed = resolved.ids.length > 0 ? new Set(resolved.ids.flatMap((id) => engine.extent(id))) : null

  const ranked: Partial<Record<ChannelName, Ranked[]>> = {}

  if (channels.includes('fca') && resolved.ids.length > 0) {
    ranked.fca = rankConceptExtents(engine, index, resolved.ids)
  }

  if (channels.includes('lexical') && request.query) {
    const terms = queryTerms(request.query)
    if (terms.length > 0) {
      const hits = index.searchLexical(ftsExpression(terms), k * 6)
      const filtered = allowed === null ? hits : hits.filter((hit) => allowed.has(hit.memory_id))
      ranked.lexical = filtered.map((hit, position) => ({ memory_id: hit.memory_id, rank: position + 1 }))
    }
  }

  if (channels.includes('vector') && request.query) {
    const { dim, model } = config.embedding
    const rows = index.vectors(dim, model)
    if (rows.length > 0) {
      const queryVector = await deps.embedder.embed(request.query)
      const scored = rows
        .filter((row) => allowed === null || allowed.has(row.memory_id))
        .map((row) => ({ memory_id: row.memory_id, score: cosine(queryVector, row.embedding) }))
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score || (a.memory_id < b.memory_id ? -1 : 1))
        .slice(0, k * 2)
      ranked.vector = scored.map((row, position) => ({ memory_id: row.memory_id, rank: position + 1 }))
    }
  }

  if (channels.includes('exact') && request.query) {
    const tokens = identifierTokens(request.query)
    if (tokens.length > 0) {
      const ids = index.searchExactTokens(tokens)
      ranked.exact = ids.map((memory_id, position) => ({ memory_id, rank: position + 1 }))
    }
  }

  const scores = fuse(ranked, config.injection.rrfK, config.injection.rrfWeights)
  const ordered = applyReservedSlots(scores, ranked, config.injection.reservedSlots, k)

  let ids = ordered
  if (ids.length === 0 && !request.query && !request.concept) {
    ids = index
      .allLatest()
      .filter((row) => row.forgotten === 0)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
      .slice(0, k)
      .map((row) => row.memory_id)
  }

  const rows = index.latestMany(ids)
  const byId = new Map(rows.map((row) => [row.memory_id, row]))
  const candidates: Candidate[] = []
  for (const memory_id of ids) {
    const row = byId.get(memory_id)
    if (!row || row.forgotten !== 0) continue
    if (row.sensitive === 1 && !request.includeSensitive) continue
    const channelsFor = (Object.keys(ranked) as ChannelName[]).filter((channel) =>
      ranked[channel]?.some((entry) => entry.memory_id === memory_id),
    )
    candidates.push({
      memory_id: row.memory_id,
      version: row.version,
      content_hash: row.content_hash,
      concept_id: row.concept_id,
      score: Number((scores.get(memory_id) ?? 0).toFixed(6)),
      channels: channelsFor,
      ranks: Object.fromEntries(
        channelsFor.map((channel) => [channel, ranked[channel]?.find((entry) => entry.memory_id === memory_id)?.rank ?? null]),
      ) as Candidate['ranks'],
      tokens: 0,
      updated_at: row.updated_at,
      pin: row.pin === 1,
      sensitive: row.sensitive === 1,
      title: row.title,
    })
  }

  const activeChannels = (Object.keys(ranked) as ChannelName[]).filter((channel) => (ranked[channel] ?? []).length > 0)
  return {
    candidates: candidates.slice(0, k),
    strategy_version: 'v1',
    channels: activeChannels,
    classified: resolved.ids.length > 0,
    concept_ids: resolved.ids,
    took_ms: Date.now() - started,
  }
}

function resolveConcepts(engine: ClassificationEngine, request: SearchRequest): { ids: string[]; classified: boolean } {
  if (request.concept) {
    const concept = engine.concept(request.concept) ?? engine.findByLabel(request.concept)
    if (!concept) {
      throw new MemError('E_NOT_FOUND', `unknown concept or label: ${request.concept}`, {
        hint: 'use memory_lattice to list concepts and labels',
      })
    }
    return { ids: [concept.id], classified: true }
  }
  if (request.query) {
    const matches = engine.matchText(request.query).slice(0, 5)
    if (matches.length > 0) return { ids: matches.map((match) => match.concept.id), classified: true }
  }
  return { ids: [], classified: false }
}

/** Memories inside the matched concepts, freshest first. */
function rankConceptExtents(engine: ClassificationEngine, index: SqliteIndex, conceptIds: string[]): Ranked[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const conceptId of conceptIds) {
    const ids = engine.extent(conceptId)
    const rows = index.latestMany(ids)
    rows.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.memory_id < b.memory_id ? -1 : 1))
    for (const row of rows) {
      if (seen.has(row.memory_id)) continue
      seen.add(row.memory_id)
      ordered.push(row.memory_id)
    }
  }
  return ordered.map((memory_id, position) => ({ memory_id, rank: position + 1 }))
}

function fuse(
  ranked: Partial<Record<ChannelName, Ranked[]>>,
  rrfK: number,
  weights: Record<ChannelName, number>,
): Map<string, number> {
  const scores = new Map<string, number>()
  for (const channel of Object.keys(ranked) as ChannelName[]) {
    const weight = weights[channel] ?? 1
    for (const entry of ranked[channel] ?? []) {
      scores.set(entry.memory_id, (scores.get(entry.memory_id) ?? 0) + weight / (rrfK + entry.rank))
    }
  }
  return scores
}

/**
 * Reserved slots keep exact matches and concept matches from being drowned by
 * a long lexical tail (S design 5.5).
 */
function applyReservedSlots(
  scores: Map<string, number>,
  ranked: Partial<Record<ChannelName, Ranked[]>>,
  reserved: { exact: number; fca: number },
  k: number,
): string[] {
  const picked: string[] = []
  const seen = new Set<string>()
  const take = (channel: ChannelName, count: number): void => {
    for (const entry of (ranked[channel] ?? []).slice(0, count)) {
      if (seen.has(entry.memory_id) || picked.length >= k) continue
      seen.add(entry.memory_id)
      picked.push(entry.memory_id)
    }
  }
  take('exact', reserved.exact)
  take('fca', reserved.fca)
  const rest = [...scores.entries()]
    .filter(([id]) => !seen.has(id))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  for (const [id] of rest) {
    if (picked.length >= k) break
    picked.push(id)
  }
  return picked
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}
