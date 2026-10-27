import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryConfig } from '../core/config.ts'
import { MemError } from '../core/errors.ts'
import { atomicCopy, atomicWrite, ensureDir, withFileLock } from '../core/fsx.ts'
import { contentHashOf, normalizeStringArray, parseDocument, serializeDocument } from '../core/frontmatter.ts'
import { shortHash } from '../core/hash.ts'
import { appendJsonl, readJsonl } from '../core/jsonl.ts'
import { slugify } from '../core/text.ts'
import type { Gaze, MemoryEntry, MemoryFrontmatter, RegistryRecord, VersionRecord } from '../core/types.ts'
import { assertInside } from './paths.ts'

export interface WriteInput {
  content: string
  facets: string[]
  conceptId: string | null
  label: string | null
  gaze: Gaze
  tags?: string[]
  related?: string[]
  pin?: boolean
  sensitive?: boolean
  session?: string
}

export interface WriteResult {
  memory_id: string
  version: number
  content_hash: string
  file_path: string
  deduped: boolean
  title: string
}

export interface UpdateInput {
  memory_id: string
  content: string
  base_version: number
  facets: string[]
  conceptId: string | null
  label: string | null
  gaze: Gaze
}

/**
 * Content layer: Markdown files + append-only JSONL indexes.
 *
 * Nothing here decides classification. The caller (`MemoryService`) resolves
 * facets to a concept id and label first; the store only persists the result.
 * File paths are fixed at creation time: the concept directory is a storage
 * bucket, not a position in the lattice, so a reclassification never moves a
 * file (and never breaks a version path).
 */
export class MemoryStore {
  readonly config: MemoryConfig
  private readonly registryFile: string
  private readonly versionFile: string
  private readonly forgottenFile: string

  constructor(config: MemoryConfig) {
    this.config = config
    this.registryFile = join(config.memoriesDir, 'index', 'memory_registry.jsonl')
    this.versionFile = join(config.memoriesDir, 'index', 'version_map.jsonl')
    this.forgottenFile = join(config.memoriesDir, 'index', 'forgotten.jsonl')
  }

  init(): void {
    ensureDir(this.config.memoriesDir)
    ensureDir(join(this.config.memoriesDir, 'concepts'))
    ensureDir(this.config.metaDir)
    ensureDir(this.config.indexDir)
    ensureDir(this.config.harnessDir)
    for (const file of [this.registryFile, this.versionFile, this.forgottenFile]) {
      if (!existsSync(file)) atomicWrite(file, '')
    }
    this.writeMeta('embedding_model.txt', this.config.embedding.model)
    this.writeMeta('strategy_version.txt', 'v1')
    this.writeMeta('fca_build_version.txt', 'v1')
  }

  private writeMeta(name: string, value: string): void {
    const file = join(this.config.metaDir, name)
    if (!existsSync(file)) atomicWrite(file, `${value}\n`)
  }

  private get lockPath(): string {
    return join(this.config.home, '.write.lock')
  }

  write(input: WriteInput): WriteResult {
    const body = input.content.trim()
    if (!body) throw new MemError('E_ARGS', 'content must not be empty')
    if (input.facets.length === 0 && input.gaze === 'up') {
      throw new MemError('E_ARGS', 'gaze "up" requires at least one facet atom')
    }
    return withFileLock(this.lockPath, () => this.writeLocked(input, body))
  }

  private writeLocked(input: WriteInput, body: string): WriteResult {
    const tags = normalizeStringArray(input.tags)
    const related = normalizeStringArray(input.related)
    const hash = contentHashOf(
      { facets: input.facets, tags, related, pin: input.pin, sensitive: input.sensitive },
      body,
    )

    const existing = this.listLatest(true).find((record) => record.content_hash === hash && !record.forgotten)
    if (existing) {
      return {
        memory_id: existing.memory_id,
        version: existing.version,
        content_hash: existing.content_hash,
        file_path: existing.file_path,
        deduped: true,
        title: titleOf(body),
      }
    }

    const now = this.config.clock().toISOString()
    const memoryId = this.nextId()
    const slug = slugify(titleOf(body))
    const bucket = bucketName(input.label, input.conceptId, 'elements')
    const relativePath = join('concepts', bucket, `${slug}-${shortHash(memoryId, 4)}.md`)
    const absolutePath = assertInside(this.config.memoriesDir, relativePath)

    const frontmatter: MemoryFrontmatter = {
      memory_id: memoryId,
      version: 1,
      content_hash: hash,
      facets: input.facets,
      gaze: input.gaze,
      created_at: now,
      updated_at: now,
      tags,
      related,
    }
    if (input.conceptId) frontmatter.concept_id = input.conceptId
    if (input.label) frontmatter.label = input.label
    if (input.session) frontmatter.source_session = input.session
    if (input.pin) frontmatter.pin = true
    if (input.sensitive) frontmatter.sensitive = true

    atomicWrite(absolutePath, serializeDocument({ ...frontmatter }, body))
    this.appendRegistry({
      memory_id: memoryId,
      version: 1,
      file_path: relativePath,
      content_hash: hash,
      concept_id: input.conceptId,
      label: input.label,
      gaze: input.gaze,
      facets: input.facets,
      updated_at: now,
    })
    this.appendVersion({ memory_id: memoryId, version: 1, hash, file_path: relativePath, timestamp: now })

    return {
      memory_id: memoryId,
      version: 1,
      content_hash: hash,
      file_path: relativePath,
      deduped: false,
      title: titleOf(body),
    }
  }

  update(input: UpdateInput): WriteResult {
    const body = input.content.trim()
    if (!body) throw new MemError('E_ARGS', 'content must not be empty')
    if (input.facets.length === 0 && input.gaze === 'up') {
      throw new MemError('E_ARGS', 'gaze "up" requires at least one facet atom')
    }
    return withFileLock(this.lockPath, () => {
      const latest = this.latestRecord(input.memory_id)
      if (!latest || latest.forgotten) throw new MemError('E_NOT_FOUND', `memory not found: ${input.memory_id}`)
      if (latest.version !== input.base_version) {
        throw new MemError('E_VERSION', `base_version ${input.base_version} does not match current version ${latest.version}`, {
          hint: 'read the memory again and retry with the current version',
          details: { memory_id: input.memory_id, current_version: latest.version },
        })
      }
      const entry = this.read(input.memory_id, latest.version)
      const hash = contentHashOf(
        {
          facets: input.facets,
          tags: entry.frontmatter.tags,
          related: entry.frontmatter.related,
          pin: entry.frontmatter.pin,
          sensitive: entry.frontmatter.sensitive,
        },
        body,
      )
      const unchanged =
        hash === latest.content_hash &&
        input.conceptId === latest.concept_id &&
        input.label === latest.label &&
        input.gaze === latest.gaze
      if (unchanged) {
        return {
          memory_id: latest.memory_id,
          version: latest.version,
          content_hash: latest.content_hash,
          file_path: latest.file_path,
          deduped: true,
          title: titleOf(body),
        }
      }
      const now = this.config.clock().toISOString()
      const nextVersion = latest.version + 1
      this.archive(latest, entry.frontmatter.updated_at)
      this.writeFrontmatter(latest.file_path, {
        memory_id: latest.memory_id,
        version: nextVersion,
        content_hash: hash,
        facets: input.facets,
        gaze: input.gaze,
        created_at: entry.frontmatter.created_at,
        updated_at: now,
        tags: entry.frontmatter.tags,
        related: entry.frontmatter.related,
        ...(input.conceptId ? { concept_id: input.conceptId } : {}),
        ...(input.label ? { label: input.label } : {}),
        ...(entry.frontmatter.source_session ? { source_session: entry.frontmatter.source_session } : {}),
        ...(entry.frontmatter.pin ? { pin: true } : {}),
        ...(entry.frontmatter.sensitive ? { sensitive: true } : {}),
      }, body)
      this.appendVersion({
        memory_id: latest.memory_id,
        version: nextVersion,
        hash,
        file_path: latest.file_path,
        timestamp: now,
      })
      this.appendRegistry({
        memory_id: latest.memory_id,
        version: nextVersion,
        file_path: latest.file_path,
        content_hash: hash,
        concept_id: input.conceptId,
        label: input.label,
        gaze: input.gaze,
        facets: input.facets,
        updated_at: now,
      })
      return {
        memory_id: latest.memory_id,
        version: nextVersion,
        content_hash: hash,
        file_path: latest.file_path,
        deduped: false,
        title: titleOf(body),
      }
    })
  }

  /**
   * Change the gaze state without touching content. The content hash stays the
   * same (gaze is observational), but a new version is written so the audit
   * trail shows when the gaze changed.
   */
  setGaze(memoryId: string, gaze: Gaze, conceptId: string | null, label: string | null): WriteResult {
    return withFileLock(this.lockPath, () => {
      const latest = this.latestRecord(memoryId)
      if (!latest || latest.forgotten) throw new MemError('E_NOT_FOUND', `memory not found: ${memoryId}`)
      const entry = this.read(memoryId, latest.version)
      const now = this.config.clock().toISOString()
      const nextVersion = latest.version + 1
      this.archive(latest, entry.frontmatter.updated_at)
      this.writeFrontmatter(latest.file_path, {
        memory_id: latest.memory_id,
        version: nextVersion,
        content_hash: latest.content_hash,
        facets: latest.facets,
        gaze,
        created_at: entry.frontmatter.created_at,
        updated_at: now,
        tags: entry.frontmatter.tags,
        related: entry.frontmatter.related,
        ...(conceptId ? { concept_id: conceptId } : {}),
        ...(label ? { label } : {}),
        ...(entry.frontmatter.source_session ? { source_session: entry.frontmatter.source_session } : {}),
        ...(entry.frontmatter.pin ? { pin: true } : {}),
        ...(entry.frontmatter.sensitive ? { sensitive: true } : {}),
      }, entry.body)
      this.appendVersion({
        memory_id: latest.memory_id,
        version: nextVersion,
        hash: latest.content_hash,
        file_path: latest.file_path,
        timestamp: now,
      })
      this.appendRegistry({
        ...latest,
        version: nextVersion,
        concept_id: conceptId,
        label,
        gaze,
        updated_at: now,
      })
      return {
        memory_id: latest.memory_id,
        version: nextVersion,
        content_hash: latest.content_hash,
        file_path: latest.file_path,
        deduped: false,
        title: titleOf(entry.body),
      }
    })
  }

  forget(memoryId: string, reason: string): { forgotten: boolean; concept_id: string | null } {
    return withFileLock(this.lockPath, () => {
      const latest = this.latestRecord(memoryId)
      if (!latest || latest.forgotten) return { forgotten: false, concept_id: null }
      this.appendRegistry({ ...latest, forgotten: true })
      appendJsonl(this.forgottenFile, { memory_id: memoryId, reason, at: this.config.clock().toISOString() })
      return { forgotten: true, concept_id: latest.concept_id }
    })
  }

  read(memoryId: string, version?: number): MemoryEntry {
    const record = version === undefined ? this.latestRecord(memoryId) : this.versionRecord(memoryId, version)
    if (!record) throw new MemError('E_NOT_FOUND', `memory not found: ${memoryId}${version === undefined ? '' : `@${version}`}`)
    const absolute = assertInside(this.config.memoriesDir, record.file_path)
    if (!existsSync(absolute)) throw new MemError('E_NOT_FOUND', `memory file missing: ${record.file_path}`)
    const parsed = parseDocument(readFileSync(absolute, 'utf8'), record.file_path)
    const data = parsed.data as Record<string, unknown>
    const frontmatter: MemoryFrontmatter = {
      memory_id: String(data.memory_id ?? ''),
      version: Number(data.version ?? 0),
      content_hash: String(data.content_hash ?? ''),
      facets: normalizeStringArray(data.facets),
      gaze: data.gaze === 'none' ? 'none' : 'up',
      created_at: String(data.created_at ?? ''),
      updated_at: String(data.updated_at ?? ''),
      tags: normalizeStringArray(data.tags),
      related: normalizeStringArray(data.related),
    }
    if (typeof data.concept_id === 'string') frontmatter.concept_id = data.concept_id
    if (typeof data.label === 'string') frontmatter.label = data.label
    if (typeof data.source_session === 'string') frontmatter.source_session = data.source_session
    if (data.pin === true) frontmatter.pin = true
    if (data.sensitive === true) frontmatter.sensitive = true

    const computed = contentHashOf(data, parsed.body)
    if (frontmatter.content_hash && computed !== frontmatter.content_hash) {
      throw new MemError('E_HASH', `content hash mismatch for ${memoryId}@${frontmatter.version}`, {
        details: { expected: frontmatter.content_hash, computed },
      })
    }
    return { frontmatter, body: parsed.body, file_path: absolute }
  }

  latestRecord(memoryId: string): RegistryRecord | null {
    let found: RegistryRecord | null = null
    for (const record of readJsonl<RegistryRecord>(this.registryFile)) {
      if (record.memory_id === memoryId) found = record
    }
    return found
  }

  versionRecord(memoryId: string, version: number): VersionRecord | null {
    let found: VersionRecord | null = null
    for (const record of readJsonl<VersionRecord>(this.versionFile)) {
      if (record.memory_id === memoryId && record.version === version) found = record
    }
    return found
  }

  listLatest(includeForgotten = false): RegistryRecord[] {
    const map = new Map<string, RegistryRecord>()
    for (const record of readJsonl<RegistryRecord>(this.registryFile)) map.set(record.memory_id, record)
    return [...map.values()].filter((record) => includeForgotten || !record.forgotten)
  }

  titleOf(memoryId: string): string {
    try {
      return titleOf(this.read(memoryId).body)
    } catch {
      return memoryId
    }
  }

  counts(): { memories: number; versions: number; forgotten: number } {
    const latest = this.listLatest(true)
    return {
      memories: latest.filter((record) => !record.forgotten).length,
      versions: readJsonl<VersionRecord>(this.versionFile).length,
      forgotten: latest.filter((record) => record.forgotten).length,
    }
  }

  private archive(latest: RegistryRecord, timestamp: string): void {
    const currentAbsolute = assertInside(this.config.memoriesDir, latest.file_path)
    const base = latest.file_path.replace(/\.md$/, '')
    const archivedRelative = `${base}.v${latest.version}.md`
    atomicCopy(currentAbsolute, assertInside(this.config.memoriesDir, archivedRelative))
    this.appendVersion({
      memory_id: latest.memory_id,
      version: latest.version,
      hash: latest.content_hash,
      file_path: archivedRelative,
      timestamp,
    })
  }

  private writeFrontmatter(relativePath: string, frontmatter: MemoryFrontmatter, body: string): void {
    const absolute = assertInside(this.config.memoriesDir, relativePath)
    atomicWrite(absolute, serializeDocument({ ...frontmatter }, body))
  }

  private appendRegistry(record: RegistryRecord): void {
    appendJsonl(this.registryFile, record)
  }

  private appendVersion(record: VersionRecord): void {
    appendJsonl(this.versionFile, record)
  }

  private nextId(): string {
    const day = this.config.clock().toISOString().slice(0, 10).replace(/-/g, '')
    const prefix = `mem_${day}_`
    let max = 0
    for (const record of readJsonl<RegistryRecord>(this.registryFile)) {
      if (!record.memory_id.startsWith(prefix)) continue
      const suffix = Number.parseInt(record.memory_id.slice(prefix.length), 10)
      if (Number.isFinite(suffix) && suffix > max) max = suffix
    }
    return `${prefix}${String(max + 1).padStart(4, '0')}`
  }
}

const SAFE_BUCKET = /^[a-z0-9][a-z0-9._-]{0,63}$/

function bucketName(label: string | null, conceptId: string | null, fallback: string): string {
  const candidate = (label ?? conceptId ?? fallback).toLowerCase()
  return SAFE_BUCKET.test(candidate) ? candidate : fallback
}

export function titleOf(body: string): string {
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('#')) return trimmed.replace(/^#+\s*/, '').slice(0, 120) || 'memory'
    return trimmed.slice(0, 120)
  }
  return 'memory'
}
