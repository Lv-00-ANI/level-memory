import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { MemError } from '../core/errors.ts'

/** Reject any path that escapes `root` (defends against `..` and absolute input). */
export function assertInside(root: string, candidate: string): string {
  const absolute = resolve(root, candidate)
  const rel = relative(resolve(root), absolute)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new MemError('E_IO', `path escapes memory home: ${candidate}`, { hint: 'file paths must stay inside the memory workspace' })
  }
  return absolute
}

export function assertRealInside(root: string, candidate: string): string {
  const absolute = assertInside(root, candidate)
  const realRoot = safeRealpath(root)
  const realCandidate = safeRealpath(absolute)
  const rel = relative(realRoot, realCandidate)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new MemError('E_IO', `symlink escapes memory home: ${candidate}`)
  }
  return absolute
}

function safeRealpath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}
