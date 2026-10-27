import { MemError } from '../core/errors.ts'
import { atomKey, isSubset } from './atoms.ts'

export interface Observation {
  memory_id: string
  facets: string[]
}

export interface FormalConcept {
  intent: string[]
  extent: string[]
}

/**
 * Finite formal context K = (G, M, I) where
 *   G = memory ids, M = attribute atoms, I(m, a) <-> a ∈ obs(m).
 *
 * All operators are the standard FCA ones:
 *   extent(B)  = { m | B ⊆ obs(m) }
 *   intent(X)  = ⋂ { obs(m) | m ∈ X }
 *   closure(B) = intent(extent(B))
 *
 * The class is deliberately tiny and dependency-free so the FCA laws can be
 * property-tested directly (see tests/classification.test.ts).
 */
export class FormalContext {
  private readonly observations = new Map<string, string[]>()
  private readonly postings = new Map<string, Set<string>>()
  private readonly atomsSorted: string[] = []
  private readonly objectsSorted: string[] = []

  constructor(observations: Observation[] = []) {
    for (const observation of observations) this.add(observation.memory_id, observation.facets)
    this.atomsSorted = [...this.postings.keys()].sort()
    this.objectsSorted = [...this.observations.keys()].sort()
  }

  add(memoryId: string, facets: string[]): void {
    if (this.observations.has(memoryId)) this.remove(memoryId)
    const atoms = [...new Set(facets)].sort()
    this.observations.set(memoryId, atoms)
    for (const atom of atoms) {
      let posting = this.postings.get(atom)
      if (!posting) {
        posting = new Set()
        this.postings.set(atom, posting)
      }
      posting.add(memoryId)
    }
    insertSorted(this.atomsSorted, atoms)
    insertSorted(this.objectsSorted, [memoryId])
  }

  remove(memoryId: string): boolean {
    const atoms = this.observations.get(memoryId)
    if (!atoms) return false
    this.observations.delete(memoryId)
    for (const atom of atoms) {
      const posting = this.postings.get(atom)
      if (!posting) continue
      posting.delete(memoryId)
      if (posting.size === 0) this.postings.delete(atom)
    }
    removeSorted(this.objectsSorted, memoryId)
    this.atomsSorted.length = 0
    this.atomsSorted.push(...[...this.postings.keys()].sort())
    return true
  }

  has(memoryId: string): boolean {
    return this.observations.has(memoryId)
  }

  objects(): string[] {
    return [...this.objectsSorted]
  }

  atoms(): string[] {
    return [...this.atomsSorted]
  }

  obsOf(memoryId: string): string[] {
    return this.observations.get(memoryId) ?? []
  }

  /** Objects whose observation covers `intent`. */
  extent(intent: string[]): string[] {
    const target = [...new Set(intent)].sort()
    if (target.length === 0) return this.objects()
    const postings = target.map((atom) => this.postings.get(atom))
    if (postings.some((posting) => posting === undefined)) return []
    const lists = (postings as Set<string>[]).slice().sort((a, b) => a.size - b.size)
    let result = [...lists[0]]
    for (let index = 1; index < lists.length && result.length > 0; index += 1) {
      const next = lists[index]
      result = result.filter((id) => next.has(id))
    }
    return result.sort()
  }

  /** Attributes shared by every object in `objects`; empty input yields all atoms. */
  intent(objects: string[]): string[] {
    if (objects.length === 0) return this.atoms()
    let result = this.obsOf(objects[0])
    for (let index = 1; index < objects.length && result.length > 0; index += 1) {
      const other = this.obsOf(objects[index])
      result = result.filter((atom) => other.includes(atom))
    }
    return result
  }

  /**
   * B'' = intent(extent(B)). Returns `null` when no object supports B: the
   * mathematical closure would be the whole attribute set (vacuous truth), but
   * a concept with an empty extent is not admitted into the lattice.
   */
  closure(intent: string[]): string[] | null {
    const supporting = this.extent(intent)
    if (supporting.length === 0) return null
    return this.intent(supporting)
  }

  /** The concept a single object falls into: ({m}'', {m}'). */
  conceptOf(memoryId: string): FormalConcept | null {
    if (!this.observations.has(memoryId)) return null
    const own = this.obsOf(memoryId)
    if (own.length === 0) return null
    const closed = this.closure(own)
    if (!closed) return null
    return { intent: closed, extent: this.extent(closed) }
  }

  isClosed(intent: string[]): boolean {
    const closed = this.closure(intent)
    return closed !== null && atomKey(closed) === atomKey(intent)
  }

  /** How many objects mention each atom (used by the vocabulary view). */
  atomFrequencies(): { atom: string; count: number }[] {
    return [...this.postings.entries()]
      .map(([atom, posting]) => ({ atom, count: posting.size }))
      .sort((a, b) => b.count - a.count || (a.atom < b.atom ? -1 : 1))
  }

  /** True when `intent` is a (not necessarily proper) subset of `superset`. */
  static subset(intent: string[], superset: string[]): boolean {
    return isSubset([...intent].sort(), [...superset].sort())
  }

  isEmpty(): boolean {
    return this.observations.size === 0
  }

  size(): number {
    return this.observations.size
  }

  clone(): FormalContext {
    return new FormalContext([...this.observations.entries()].map(([memory_id, facets]) => ({ memory_id, facets })))
  }

  static assertConsistent(concept: FormalConcept): void {
    if (!concept.intent.length) throw new MemError('E_CONCEPT', 'concept intent must not be empty')
  }
}

function insertSorted(target: string[], values: string[]): void {
  for (const value of values) {
    let low = 0
    let high = target.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (target[mid] < value) low = mid + 1
      else high = mid
    }
    if (target[low] !== value) target.splice(low, 0, value)
  }
}

function removeSorted(target: string[], value: string): void {
  const index = target.indexOf(value)
  if (index >= 0) target.splice(index, 1)
}
