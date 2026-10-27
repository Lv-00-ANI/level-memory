import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { ensureDir } from './fsx.ts'

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  const out: T[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      out.push(JSON.parse(trimmed) as T)
    } catch {
      // A torn last line is possible after a crash; ignore it rather than
      // losing the whole index. `index rebuild` regenerates from content.
    }
  }
  return out
}

export function appendJsonl(file: string, record: unknown): void {
  ensureDir(file.replace(/[\\/][^\\/]+$/, ''))
  appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
}
