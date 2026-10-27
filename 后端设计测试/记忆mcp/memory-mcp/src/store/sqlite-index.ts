import { DatabaseSync } from 'node:sqlite'
import { MemError } from '../core/errors.ts'
import { tokenHash } from '../core/hash.ts'
import type { ConceptEdge, ConceptRecord, LatticeDocument, LogEvent } from '../core/types.ts'

export const SCHEMA_VERSION = '2'

export interface MemoryRow {
  memory_id: string
  version: number
  content_hash: string
  concept_id: string | null
  facets: string
  file_path: string
  tags: string
  updated_at: string
  pin: number
  sensitive: number
  title: string
  forgotten: number
}

export interface LexicalHit {
  memory_id: string
  version: number
  rank: number
}

export interface VectorRow {
  memory_id: string
  version: number
  embedding: Float32Array
}

export interface ProjectionRow {
  injection_id: string
  commit_hash: string | null
  ts: string
  ops_json: string
  segments_json: string
  tokens: number
  budget: number
  delivery: string
  degraded_json: string
  strategy_version: string
  embedding_model: string
  fca_build_version: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS memory_index (
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  concept_id TEXT,
  facets TEXT,
  file_path TEXT NOT NULL,
  tags TEXT,
  created_at TEXT,
  updated_at TEXT,
  source_session TEXT,
  pin INTEGER DEFAULT 0,
  sensitive INTEGER DEFAULT 0,
  title TEXT,
  PRIMARY KEY (memory_id, version)
);
CREATE INDEX IF NOT EXISTS idx_memory_concept ON memory_index(concept_id);
CREATE INDEX IF NOT EXISTS idx_memory_hash ON memory_index(content_hash);

CREATE TABLE IF NOT EXISTS memory_latest (
  memory_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  concept_id TEXT,
  facets TEXT,
  file_path TEXT NOT NULL,
  tags TEXT,
  updated_at TEXT NOT NULL,
  pin INTEGER DEFAULT 0,
  sensitive INTEGER DEFAULT 0,
  title TEXT,
  forgotten INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_latest_concept ON memory_latest(concept_id);
CREATE INDEX IF NOT EXISTS idx_latest_forgotten ON memory_latest(forgotten);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  content,
  memory_id UNINDEXED,
  version UNINDEXED,
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS memory_vec (
  memory_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  dim INTEGER NOT NULL,
  model TEXT NOT NULL,
  embedding BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_hash_index (
  content_hash TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_token_index (
  token_hash INTEGER NOT NULL,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  token TEXT NOT NULL,
  PRIMARY KEY (token_hash, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_token_memory ON memory_token_index(memory_id);

CREATE TABLE IF NOT EXISTS memory_atom (
  memory_id TEXT NOT NULL,
  atom TEXT NOT NULL,
  PRIMARY KEY (memory_id, atom)
);
CREATE INDEX IF NOT EXISTS idx_atom ON memory_atom(atom);

CREATE TABLE IF NOT EXISTS concept_index (
  concept_id TEXT PRIMARY KEY,
  intent_json TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_concept_label ON concept_index(label) WHERE label IS NOT NULL;

CREATE TABLE IF NOT EXISTS concept_edge (
  parent TEXT NOT NULL,
  child TEXT NOT NULL,
  PRIMARY KEY (parent, child)
);

CREATE TABLE IF NOT EXISTS log_index (
  seq INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  commit_hash TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  branch_ref TEXT,
  memory_id TEXT,
  memory_version INTEGER,
  payload_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_log_type ON log_index(type);
CREATE INDEX IF NOT EXISTS idx_log_memory ON log_index(memory_id);
CREATE INDEX IF NOT EXISTS idx_log_session ON log_index(session_id);

CREATE TABLE IF NOT EXISTS projection_index (
  injection_id TEXT PRIMARY KEY,
  commit_hash TEXT,
  ts TEXT NOT NULL,
  ops_json TEXT NOT NULL,
  segments_json TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  budget INTEGER NOT NULL,
  delivery TEXT NOT NULL,
  degraded_json TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  fca_build_version TEXT NOT NULL
);
`

/**
 * Index layer: a rebuildable materialized view over the content layer.
 * It stores no content of record (bodies live in Markdown), only pointers and
 * search structures. Dropping this file costs a rebuild, nothing else.
 */
export class SqliteIndex {
  readonly path: string
  private db: DatabaseSync | null = null

  constructor(path: string) {
    this.path = path
  }

  open(): void {
    if (this.db) return
    try {
      this.db = new DatabaseSync(this.path)
    } catch (error) {
      throw new MemError('E_INDEX', `cannot open index at ${this.path}`, {
        cause: error,
        hint: 'if the file is corrupt, run "memory-mcp index rebuild"',
      })
    }
    this.db.exec('PRAGMA journal_mode=WAL')
    this.db.exec('PRAGMA synchronous=NORMAL')
    this.db.exec(SCHEMA)
    const version = this.metaGet('schema_version')
    if (version && version !== SCHEMA_VERSION) {
      throw new MemError('E_INDEX', `index schema ${version} does not match ${SCHEMA_VERSION}`, {
        hint: 'run "memory-mcp index rebuild"',
      })
    }
    this.metaSet('schema_version', SCHEMA_VERSION)
  }

  close(): void {
    this.db?.close()
    this.db = null
  }

  private get handle(): DatabaseSync {
    if (!this.db) throw new MemError('E_INDEX', 'index is not open')
    return this.db
  }

  metaGet(key: string): string | null {
    const row = this.handle.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value ?? null
  }

  metaSet(key: string, value: string): void {
    this.handle
      .prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  transaction<T>(fn: () => T): T {
    this.handle.exec('BEGIN')
    try {
      const value = fn()
      this.handle.exec('COMMIT')
      return value
    } catch (error) {
      this.handle.exec('ROLLBACK')
      throw error
    }
  }

  upsertLatest(row: MemoryRow): void {
    this.handle
      .prepare(
        `INSERT INTO memory_latest(memory_id, version, content_hash, concept_id, facets, file_path, tags, updated_at, pin, sensitive, title, forgotten)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           version=excluded.version, content_hash=excluded.content_hash, concept_id=excluded.concept_id,
           facets=excluded.facets, file_path=excluded.file_path, tags=excluded.tags,
           updated_at=excluded.updated_at, pin=excluded.pin, sensitive=excluded.sensitive,
           title=excluded.title, forgotten=excluded.forgotten`,
      )
      .run(
        row.memory_id,
        row.version,
        row.content_hash,
        row.concept_id,
        row.facets,
        row.file_path,
        row.tags,
        row.updated_at,
        row.pin,
        row.sensitive,
        row.title,
        row.forgotten,
      )
  }

  insertVersion(row: MemoryRow, createdAt: string, sourceSession: string | null): void {
    this.handle
      .prepare(
        `INSERT INTO memory_index(memory_id, version, content_hash, concept_id, facets, file_path, tags, created_at, updated_at, source_session, pin, sensitive, title)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id, version) DO UPDATE SET
           content_hash=excluded.content_hash, concept_id=excluded.concept_id, facets=excluded.facets,
           file_path=excluded.file_path, tags=excluded.tags, updated_at=excluded.updated_at,
           pin=excluded.pin, sensitive=excluded.sensitive, title=excluded.title`,
      )
      .run(
        row.memory_id,
        row.version,
        row.content_hash,
        row.concept_id,
        row.facets,
        row.file_path,
        row.tags,
        createdAt,
        row.updated_at,
        sourceSession,
        row.pin,
        row.sensitive,
        row.title,
      )
  }

  replaceSearchRows(memoryId: string, version: number, content: string, tokens: string[], contentHash: string): void {
    const handle = this.handle
    handle.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId)
    handle.prepare('INSERT INTO memory_fts(content, memory_id, version) VALUES(?, ?, ?)').run(content, memoryId, version)
    handle.prepare('DELETE FROM memory_token_index WHERE memory_id = ?').run(memoryId)
    for (const token of tokens) {
      handle
        .prepare('INSERT OR REPLACE INTO memory_token_index(token_hash, memory_id, version, token) VALUES(?, ?, ?, ?)')
        .run(tokenHash(token), memoryId, version, token)
    }
    handle
      .prepare('INSERT OR REPLACE INTO memory_hash_index(content_hash, memory_id, version) VALUES(?, ?, ?)')
      .run(contentHash, memoryId, version)
  }

  setAtoms(memoryId: string, atoms: string[]): void {
    this.handle.prepare('DELETE FROM memory_atom WHERE memory_id = ?').run(memoryId)
    const statement = this.handle.prepare('INSERT OR REPLACE INTO memory_atom(memory_id, atom) VALUES(?, ?)')
    for (const atom of atoms) statement.run(memoryId, atom)
  }

  upsertVector(memoryId: string, version: number, embedding: Float32Array, model: string): void {
    const bytes = new Uint8Array(embedding.buffer.slice(0))
    this.handle
      .prepare('INSERT OR REPLACE INTO memory_vec(memory_id, version, dim, model, embedding) VALUES(?, ?, ?, ?, ?)')
      .run(memoryId, version, embedding.length, model, bytes)
  }

  removeMemory(memoryId: string): void {
    const handle = this.handle
    handle.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId)
    handle.prepare('DELETE FROM memory_token_index WHERE memory_id = ?').run(memoryId)
    handle.prepare('DELETE FROM memory_vec WHERE memory_id = ?').run(memoryId)
    handle.prepare('DELETE FROM memory_atom WHERE memory_id = ?').run(memoryId)
    handle.prepare('DELETE FROM memory_latest WHERE memory_id = ?').run(memoryId)
  }

  searchLexical(expression: string, limit: number): LexicalHit[] {
    const rows = this.handle
      .prepare('SELECT memory_id, version, bm25(memory_fts) AS rank FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank LIMIT ?')
      .all(expression, limit) as { memory_id: string; version: number; rank: number }[]
    return rows.map((row) => ({ memory_id: String(row.memory_id), version: Number(row.version), rank: Number(row.rank) }))
  }

  searchExactHash(contentHash: string): { memory_id: string; version: number } | null {
    const row = this.handle
      .prepare('SELECT memory_id, version FROM memory_hash_index WHERE content_hash = ?')
      .get(contentHash) as { memory_id: string; version: number } | undefined
    return row ? { memory_id: String(row.memory_id), version: Number(row.version) } : null
  }

  searchExactTokens(tokens: string[]): string[] {
    const ids = new Set<string>()
    for (const token of tokens) {
      const rows = this.handle.prepare('SELECT memory_id FROM memory_token_index WHERE token_hash = ?').all(tokenHash(token)) as {
        memory_id: string
      }[]
      for (const row of rows) ids.add(String(row.memory_id))
    }
    return [...ids]
  }

  vectors(dim: number, model: string): VectorRow[] {
    const rows = this.handle
      .prepare('SELECT memory_id, version, embedding FROM memory_vec WHERE dim = ? AND model = ?')
      .all(dim, model) as { memory_id: string; version: number; embedding: Uint8Array }[]
    return rows.map((row) => ({
      memory_id: String(row.memory_id),
      version: Number(row.version),
      embedding: toFloat32(row.embedding),
    }))
  }

  latest(memoryId: string): MemoryRow | null {
    const row = this.handle.prepare('SELECT * FROM memory_latest WHERE memory_id = ?').get(memoryId) as
      | Record<string, unknown>
      | undefined
    return row ? rowToMemory(row) : null
  }

  latestMany(memoryIds: string[]): MemoryRow[] {
    if (memoryIds.length === 0) return []
    const placeholders = memoryIds.map(() => '?').join(',')
    const rows = this.handle.prepare(`SELECT * FROM memory_latest WHERE memory_id IN (${placeholders})`).all(...memoryIds) as Record<
      string,
      unknown
    >[]
    return rows.map(rowToMemory)
  }

  allLatest(): MemoryRow[] {
    return (this.handle.prepare('SELECT * FROM memory_latest').all() as Record<string, unknown>[]).map(rowToMemory)
  }

  pinned(limit: number): MemoryRow[] {
    const rows = this.handle
      .prepare('SELECT * FROM memory_latest WHERE pin = 1 AND forgotten = 0 ORDER BY memory_id LIMIT ?')
      .all(limit) as Record<string, unknown>[]
    return rows.map(rowToMemory)
  }

  updatedAfter(seq: number, limit: number): MemoryRow[] {
    const rows = this.handle
      .prepare(
        `SELECT DISTINCT l.* FROM memory_latest l
         JOIN log_index g ON g.memory_id = l.memory_id
         WHERE g.seq > ? AND l.forgotten = 0
         ORDER BY l.updated_at DESC LIMIT ?`,
      )
      .all(seq, limit) as Record<string, unknown>[]
    return rows.map(rowToMemory)
  }

  latestByConcept(conceptIds: string[]): MemoryRow[] {
    if (conceptIds.length === 0) return []
    const placeholders = conceptIds.map(() => '?').join(',')
    const rows = this.handle
      .prepare(`SELECT * FROM memory_latest WHERE concept_id IN (${placeholders}) AND forgotten = 0 ORDER BY updated_at DESC`)
      .all(...conceptIds) as Record<string, unknown>[]
    return rows.map(rowToMemory)
  }

  restoreConceptIndex(doc: LatticeDocument): void {
    const handle = this.handle
    handle.prepare('DELETE FROM concept_index').run()
    handle.prepare('DELETE FROM concept_edge').run()
    const insertConcept = handle.prepare('INSERT OR REPLACE INTO concept_index(concept_id, intent_json, label, created_at) VALUES(?, ?, ?, ?)')
    for (const concept of doc.concepts) {
      insertConcept.run(concept.id, JSON.stringify(concept.intent), concept.label, concept.created_at)
    }
    const insertEdge = handle.prepare('INSERT OR REPLACE INTO concept_edge(parent, child) VALUES(?, ?)')
    for (const edge of doc.edges) insertEdge.run(edge.parent, edge.child)
  }

  upsertConcept(concept: ConceptRecord): void {
    this.handle
      .prepare(
        `INSERT INTO concept_index(concept_id, intent_json, label, created_at) VALUES(?, ?, ?, ?)
         ON CONFLICT(concept_id) DO UPDATE SET intent_json=excluded.intent_json, label=excluded.label`,
      )
      .run(concept.id, JSON.stringify(concept.intent), concept.label, concept.created_at)
  }

  deleteConcept(conceptId: string): void {
    this.handle.prepare('DELETE FROM concept_index WHERE concept_id = ?').run(conceptId)
    this.handle.prepare('DELETE FROM concept_edge WHERE parent = ? OR child = ?').run(conceptId, conceptId)
  }

  upsertEdge(edge: ConceptEdge): void {
    this.handle.prepare('INSERT OR REPLACE INTO concept_edge(parent, child) VALUES(?, ?)').run(edge.parent, edge.child)
  }

  deleteEdge(parent: string, child: string): void {
    this.handle.prepare('DELETE FROM concept_edge WHERE parent = ? AND child = ?').run(parent, child)
  }

  loadLattice(): LatticeDocument | null {
    const concepts = this.handle.prepare('SELECT * FROM concept_index').all() as {
      concept_id: string
      intent_json: string
      label: string | null
      created_at: string
    }[]
    if (concepts.length === 0) return null
    const edges = this.handle.prepare('SELECT * FROM concept_edge').all() as { parent: string; child: string }[]
    return {
      version: 1,
      concepts: concepts.map((row) => ({
        id: String(row.concept_id),
        intent: JSON.parse(String(row.intent_json)) as string[],
        label: row.label ?? null,
        created_at: String(row.created_at),
      })),
      edges: edges.map((row) => ({ parent: String(row.parent), child: String(row.child) })),
    }
  }

  insertLogEvent(event: LogEvent, commit: string, payloadHash: string): void {
    this.handle
      .prepare(
        `INSERT OR REPLACE INTO log_index(seq, session_id, commit_hash, ts, type, actor, branch_ref, memory_id, memory_version, payload_hash)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.seq,
        event.session,
        commit,
        event.timestamp,
        event.type,
        event.actor,
        event.branch_ref,
        typeof event.payload.memory_id === 'string' ? event.payload.memory_id : null,
        typeof event.payload.version === 'number' ? event.payload.version : null,
        payloadHash,
      )
  }

  insertProjection(row: ProjectionRow): void {
    this.handle
      .prepare(
        `INSERT OR REPLACE INTO projection_index(injection_id, commit_hash, ts, ops_json, segments_json, tokens, budget, delivery, degraded_json, strategy_version, embedding_model, fca_build_version)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.injection_id,
        row.commit_hash,
        row.ts,
        row.ops_json,
        row.segments_json,
        row.tokens,
        row.budget,
        row.delivery,
        row.degraded_json,
        row.strategy_version,
        row.embedding_model,
        row.fca_build_version,
      )
  }

  getProjection(injectionId: string): ProjectionRow | null {
    const row = this.handle.prepare('SELECT * FROM projection_index WHERE injection_id = ?').get(injectionId) as
      | ProjectionRow
      | undefined
    return row ?? null
  }

  listProjections(limit: number): ProjectionRow[] {
    return this.handle.prepare('SELECT * FROM projection_index ORDER BY ts DESC LIMIT ?').all(limit) as unknown as ProjectionRow[]
  }

  eventsSince(seq: number, limit: number): { seq: number; session_id: string; ts: string; type: string; memory_id: string | null; payload_hash: string | null }[] {
    return this.handle
      .prepare('SELECT seq, session_id, ts, type, memory_id, payload_hash FROM log_index WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit) as { seq: number; session_id: string; ts: string; type: string; memory_id: string | null; payload_hash: string | null }[]
  }

  stats(): {
    memories: number
    pinned: number
    vectors: number
    projections: number
    logEvents: number
    concepts: number
    atoms: number
  } {
    const one = (sql: string): number => Number((this.handle.prepare(sql).get() as { c: number }).c)
    return {
      memories: one('SELECT COUNT(*) c FROM memory_latest WHERE forgotten = 0'),
      pinned: one('SELECT COUNT(*) c FROM memory_latest WHERE pin = 1 AND forgotten = 0'),
      vectors: one('SELECT COUNT(*) c FROM memory_vec'),
      projections: one('SELECT COUNT(*) c FROM projection_index'),
      logEvents: one('SELECT COUNT(*) c FROM log_index'),
      concepts: one('SELECT COUNT(*) c FROM concept_index'),
      atoms: one('SELECT COUNT(DISTINCT atom) c FROM memory_atom'),
    }
  }

  maxSeq(): number {
    const row = this.handle.prepare('SELECT MAX(seq) AS m FROM log_index').get() as { m: number | null } | undefined
    return Number(row?.m ?? 0)
  }

  /**
   * Highest sequence number among memory-affecting events. This is the
   * injection cursor: audit events must not move it, otherwise two identical
   * context compilations would produce different cursors (and ids).
   */
  memorySeq(): number {
    const row = this.handle.prepare("SELECT MAX(seq) AS m FROM log_index WHERE type LIKE 'memory.%'").get() as
      | { m: number | null }
      | undefined
    return Number(row?.m ?? 0)
  }

  dropAll(): void {
    const handle = this.handle
    for (const table of [
      'memory_fts',
      'memory_vec',
      'memory_hash_index',
      'memory_token_index',
      'memory_atom',
      'memory_latest',
      'memory_index',
      'concept_index',
      'concept_edge',
      'log_index',
      'projection_index',
      'meta',
    ]) {
      handle.exec(`DROP TABLE IF EXISTS ${table}`)
    }
    handle.exec(SCHEMA)
    this.metaSet('schema_version', SCHEMA_VERSION)
  }
}

export function facetsOf(row: MemoryRow): string[] {
  try {
    return JSON.parse(row.facets) as string[]
  } catch {
    return []
  }
}

function rowToMemory(row: Record<string, unknown>): MemoryRow {
  return {
    memory_id: String(row.memory_id),
    version: Number(row.version),
    content_hash: String(row.content_hash),
    concept_id: row.concept_id === null || row.concept_id === undefined ? null : String(row.concept_id),
    facets: String(row.facets ?? '[]'),
    file_path: String(row.file_path),
    tags: String(row.tags ?? '[]'),
    updated_at: String(row.updated_at),
    pin: Number(row.pin ?? 0),
    sensitive: Number(row.sensitive ?? 0),
    title: String(row.title ?? ''),
    forgotten: Number(row.forgotten ?? 0),
  }
}

function toFloat32(bytes: Uint8Array): Float32Array {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Float32Array(copy.buffer)
}
