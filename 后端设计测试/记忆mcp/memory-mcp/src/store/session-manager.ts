import { readdirSync } from 'node:fs'
import type { MemoryConfig } from '../core/config.ts'
import { MemError } from '../core/errors.ts'
import { atomicWrite, ensureDir, readTextIfExists, withFileLock } from '../core/fsx.ts'
import { sha256Hex } from '../core/hash.ts'
import type { AppendedEvent, LogEvent, LogEventType } from '../core/types.ts'
import { GitLog } from './git-log.ts'
import { readState, writeState, type MemoryState } from './state.ts'

const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/
const BRANCH = 'refs/heads/main'

export type SessionSource = 'explicit' | 'hook' | 'env' | 'process'

export interface SessionBinding {
  session_id: string
  source: SessionSource
}

interface ActiveSessionFile {
  session_id: string
  at: string
}

/**
 * Session identity resolution, in the documented order:
 *   explicit argument > hook binding file > MEMORY_SESSION env > process fallback.
 *
 * The hook binding is the only channel that can carry the harness's real
 * session id (DSH's `session_id`), which is why it outranks the environment.
 */
export class SessionManager {
  readonly config: MemoryConfig
  private readonly logs = new Map<string, GitLog>()
  private state: MemoryState
  private readonly startedAt: string

  constructor(config: MemoryConfig) {
    this.config = config
    this.state = readState(config.statePath)
    this.startedAt = config.clock().toISOString()
  }

  init(): void {
    ensureDir(this.config.sessionsDir)
    ensureDir(this.config.stateDir)
    if (!this.state.process_session) {
      this.state.process_session = `proc_${process.pid}_${sha256Hex(this.startedAt).slice(0, 6)}`
      this.persist()
    }
  }

  resolve(explicit?: string): SessionBinding {
    if (explicit !== undefined && explicit !== null && String(explicit).trim()) {
      return { session_id: this.validate(String(explicit).trim()), source: 'explicit' }
    }
    const active = this.readActive()
    if (active) {
      const age = this.config.clock().getTime() - Date.parse(active.at)
      if (Number.isFinite(age) && age >= 0 && age <= this.config.sessionTtlMs) {
        return { session_id: this.validate(active.session_id), source: 'hook' }
      }
    }
    const fromEnv = process.env.MEMORY_SESSION?.trim()
    if (fromEnv) return { session_id: this.validate(fromEnv), source: 'env' }
    return { session_id: this.validate(this.state.process_session ?? `proc_${process.pid}`), source: 'process' }
  }

  /** Called by the `hook user-prompt` command with DSH's `session_id`. */
  bind(sessionId: string): SessionBinding {
    const id = this.validate(sessionId)
    ensureDir(this.config.stateDir)
    atomicWrite(this.config.activeSessionPath, `${JSON.stringify({ session_id: id, at: this.config.clock().toISOString() } satisfies ActiveSessionFile)}\n`)
    return { session_id: id, source: 'hook' }
  }

  status(): { active: SessionBinding; process: string; sessions: string[] } {
    return {
      active: this.resolve(),
      process: this.state.process_session ?? '',
      sessions: this.listSessions(),
    }
  }

  listSessions(): string[] {
    try {
      return readdirSync(this.config.sessionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    } catch {
      return []
    }
  }

  log(sessionId: string): GitLog {
    const id = this.validate(sessionId)
    let log = this.logs.get(id)
    if (!log) {
      log = new GitLog(`${this.config.sessionsDir}/${id}`)
      log.init()
      this.logs.set(id, log)
    }
    return log
  }

  /** Append an event to the session's own repository. */
  append(type: LogEventType, payload: Record<string, unknown>, session: string, actor?: string): AppendedEvent {
    const id = this.validate(session)
    return withFileLock(`${this.config.stateDir}/.log.lock`, () => {
      const log = this.log(id)
      const seq = this.state.seq + 1
      const previous = this.state.last_seq_by_session[id] ?? null
      const event: LogEvent = {
        seq,
        type,
        timestamp: this.config.clock().toISOString(),
        actor: actor ?? this.config.actor,
        session: id,
        branch_ref: BRANCH,
        parent_seq: previous,
        payload,
      }
      const commit = log.append(event, BRANCH)
      this.state.seq = seq
      this.state.last_seq_by_session[id] = seq
      this.persist()
      return { event, commit }
    })
  }

  read(sessionId: string, limit?: number): LogEvent[] {
    return this.log(sessionId).readRef(BRANCH, limit)
  }

  head(sessionId: string): string | null {
    return this.log(sessionId).head(BRANCH)
  }

  /** Highest sequence number across sessions (cursors are global). */
  currentSeq(): number {
    return this.state.seq
  }

  cursor(): number {
    return this.state.seq
  }

  pHash(): string | null {
    return this.state.p_hash
  }

  setPHash(hash: string | null): void {
    if (this.state.p_hash === hash) return
    this.state.p_hash = hash
    this.persist()
  }

  /** Raise the global sequence floor after a rebuild from logs. */
  bumpSeq(value: number): void {
    if (value <= this.state.seq) return
    this.state.seq = value
    this.persist()
  }

  private readActive(): ActiveSessionFile | null {
    const text = readTextIfExists(this.config.activeSessionPath)
    if (!text) return null
    try {
      const parsed = JSON.parse(text) as Partial<ActiveSessionFile>
      if (typeof parsed.session_id === 'string' && typeof parsed.at === 'string') {
        return { session_id: parsed.session_id, at: parsed.at }
      }
      return null
    } catch {
      return null
    }
  }

  private validate(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) {
      throw new MemError('E_ARGS', `invalid session id: ${JSON.stringify(sessionId)}`, {
        hint: 'session ids are 1-64 chars of A-Z a-z 0-9 . _ -',
      })
    }
    return sessionId
  }

  private persist(): void {
    writeState(this.config.statePath, this.state)
  }

  /** Test/tooling hook: expose the raw state (do not mutate). */
  snapshot(): Readonly<ReturnType<typeof readState>> {
    return this.state
  }

  close(): void {
    this.logs.clear()
  }
}
