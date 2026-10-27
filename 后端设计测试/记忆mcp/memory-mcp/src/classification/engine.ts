import { MemError } from '../core/errors.ts'
import type { ConceptRecord, LatticeDocument } from '../core/types.ts'
import { atomsMentionedIn } from './atoms.ts'
import { FormalContext, type Observation } from './context.ts'
import { ConceptLattice } from './lattice.ts'

export interface ClassificationStats {
  observations: number
  concepts: number
  atoms: number
  labels: number
}

export interface ConceptMatch {
  concept: ConceptRecord
  hits: string[]
}

/**
 * The runtime classifier: formal context + concept lattice, kept in sync
 * incrementally. Everything is derivable from the observations, so the whole
 * engine can be rebuilt from memory files at any time.
 */
export class ClassificationEngine {
  private readonly context: FormalContext
  private readonly lattice: ConceptLattice

  private constructor(context: FormalContext, lattice: ConceptLattice) {
    this.context = context
    this.lattice = lattice
  }

  static empty(): ClassificationEngine {
    return new ClassificationEngine(new FormalContext(), new ConceptLattice())
  }

  /** Build from scratch: observations define the lattice. */
  static build(observations: Observation[], createdAt = new Date(0).toISOString()): ClassificationEngine {
    const context = new FormalContext(observations)
    const lattice = new ConceptLattice()
    // Insert concepts in ascending intent size so that parents exist first;
    // `ensure` computes covers from whatever exists, so order only affects
    // intermediate work, not the final DAG.
    const intents = new Set<string>()
    for (const observation of observations) {
      const closed = context.closure(observation.facets)
      if (closed) intents.add(closed.join('\u0000'))
    }
    const ordered = [...intents]
      .map((key) => key.split('\u0000'))
      .sort((a, b) => a.length - b.length || (a.join() < b.join() ? -1 : 1))
    for (const intent of ordered) lattice.ensure(intent, createdAt)
    return new ClassificationEngine(context, lattice)
  }

  /**
   * Restore from a persisted lattice document plus observations. Concepts in
   * the document that no longer have support are dropped.
   */
  static restore(observations: Observation[], doc: LatticeDocument | null): ClassificationEngine {
    const context = new FormalContext(observations)
    const lattice = new ConceptLattice(doc ?? undefined)
    lattice.pruneEmpty(context)
    return new ClassificationEngine(context, lattice)
  }

  /** Insert or update one observation (a memory that is currently a concept). */
  insert(memoryId: string, facets: string[], createdAt?: string): ConceptRecord | null {
    this.context.add(memoryId, facets)
    return this.reclassify(memoryId, createdAt)
  }

  /** Remove an observation (suspend / forget). Returns pruned concept ids. */
  remove(memoryId: string): string[] {
    if (!this.context.remove(memoryId)) return []
    return this.lattice.pruneEmpty(this.context)
  }

  private reclassify(memoryId: string, createdAt?: string): ConceptRecord | null {
    const concept = this.context.conceptOf(memoryId)
    if (!concept) return null
    const { concept: record } = this.lattice.ensure(concept.intent, createdAt ?? new Date().toISOString())
    return record
  }

  conceptOf(memoryId: string): ConceptRecord | null {
    const concept = this.context.conceptOf(memoryId)
    if (!concept) return null
    return this.lattice.findByIntent(concept.intent)
  }

  /**
   * Classification preview for a *new* observation.
   *
   * Because the object being written contributes exactly `facets` to the
   * context, `intent(extent(facets)) = facets`: the observation set is already
   * closed once its own object exists. So the concept id is simply the hash of
   * the sorted facets — no context mutation is needed to predict it, and a
   * label conflict can be rejected before any file is written.
   */
  previewConcept(facets: string[]): { id: string; intent: string[] } | null {
    if (facets.length === 0) return null
    const intent = [...facets].sort()
    return { id: ConceptLattice.idFor(intent), intent }
  }

  concept(id: string): ConceptRecord | null {
    return this.lattice.get(id)
  }

  findByLabel(label: string): ConceptRecord | null {
    return this.lattice.findByLabel(label)
  }

  setLabel(conceptId: string, label: string): ConceptRecord {
    const concept = this.lattice.get(conceptId)
    if (!concept) throw new MemError('E_CONCEPT', `unknown concept: ${conceptId}`)
    const owner = this.lattice.findByLabel(label)
    if (owner && owner.id !== conceptId) {
      throw new MemError('E_CONCEPT', `label "${label}" already names concept ${owner.id}`, {
        hint: 'labels are global; pick a unique one or omit it',
        details: { label, concept_id: owner.id },
      })
    }
    return this.lattice.setLabel(conceptId, label)
  }

  labelOf(conceptId: string): string | null {
    return this.lattice.get(conceptId)?.label ?? null
  }

  extent(conceptId: string): string[] {
    const concept = this.lattice.get(conceptId)
    if (!concept) return []
    return this.context.extent(concept.intent)
  }

  parents(conceptId: string): ConceptRecord[] {
    return this.lattice.parents(conceptId)
  }

  children(conceptId: string): ConceptRecord[] {
    return this.lattice.children(conceptId)
  }

  /** Concepts that mention at least one of `atoms`, best overlap first. */
  match(atoms: string[]): ConceptMatch[] {
    if (atoms.length === 0) return []
    const wanted = new Set(atoms)
    const matches: ConceptMatch[] = []
    for (const concept of this.lattice.all()) {
      const hits = concept.intent.filter((atom) => wanted.has(atom))
      if (hits.length > 0) matches.push({ concept, hits })
    }
    return matches.sort(
      (a, b) => b.hits.length - a.hits.length || a.concept.intent.length - b.concept.intent.length || (a.concept.id < b.concept.id ? -1 : 1),
    )
  }

  /** Route free text to concepts via the current attribute vocabulary. */
  matchText(text: string): ConceptMatch[] {
    return this.match(atomsMentionedIn(text, this.atoms()))
  }

  atoms(): string[] {
    return this.context.atoms()
  }

  vocabulary(): { atom: string; count: number }[] {
    return this.context.atomFrequencies()
  }

  observations(): Observation[] {
    return this.context.objects().map((memory_id) => ({ memory_id, facets: this.context.obsOf(memory_id) }))
  }

  stats(): ClassificationStats {
    return {
      observations: this.context.size(),
      concepts: this.lattice.size(),
      atoms: this.context.atoms().length,
      labels: this.lattice.all().filter((concept) => concept.label).length,
    }
  }

  toDoc(): LatticeDocument {
    return this.lattice.toDoc()
  }

  /** Rename a memory id (not used in normal flow, kept for rebuild tooling). */
  rename(from: string, to: string): void {
    const facets = this.context.obsOf(from)
    if (facets.length === 0) return
    this.context.remove(from)
    this.context.add(to, facets)
  }
}
