import { join } from 'node:path'
import type { MemoryConfig } from './core/config.ts'
import { loadConfig } from './core/config.ts'
import { MemError } from './core/errors.ts'
import { atomicWrite, ensureDir } from './core/fsx.ts'
import { sha256Tagged } from './core/hash.ts'
import { estimateTokens, identifierTokens, truncateToTokens } from './core/text.ts'
import type {
  Degradation,
  DeliveryMode,
  Gaze,
  InjectionPlan,
  LatticeDocument,
  SearchRequest,
  SearchResult,
} from './core/types.ts'
import { normalizeFacets } from './classification/atoms.ts'
import { ClassificationEngine } from './classification/engine.ts'
import { compileInjection, renderInjectionText, renderItemText, type InjectionItem } from './injection/compiler.ts'
import { recordInjection } from './injection/audit.ts'
import { searchMemories } from './retrieval/search.ts'
import { createEmbedder, type Embedder } from './store/embeddings.ts'
import { MemoryStore, titleOf } from './store/memory-store.ts'
import { SessionManager } from './store/session-manager.ts'
import { SqliteIndex, type MemoryRow } from './store/sqlite-index.ts'

export interface WriteResponse {
  memory_id: string
  version: number
  content_hash: string
  concept_id: string | null
  label: string | null
  gaze: Gaze
  deduped: boolean
}

export interface WriteRequest {
  content: string
  facets?: string[]
  label?: string
  tags?: string[]
  related?: string[]
  pin?: boolean
  sensitive?: boolean
  session?: string
}

export interface UpdateRequest {
  memory_id: string
  content: string
  base_version: number
  facets?: string[]
  label?: string
  reason?: string
  session?: string
}

export interface GazeRequest {
  memory_id: string
  gaze: Gaze
  session?: string
}

export interface ContextRequest {
  cursor?: number
  concept?: string
  budget?: number
  session?: string
  pHash?: string | null
}

export interface ContextResponse {
  plan: InjectionPlan
  session: string
  recorded: boolean
}

export interface LatticeRequest {
  concept?: string
  vocabulary?: boolean
}

export interface AuditRequest {
  injection_id?: string
  since_seq?: number
  session?: string
}

export interface StatsResponse {
  memories: number
  versions: number
  concepts: number
  atoms: number
  labels: number
  index: ReturnType<SqliteIndex['stats']>
  session: ReturnType<SessionManager['status']>
  delivery: string
  degraded: string[]
}

/**
 * Service facade: the only place that coordinates store, index, classifier,
 * log and injector. Tool handlers call this; nothing else reaches into the
 * lower layers.
 */
export class MemoryService {
  readonly config: MemoryConfig
  readonly store: MemoryStore
  readonly index: SqliteIndex
  readonly sessions: SessionManager
  engine: ClassificationEngine
  private readonly embedder: Embedder
  private lastLattice: LatticeDocument | null = null

  private constructor(
    config: MemoryConfig,
    store: MemoryStore,
    index: SqliteIndex,
    sessions: SessionManager,
    engine: ClassificationEngine,
    embedder: Embedder,
  ) {
    this.config = config
    this.store = store
    this.index = index
    this.sessions = sessions
    this.engine = engine
    this.embedder = embedder
  }

  static async open(config: MemoryConfig = loadConfig()): Promise<MemoryService> {
    const store = new MemoryStore(config)
    store.init()
    const index = new SqliteIndex(config.dbPath)
    index.open()
    const sessions = new SessionManager(config)
    sessions.init()

    const records = store.listLatest()
    const observations = records
      .filter((record) => record.gaze === 'up' && record.facets.length > 0)
      .map((record) => ({ memory_id: record.memory_id, facets: record.facets }))
    const doc = index.loadLattice()
    const engine = doc ? ClassificationEngine.restore(observations, doc) : ClassificationEngine.build(observations)
    const service = new MemoryService(config, store, index, sessions, engine, createEmbedder(config.embedding))
    service.lastLattice = doc
    service.syncLattice()
    await service.reindexIfEmpty(records)
    return service
  }

  close(): void {
    this.index.close()
    this.sessions.close()
  }

  // -------------------------------------------------------------------------
  // Memory operations
  // -------------------------------------------------------------------------

  async write(request: WriteRequest): Promise<WriteResponse> {
    const facets = normalizeFacets(request.facets, this.config.facets)
    if (facets.length === 0 && request.label) {
      throw new MemError('E_ARGS', 'a label requires facets: elements have no concept to name')
    }
    const preview = this.engine.previewConcept(facets)
    this.assertLabelAvailable(request.label, preview?.id ?? null)
    const session = this.sessions.resolve(request.session).session_id

    const result = this.store.write({
      content: request.content,
      facets,
      conceptId: preview?.id ?? null,
      label: request.label ?? null,
      gaze: facets.length > 0 ? 'up' : 'none',
      tags: request.tags,
      related: request.related,
      pin: request.pin,
      sensitive: request.sensitive,
      session,
    })

    if (result.deduped) {
      const latest = this.store.latestRecord(result.memory_id)
      return {
        memory_id: result.memory_id,
        version: result.version,
        content_hash: result.content_hash,
        concept_id: latest?.concept_id ?? null,
        label: latest?.label ?? null,
        gaze: latest?.gaze ?? 'none',
        deduped: true,
      }
    }

    let conceptId: string | null = null
    if (facets.length > 0) {
      const concept = this.engine.insert(result.memory_id, facets, this.config.clock().toISOString())
      conceptId = concept?.id ?? null
      if (request.label && conceptId) this.engine.setLabel(conceptId, request.label)
    }
    this.syncLattice()
    await this.indexMemory(result.memory_id, result.version, this.config.clock().toISOString(), session)
    this.logEvent(
      'memory.write',
      {
        memory_id: result.memory_id,
        version: result.version,
        content_hash: result.content_hash,
        concept_id: conceptId,
        facets,
      },
      session,
    )

    return {
      memory_id: result.memory_id,
      version: result.version,
      content_hash: result.content_hash,
      concept_id: conceptId,
      label: request.label ?? null,
      gaze: facets.length > 0 ? 'up' : 'none',
      deduped: false,
    }
  }

  async update(request: UpdateRequest): Promise<WriteResponse> {
    const facets = normalizeFacets(request.facets, this.config.facets)
    const preview = this.engine.previewConcept(facets)
    this.assertLabelAvailable(request.label, preview?.id ?? null)
    const session = this.sessions.resolve(request.session).session_id
    const latest = this.store.latestRecord(request.memory_id)
    if (!latest) throw new MemError('E_NOT_FOUND', `memory not found: ${request.memory_id}`)

    const result = this.store.update({
      memory_id: request.memory_id,
      content: request.content,
      base_version: request.base_version,
      facets,
      conceptId: preview?.id ?? null,
      label: request.label ?? null,
      gaze: facets.length > 0 ? 'up' : 'none',
    })

    if (result.deduped) {
      return {
        memory_id: result.memory_id,
        version: result.version,
        content_hash: result.content_hash,
        concept_id: latest.concept_id,
        label: latest.label,
        gaze: latest.gaze,
        deduped: true,
      }
    }

    this.engine.remove(request.memory_id)
    let conceptId: string | null = null
    if (facets.length > 0) {
      const concept = this.engine.insert(request.memory_id, facets, this.config.clock().toISOString())
      conceptId = concept?.id ?? null
      if (request.label && conceptId) this.engine.setLabel(conceptId, request.label)
    }
    this.syncLattice()
    await this.indexMemory(request.memory_id, result.version, this.config.clock().toISOString(), session)
    this.logEvent(
      'memory.update',
      {
        memory_id: request.memory_id,
        version: result.version,
        content_hash: result.content_hash,
        concept_id: conceptId,
        facets,
        reason: request.reason ?? null,
      },
      session,
    )

    return {
      memory_id: result.memory_id,
      version: result.version,
      content_hash: result.content_hash,
      concept_id: conceptId,
      label: request.label ?? null,
      gaze: facets.length > 0 ? 'up' : 'none',
      deduped: false,
    }
  }

  async gaze(request: GazeRequest): Promise<WriteResponse> {
    const latest = this.store.latestRecord(request.memory_id)
    if (!latest) throw new MemError('E_NOT_FOUND', `memory not found: ${request.memory_id}`)
    const session = this.sessions.resolve(request.session).session_id

    if (request.gaze === 'up') {
      if (latest.facets.length === 0) {
        throw new MemError('E_FACET', 'cannot gaze up without facets', {
          hint: 'add facets first (memory_update) or keep the memory as an element',
        })
      }
      const preview = this.engine.previewConcept(latest.facets)
      this.assertLabelAvailable(latest.label, preview?.id ?? null)
      const result = this.store.setGaze(request.memory_id, 'up', preview?.id ?? null, latest.label)
      this.engine.remove(request.memory_id)
      const concept = this.engine.insert(request.memory_id, latest.facets, this.config.clock().toISOString())
      if (latest.label && concept) this.engine.setLabel(concept.id, latest.label)
      this.syncLattice()
      await this.indexMemory(request.memory_id, result.version, this.config.clock().toISOString(), session)
      this.logEvent('memory.gaze', { memory_id: request.memory_id, gaze: 'up', concept_id: concept?.id ?? null }, session)
      return {
        memory_id: request.memory_id,
        version: result.version,
        content_hash: result.content_hash,
        concept_id: concept?.id ?? null,
        label: latest.label,
        gaze: 'up',
        deduped: false,
      }
    }

    const pruned = this.engine.remove(request.memory_id)
    const result = this.store.setGaze(request.memory_id, 'none', null, null)
    this.syncLattice()
    this.index.setAtoms(request.memory_id, [])
    this.index.upsertLatest({
      ...this.rowOf(request.memory_id),
      concept_id: null,
      facets: JSON.stringify(latest.facets),
      version: result.version,
      updated_at: this.config.clock().toISOString(),
    })
    this.logEvent('memory.gaze', { memory_id: request.memory_id, gaze: 'none', concept_id: null, pruned_concepts: pruned.length }, session)
    return {
      memory_id: request.memory_id,
      version: result.version,
      content_hash: result.content_hash,
      concept_id: null,
      label: null,
      gaze: 'none',
      deduped: false,
    }
  }

  async forget(memoryId: string, reason: string, sessionId?: string): Promise<{ forgotten: boolean }> {
    const session = this.sessions.resolve(sessionId).session_id
    this.engine.remove(memoryId)
    const result = this.store.forget(memoryId, reason)
    this.syncLattice()
    this.index.removeMemory(memoryId)
    this.logEvent('memory.forget', { memory_id: memoryId, reason }, session)
    return { forgotten: result.forgotten }
  }

  read(memoryId: string, version?: number, sessionId?: string): { entry: ReturnType<MemoryStore['read']>; label: string | null; concept: string | null } {
    const entry = this.store.read(memoryId, version)
    const session = this.sessions.resolve(sessionId).session_id
    this.logEvent('memory.read', { memory_id: memoryId, version: entry.frontmatter.version }, session)
    const concept = entry.frontmatter.concept_id ?? null
    return { entry, label: entry.frontmatter.label ?? null, concept }
  }

  async search(request: SearchRequest): Promise<SearchResult> {
    return searchMemories(
      { config: this.config, index: this.index, engine: this.engine, embedder: this.embedder },
      request,
    )
  }

  // -------------------------------------------------------------------------
  // Injection
  // -------------------------------------------------------------------------

  async context(request: ContextRequest = {}): Promise<ContextResponse> {
    const session = this.sessions.resolve(request.session).session_id
    const memoryCursor = this.index.memorySeq()
    const cursor = request.cursor ?? memoryCursor
    const conceptIds = request.concept ? this.resolveConceptIds(request.concept) : []

    const pinnedRows = this.index.pinned(32).filter((row) => row.sensitive !== 1)
    const deltaRows = cursor < memoryCursor ? this.index.updatedAfter(cursor, 12) : this.recentRows(12)
    const conceptRows = conceptIds.length > 0 ? this.index.latestByConcept(conceptIds) : []

    const pinned = await this.itemsFromRows(pinnedRows, true)
    const selectedRows = dedupeRows([...deltaRows, ...conceptRows]).filter(
      (row) => row.pin !== 1 && row.sensitive !== 1 && row.concept_id !== null,
    )
    const selected = await this.itemsFromRows(selectedRows, false)

    const budget = request.budget ?? this.config.injection.maxInjectTokens
    const plan = compileInjection(this.config, {
      pinned,
      selected,
      budget,
      cursor,
      delivery: this.config.delivery,
      pHash: request.pHash ?? null,
      previousPHash: this.sessions.pHash(),
      calibration: this.config.injection.tokenCalibration,
    })
    if (request.pHash) this.sessions.setPHash(request.pHash)
    const audit = recordInjection({ config: this.config, index: this.index, sessions: this.sessions }, plan, session)
    return { plan, session, recorded: audit.created }
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  lattice(request: LatticeRequest = {}): Record<string, unknown> {
    if (request.vocabulary) {
      return {
        vocabulary: this.engine.vocabulary(),
        atoms: this.engine.stats().atoms,
        concepts: this.engine.stats().concepts,
      }
    }
    if (request.concept) {
      const concept = this.engine.concept(request.concept) ?? this.engine.findByLabel(request.concept)
      if (!concept) throw new MemError('E_NOT_FOUND', `unknown concept or label: ${request.concept}`)
      const extents = this.engine.extent(concept.id)
      return {
        id: concept.id,
        label: concept.label,
        intent: concept.intent,
        parents: this.engine.parents(concept.id).map((parent) => ({ id: parent.id, label: parent.label, intent: parent.intent })),
        children: this.engine.children(concept.id).map((child) => ({ id: child.id, label: child.label, intent: child.intent })),
        memories: this.index.latestMany(extents).map((row) => ({ memory_id: row.memory_id, title: row.title, updated_at: row.updated_at })),
      }
    }
    const roots = this.engine
      .toDoc()
      .concepts.filter((concept) => this.engine.parents(concept.id).length === 0)
      .slice(0, 50)
    return {
      stats: this.engine.stats(),
      roots: roots.map((concept) => ({ id: concept.id, label: concept.label, intent: concept.intent, extent: this.engine.extent(concept.id).length })),
    }
  }

  audit(request: AuditRequest = {}): Record<string, unknown> {
    if (request.injection_id) {
      const row = this.index.getProjection(request.injection_id)
      if (!row) throw new MemError('E_NOT_FOUND', `unknown injection: ${request.injection_id}`)
      const segments = JSON.parse(row.segments_json) as {
        id: string
        hash: string
        tokens: number
        items?: { memory_id: string; version: number }[]
      }[]
      const degraded = JSON.parse(row.degraded_json) as Degradation[]
      return {
        injection_id: row.injection_id,
        ts: row.ts,
        commit: row.commit_hash,
        delivery: row.delivery,
        ops: JSON.parse(row.ops_json),
        segments,
        degraded,
        tokens: row.tokens,
        budget: row.budget,
        strategy_version: row.strategy_version,
        // I8: rebuild exactly what the model saw, from the referenced versions.
        reconstructed_text: this.reconstructInjection(segments, degraded, row.delivery as DeliveryMode),
      }
    }
    if (typeof request.since_seq === 'number') {
      return { events: this.index.eventsSince(request.since_seq, 100) }
    }
    return { injections: this.index.listProjections(20) }
  }

  stats(): StatsResponse {
    const counts = this.store.counts()
    const classification = this.engine.stats()
    return {
      memories: counts.memories,
      versions: counts.versions,
      concepts: classification.concepts,
      atoms: classification.atoms,
      labels: classification.labels,
      index: this.index.stats(),
      session: this.sessions.status(),
      delivery: this.config.delivery,
      degraded:
        this.config.delivery === 'segment'
          ? []
          : [
              'S0_REPLACE->TAIL_APPEND',
              'S1_REPLACE->TAIL_APPEND',
              'SLOT_REPLACE->TAIL_APPEND',
              'RETROACTIVE_INSERT->UNAVAILABLE',
            ],
    }
  }

  session(action: 'status' | 'bind', sessionId?: string): ReturnType<SessionManager['status']> | { session_id: string; source: string } {
    if (action === 'bind') {
      if (!sessionId) throw new MemError('E_ARGS', 'bind requires a session id')
      return this.sessions.bind(sessionId)
    }
    return this.sessions.status()
  }

  // -------------------------------------------------------------------------
  // Rebuild
  // -------------------------------------------------------------------------

  async rebuild(): Promise<{ memories: number; concepts: number; events: number }> {
    this.index.dropAll()
    const records = this.store.listLatest()
    const observations = records
      .filter((record) => record.gaze === 'up' && record.facets.length > 0)
      .map((record) => ({ memory_id: record.memory_id, facets: record.facets }))
    const engine = ClassificationEngine.build(observations, this.config.clock().toISOString())
    this.engine = engine
    this.lastLattice = null
    this.syncLattice()

    const rebuildSession = this.sessions.resolve().session_id
    for (const record of records) {
      if (record.forgotten) continue
      await this.indexMemory(record.memory_id, record.version, record.updated_at, rebuildSession)
    }

    let events = 0
    for (const session of this.sessions.listSessions()) {
      for (const { commit, event } of this.sessions.log(session).readRefWithCommits('refs/heads/main')) {
        this.index.insertLogEvent(event, commit, sha256Tagged(JSON.stringify(event.payload)))
        events += 1
      }
    }
    this.sessions.bumpSeq(Math.max(this.sessions.currentSeq(), this.index.maxSeq()))
    return { memories: records.length, concepts: engine.stats().concepts, events }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async reindexIfEmpty(records: ReturnType<MemoryStore['listLatest']>): Promise<void> {
    if (records.length === 0) return
    const stats = this.index.stats()
    if (stats.memories > 0) return
    for (const record of records) {
      if (record.forgotten) continue
      await this.indexMemory(record.memory_id, record.version, record.updated_at, this.sessions.resolve().session_id)
    }
  }

  private async indexMemory(memoryId: string, version: number, updatedAt: string, session: string): Promise<void> {
    const record = this.store.latestRecord(memoryId)
    if (!record) return
    const entry = this.store.read(memoryId, version)
    const row: MemoryRow = {
      memory_id: memoryId,
      version,
      content_hash: record.content_hash,
      concept_id: record.concept_id ?? null,
      facets: JSON.stringify(record.facets),
      file_path: record.file_path,
      tags: JSON.stringify(entry.frontmatter.tags),
      updated_at: updatedAt,
      pin: entry.frontmatter.pin ? 1 : 0,
      sensitive: entry.frontmatter.sensitive ? 1 : 0,
      title: titleOf(entry.body),
      forgotten: record.forgotten ? 1 : 0,
    }
    this.index.upsertLatest(row)
    this.index.insertVersion(row, entry.frontmatter.created_at, session)
    this.index.replaceSearchRows(memoryId, version, entry.body, identifierTokens(entry.body), row.content_hash)
    this.index.setAtoms(memoryId, record.gaze === 'up' ? record.facets : [])
    const vector = await this.embedder.embed(`${record.facets.join(' ')}\n${entry.body}`)
    this.index.upsertVector(memoryId, version, vector, this.config.embedding.model)
  }

  private rowOf(memoryId: string): MemoryRow {
    const row = this.index.latest(memoryId)
    if (!row) throw new MemError('E_INDEX', `missing index row for ${memoryId}`)
    return row
  }

  private assertLabelAvailable(label: string | null | undefined, conceptId: string | null): void {
    if (!label) return
    const owner = this.engine.findByLabel(label)
    if (owner && owner.id !== conceptId) {
      throw new MemError('E_CONCEPT', `label "${label}" already names concept ${owner.id}`, {
        hint: 'labels are global; pick a unique one or omit it',
        details: { label, concept_id: owner.id },
      })
    }
  }

  private syncLattice(): void {
    const doc = this.engine.toDoc()
    const previous = this.lastLattice
    const previousConcepts = new Map((previous?.concepts ?? []).map((concept) => [concept.id, concept]))
    const nextConcepts = new Map(doc.concepts.map((concept) => [concept.id, concept]))
    for (const id of previousConcepts.keys()) {
      if (!nextConcepts.has(id)) this.index.deleteConcept(id)
    }
    for (const concept of doc.concepts) {
      const before = previousConcepts.get(concept.id)
      if (!before || before.label !== concept.label || JSON.stringify(before.intent) !== JSON.stringify(concept.intent)) {
        this.index.upsertConcept(concept)
      }
    }
    const previousEdges = new Set((previous?.edges ?? []).map((edge) => `${edge.parent}>${edge.child}`))
    const nextEdges = new Set(doc.edges.map((edge) => `${edge.parent}>${edge.child}`))
    for (const key of previousEdges) {
      if (nextEdges.has(key)) continue
      const [parent, child] = key.split('>')
      this.index.deleteEdge(parent, child)
    }
    for (const key of nextEdges) {
      if (previousEdges.has(key)) continue
      const [parent, child] = key.split('>')
      this.index.upsertEdge({ parent, child })
    }
    this.lastLattice = doc
    ensureDir(this.config.indexDir)
    atomicWrite(join(this.config.indexDir, 'fca_lattice.json'), `${JSON.stringify(doc, null, 2)}\n`)
  }

  private logEvent(type: Parameters<SessionManager['append']>[0], payload: Record<string, unknown>, session: string): void {
    const appended = this.sessions.append(type, payload, session)
    this.index.insertLogEvent(appended.event, appended.commit, sha256Tagged(JSON.stringify(appended.event.payload)))
  }

  /**
   * Rebuild the model-visible text from the references recorded in the audit
   * row. Versions are immutable, so this reproduces the original bytes even
   * after the memory has been updated (missing versions are skipped).
   */
  private reconstructInjection(
    segments: { id: string; items?: { memory_id: string; version: number }[] }[],
    degraded: Degradation[],
    delivery: DeliveryMode,
  ): string {
    const parts = segments
      .filter((segment) => segment.id !== 'P')
      .map((segment) => {
        const lines: string[] = []
        for (const ref of segment.items ?? []) {
          try {
            const entry = this.store.read(ref.memory_id, ref.version)
            const text = truncateToTokens(
              entry.body.replace(/\s+/g, ' ').trim(),
              240,
              this.config.injection.tokenCalibration,
            )
            lines.push(renderItemText(titleOf(entry.body), text))
          } catch {
            // Version no longer readable: leave it out rather than invent text.
          }
        }
        return { id: segment.id, content: lines.join('\n') }
      })
    return renderInjectionText(parts, degraded, delivery)
  }

  private resolveConceptIds(reference: string): string[] {    const concept = this.engine.concept(reference) ?? this.engine.findByLabel(reference)
    if (!concept) throw new MemError('E_NOT_FOUND', `unknown concept or label: ${reference}`)
    return [concept.id]
  }

  private recentRows(limit: number): MemoryRow[] {
    return this.index
      .allLatest()
      .filter((row) => row.forgotten === 0 && row.pin !== 1 && row.concept_id !== null)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.memory_id < b.memory_id ? -1 : 1))
      .slice(0, limit)
  }

  private async itemsFromRows(rows: MemoryRow[], pinned: boolean): Promise<InjectionItem[]> {
    const items: InjectionItem[] = []
    for (const row of rows) {
      let body: string
      try {
        body = this.store.read(row.memory_id, row.version).body
      } catch {
        continue
      }
      const text = truncateToTokens(body.replace(/\s+/g, ' ').trim(), 240, this.config.injection.tokenCalibration)
      items.push({
        memory_id: row.memory_id,
        version: row.version,
        title: row.title || titleOf(body),
        text,
        tokens: estimateTokens(`${row.title}\n${text}`, this.config.injection.tokenCalibration),
        pin: pinned,
        score: pinned ? 1 : 0.5,
      })
    }
    return items
  }
}

function dedupeRows(rows: MemoryRow[]): MemoryRow[] {
  const seen = new Set<string>()
  const out: MemoryRow[] = []
  for (const row of rows) {
    if (seen.has(row.memory_id)) continue
    seen.add(row.memory_id)
    out.push(row)
  }
  return out
}

