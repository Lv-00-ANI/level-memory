import { existsSync, readFileSync } from 'node:fs'
import { atomicWrite } from '../core/fsx.ts'

/**
 * Durable, rebuildable bookkeeping. Nothing here is a source of truth: the
 * memory files and the per-session Git logs are. Losing this file only costs
 * the next sequence number and the cached P hash.
 */
export interface MemoryState {
  schemaVersion: 1
  /** Global monotonic event sequence (used as the injection cursor). */
  seq: number
  /** Hash of the P segment last compiled (invariant I1). */
  p_hash: string | null
  /** Stable fallback session for this process, so CLI work is never orphaned. */
  process_session: string | null
  last_cursor: number
  /** Last event seq per session, so `parent_seq` can be filled without a git read. */
  last_seq_by_session: Record<string, number>
}

export const EMPTY_STATE: MemoryState = {
  schemaVersion: 1,
  seq: 0,
  p_hash: null,
  process_session: null,
  last_cursor: 0,
  last_seq_by_session: {},
}

export function readState(file: string): MemoryState {
  if (!existsSync(file)) return { ...EMPTY_STATE }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<MemoryState>
    return { ...EMPTY_STATE, ...parsed, schemaVersion: 1 }
  } catch {
    return { ...EMPTY_STATE }
  }
}

export function writeState(file: string, state: MemoryState): void {
  atomicWrite(file, `${JSON.stringify(state, null, 2)}\n`)
}
