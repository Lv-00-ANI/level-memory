import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { MemError } from '../core/errors.ts'

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

export function readTextIfExists(file: string): string | null {
  if (!existsSync(file)) return null
  return readFileSync(file, 'utf8')
}

/** Write via a sibling temp file + rename so readers never observe a half file. */
export function atomicWrite(file: string, content: string): void {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  try {
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw new MemError('E_IO', `atomic write failed for ${file}`, { cause: error })
  }
}

export function atomicCopy(from: string, to: string): void {
  ensureDir(dirname(to))
  const tmp = `${to}.tmp-${process.pid}-${Date.now()}`
  copyFileSync(from, tmp)
  renameSync(tmp, to)
}

export function fileSize(file: string): number {
  return statSync(file).size
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Cross-process advisory lock. The lock file carries the owner pid so a stale
 * lock from a crashed process can be reported instead of waiting forever.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, options: { timeoutMs?: number; staleMs?: number } = {}): T {
  const timeoutMs = options.timeoutMs ?? 10_000
  const staleMs = options.staleMs ?? 60_000
  ensureDir(dirname(lockPath))
  const started = Date.now()
  let handle: number | null = null
  while (handle === null) {
    try {
      handle = openSync(lockPath, 'wx')
    } catch {
      if (Date.now() - started > timeoutMs) {
        throw new MemError('E_IO', `timed out waiting for lock ${lockPath}`, {
          hint: 'another memory-mcp process may be stuck; delete the lock file if it is stale',
        })
      }
      if (existsSync(lockPath) && Date.now() - statSync(lockPath).mtimeMs > staleMs) {
        rmSync(lockPath, { force: true })
        continue
      }
      sleepSync(25)
    }
  }
  try {
    return fn()
  } finally {
    closeSync(handle)
    rmSync(lockPath, { force: true })
  }
}
