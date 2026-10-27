import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemError } from '../core/errors.ts'
import type { LogEvent } from '../core/types.ts'

interface GitResult {
  status: number
  stdout: Buffer
  stderr: string
}

const IDENTITY = ['-c', 'user.name=memory-mcp', '-c', 'user.email=memory-mcp@localhost', '-c', 'commit.gpgsign=false']
let counter = 0

/**
 * Thin wrapper over Git plumbing. The log is a DAG: every append creates a
 * commit and moves a ref; nothing is ever rewritten in place.
 *
 * Two implementation choices worth knowing:
 *
 * 1. Child processes use **file descriptors** instead of pipes. Piped stdio is
 *    unavailable in several confined environments (the Windows sandbox forbids
 *    named pipes), while plain files always work.
 * 2. The event JSON is stored as the **commit message** on an empty tree, so an
 *    append costs two git invocations (commit-tree + update-ref) and reading a
 *    whole branch costs one (`git log`). No blob, no tree, no per-commit
 *    cat-file round trips.
 */
export class GitLog {
  readonly dir: string
  private emptyTree: string | null = null
  private readonly heads = new Map<string, string | null>()

  constructor(dir: string) {
    this.dir = dir
  }

  init(): void {
    if (existsSync(join(this.dir, 'HEAD'))) return
    this.run(['init', '--bare', '-q'], { allowFail: false })
  }

  private run(args: string[], options: { input?: Buffer | string; allowFail?: boolean } = {}): GitResult {
    const id = `${process.pid}-${Date.now()}-${counter++}`
    const suffix = `memory-mcp-git-${id}`
    const inPath = join(tmpdir(), `${suffix}.in`)
    const outPath = join(tmpdir(), `${suffix}.out`)
    const errPath = join(tmpdir(), `${suffix}.err`)
    let inFd: number | null = null
    let outFd: number | null = null
    let errFd: number | null = null

    try {
      if (options.input !== undefined) {
        writeFileSync(inPath, options.input)
        inFd = openSync(inPath, 'r')
      }
      outFd = openSync(outPath, 'w')
      errFd = openSync(errPath, 'w')
      const result = spawnSync('git', [`--git-dir=${this.dir}`, ...IDENTITY, ...args], {
        stdio: [inFd ?? 'ignore', outFd, errFd],
        windowsHide: true,
      })
      closeSync(outFd)
      outFd = null
      closeSync(errFd)
      errFd = null

      const stdout = readFileSync(outPath)
      const stderr = readFileSync(errPath, 'utf8')
      if (result.error) {
        throw new MemError('E_GIT', `git ${args[0]} failed: ${result.error.message}`, { cause: result.error })
      }
      if (result.status !== 0 && options.allowFail !== false) {
        throw new MemError('E_GIT', `git ${args.slice(0, 2).join(' ')} exited ${result.status}: ${stderr.trim()}`)
      }
      return { status: result.status ?? 1, stdout, stderr }
    } finally {
      if (inFd !== null) closeSync(inFd)
      if (outFd !== null) closeSync(outFd)
      if (errFd !== null) closeSync(errFd)
      for (const path of [inPath, outPath, errPath]) rmSync(path, { force: true })
    }
  }

  private text(args: string[], options: { input?: string; allowFail?: boolean } = {}): string {
    return this.run(args, options).stdout.toString('utf8').trim()
  }

  private tree(): string {
    if (this.emptyTree) return this.emptyTree
    this.emptyTree = this.text(['mktree'], { input: '' })
    return this.emptyTree
  }

  resolve(ref: string): string | null {
    const result = this.run(['rev-parse', '--verify', '--quiet', ref], { allowFail: false })
    if (result.status !== 0) return null
    return result.stdout.toString('utf8').trim() || null
  }

  head(ref: string): string | null {
    if (this.heads.has(ref)) return this.heads.get(ref) ?? null
    const commit = this.resolve(ref)
    this.heads.set(ref, commit)
    return commit
  }

  listRefs(prefix: string): { ref: string; commit: string }[] {
    const out = this.text(['for-each-ref', '--format=%(refname) %(objectname)', prefix], { allowFail: true })
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [ref, commit] = line.split(' ')
        return { ref, commit }
      })
  }

  /** Append one event as a new commit on `ref`. Returns the commit sha. */
  append(event: LogEvent, ref: string): string {
    const parent = this.head(ref)
    const args = ['commit-tree', this.tree()]
    if (parent) args.push('-p', parent)
    args.push('-m', JSON.stringify(event))
    const commit = this.text(args)
    if (parent) this.run(['update-ref', ref, commit, parent])
    else this.run(['update-ref', ref, commit])
    this.heads.set(ref, commit)
    return commit
  }

  /** Create a commit that has two parents (merge = new branch, never rewrite). */
  merge(refA: string, refB: string, ref: string, event: LogEvent): string {
    const parentA = this.head(refA)
    const parentB = this.head(refB)
    if (!parentA || !parentB) throw new MemError('E_GIT', 'cannot merge a ref that has no commits')
    const commit = this.text(['commit-tree', this.tree(), '-p', parentA, '-p', parentB, '-m', JSON.stringify(event)])
    this.run(['update-ref', ref, commit])
    this.heads.set(ref, commit)
    return commit
  }

  updateRef(ref: string, commit: string): void {
    this.run(['update-ref', ref, commit])
    this.heads.set(ref, commit)
  }

  revList(ref: string): string[] {
    const out = this.text(['rev-list', '--reverse', ref], { allowFail: true })
    return out.split('\n').map((line) => line.trim()).filter(Boolean)
  }

  parents(commit: string): string[] {
    const out = this.text(['rev-list', '--parents', '-n', '1', commit], { allowFail: true })
    return out.split(' ').slice(1).filter(Boolean)
  }

  /** All events of a branch, oldest first, in one git invocation. */
  private records(ref: string): { commit: string; event: LogEvent }[] {
    const raw = this.text(['log', '--format=%H%x1f%B%x1e', '--reverse', ref], { allowFail: true })
    const out: { commit: string; event: LogEvent }[] = []
    for (const chunk of raw.split('\x1e')) {
      const trimmed = chunk.replace(/^\n+|\n+$/g, '')
      if (!trimmed) continue
      const separator = trimmed.indexOf('\x1f')
      if (separator < 0) continue
      const commit = trimmed.slice(0, separator).trim()
      const message = trimmed.slice(separator + 1).trim()
      if (!commit || !message) continue
      try {
        out.push({ commit, event: JSON.parse(message) as LogEvent })
      } catch (error) {
        throw new MemError('E_GIT', `corrupt event message at ${commit}`, { cause: error })
      }
    }
    return out
  }

  readRef(ref: string, limit?: number): LogEvent[] {
    const records = this.records(ref)
    const slice = limit === undefined ? records : records.slice(Math.max(0, records.length - limit))
    return slice.map((record) => record.event)
  }

  readRefWithCommits(ref: string, limit?: number): { commit: string; event: LogEvent }[] {
    const records = this.records(ref)
    return limit === undefined ? records : records.slice(Math.max(0, records.length - limit))
  }

  count(ref: string): number {
    return this.records(ref).length
  }

  verify(): { ok: boolean; detail: string } {
    const result = this.run(['fsck', '--no-progress', '--connectivity-only'], { allowFail: true })
    const detail = result.stderr.trim() || result.stdout.toString('utf8').trim()
    return { ok: result.status === 0, detail }
  }
}
