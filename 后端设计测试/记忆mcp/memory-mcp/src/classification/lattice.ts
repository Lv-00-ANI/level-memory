import { sha256Hex } from '../core/hash.ts'
import type { ConceptEdge, ConceptRecord, LatticeDocument } from '../core/types.ts'
import { atomKey, isStrictSubset, isSubset } from './atoms.ts'
import type { FormalContext } from './context.ts'

/**
 * The concept lattice as a DAG of intents.
 *
 * Identity: a concept's id is a hash of its closed intent. Names (`label`) are
 * metadata only. Edges are kept as a transitive reduction ("cover relation"),
 * so `parents`/`children` mean immediate neighbours, not all ancestors.
 */
export class ConceptLattice {
  private readonly concepts = new Map<string, ConceptRecord>()
  private readonly parentsMap = new Map<string, Set<string>>()
  private readonly childrenMap = new Map<string, Set<string>>()
  private readonly byIntent = new Map<string, string>()

  constructor(doc?: LatticeDocument) {
    if (!doc) return
    for (const concept of doc.concepts) {
      this.concepts.set(concept.id, { ...concept, intent: [...concept.intent].sort() })
      this.byIntent.set(atomKey(concept.intent), concept.id)
    }
    for (const edge of doc.edges) {
      this.link(edge.parent, edge.child)
    }
  }

  static idFor(intent: string[]): string {
    return `c_${sha256Hex(atomKey(intent)).slice(0, 12)}`
  }

  size(): number {
    return this.concepts.size
  }

  all(): ConceptRecord[] {
    return [...this.concepts.values()]
  }

  get(id: string): ConceptRecord | null {
    return this.concepts.get(id) ?? null
  }

  findByIntent(intent: string[]): ConceptRecord | null {
    const id = this.byIntent.get(atomKey(intent))
    return id ? (this.concepts.get(id) ?? null) : null
  }

  findByLabel(label: string): ConceptRecord | null {
    for (const concept of this.concepts.values()) {
      if (concept.label === label) return concept
    }
    return null
  }

  labels(): Map<string, string> {
    const map = new Map<string, string>()
    for (const concept of this.concepts.values()) if (concept.label) map.set(concept.label, concept.id)
    return map
  }

  parents(id: string): ConceptRecord[] {
    return [...(this.parentsMap.get(id) ?? [])].map((parent) => this.concepts.get(parent)).filter(notNull)
  }

  children(id: string): ConceptRecord[] {
    return [...(this.childrenMap.get(id) ?? [])].map((child) => this.concepts.get(child)).filter(notNull)
  }

  edges(): ConceptEdge[] {
    const edges: ConceptEdge[] = []
    for (const [parent, children] of this.childrenMap) {
      for (const child of children) edges.push({ parent, child })
    }
    return edges.sort((a, b) => (a.parent + a.child < b.parent + b.child ? -1 : 1))
  }

  /**
   * Insert the concept of `intent` (which must already be closed) if missing.
   * Maintains the transitive reduction incrementally: direct parents are the
   * maximal strict subsets among existing concepts, direct children the minimal
   * strict supersets.
   */
  ensure(intent: string[], createdAt: string): { concept: ConceptRecord; created: boolean } {
    const normalized = [...intent].sort()
    const existing = this.findByIntent(normalized)
    if (existing) return { concept: existing, created: false }

    const id = ConceptLattice.idFor(normalized)
    const concept: ConceptRecord = { id, intent: normalized, label: null, created_at: createdAt }
    const others = [...this.concepts.values()]

    const uppers = others.filter((candidate) => isStrictSubset(candidate.intent, normalized))
    const lowers = others.filter((candidate) => isStrictSubset(normalized, candidate.intent))

    const coversParents = uppers.filter(
      (candidate) => !uppers.some((other) => other.id !== candidate.id && isStrictSubset(candidate.intent, other.intent)),
    )
    const coversChildren = lowers.filter(
      (candidate) => !lowers.some((other) => other.id !== candidate.id && isStrictSubset(other.intent, candidate.intent)),
    )

    this.concepts.set(id, concept)
    this.byIntent.set(atomKey(normalized), id)

    // Transitive reduction: p -> new -> c shortcuts p -> c.
    for (const parent of coversParents) {
      for (const child of coversChildren) this.unlink(parent.id, child.id)
    }
    for (const parent of coversParents) this.link(parent.id, id)
    for (const child of coversChildren) this.link(id, child.id)

    return { concept, created: true }
  }

  setLabel(id: string, label: string): ConceptRecord {
    const concept = this.concepts.get(id)
    if (!concept) throw new Error(`unknown concept ${id}`)
    const owner = this.findByLabel(label)
    if (owner && owner.id !== id) {
      throw new Error(`label already used by concept ${owner.id}`)
    }
    concept.label = label
    return concept
  }

  /**
   * Remove concepts that no longer have any object in the context. Because a
   * concept's extent contains the extents of its children, an empty extent
   * implies the whole descendant subtree is empty, so local edge removal is
   * enough — no bypass edges need to be created.
   */
  pruneEmpty(context: FormalContext): string[] {
    const removed: string[] = []
    let changed = true
    while (changed) {
      changed = false
      for (const concept of this.concepts.values()) {
        if (context.extent(concept.intent).length > 0) continue
        this.removeNode(concept.id)
        removed.push(concept.id)
        changed = true
      }
    }
    return removed
  }

  /** Remove a concept and every edge touching it. */
  removeNode(id: string): void {
    this.concepts.delete(id)
    for (const [key, value] of [...this.byIntent.entries()]) {
      if (value === id) this.byIntent.delete(key)
    }
    for (const parent of [...(this.parentsMap.get(id) ?? [])]) this.unlink(parent, id)
    for (const child of [...(this.childrenMap.get(id) ?? [])]) this.unlink(id, child)
    this.parentsMap.delete(id)
    this.childrenMap.delete(id)
  }

  hasSubsetWithLabel(intent: string[], label: string): ConceptRecord | null {
    const owner = this.findByLabel(label)
    if (!owner) return null
    if (isSubset(owner.intent, intent) || isSubset(intent, owner.intent)) return owner
    return null
  }

  toDoc(): LatticeDocument {
    return {
      version: 1,
      concepts: this.all()
        .map((concept) => ({ ...concept, intent: [...concept.intent] }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
      edges: this.edges(),
    }
  }

  private link(parent: string, child: string): void {
    if (!this.concepts.has(parent) || !this.concepts.has(child)) return
    let children = this.childrenMap.get(parent)
    if (!children) {
      children = new Set()
      this.childrenMap.set(parent, children)
    }
    children.add(child)
    let parents = this.parentsMap.get(child)
    if (!parents) {
      parents = new Set()
      this.parentsMap.set(child, parents)
    }
    parents.add(parent)
  }

  private unlink(parent: string, child: string): void {
    this.childrenMap.get(parent)?.delete(child)
    this.parentsMap.get(child)?.delete(parent)
  }
}

function notNull<T>(value: T | undefined | null): value is T {
  return value !== undefined && value !== null
}
