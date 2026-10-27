/**
 * Type-check the project with the local/borrowed TypeScript compiler.
 *
 * We deliberately do not add a build step: Node 24 runs the `.ts` sources
 * directly. `tsc` is used only for checking, and only when a compiler and
 * `@types/node` can be found. The script never installs anything.
 */
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const root = process.cwd()

const tscCandidates = [
  process.env.TSC,
  join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
  join(homedir(), '.dsh', 'profiles', 'node_modules', 'typescript', 'bin', 'tsc'),
  join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'node_modules', 'typescript', 'bin', 'tsc'),
].filter(Boolean)

const tsc = tscCandidates.find((candidate) => candidate && existsSync(candidate))
if (!tsc) {
  console.error('typecheck: TypeScript compiler not found. Install it with: npm i -D typescript @types/node')
  process.exit(2)
}

const typesCandidates = [
  join(root, 'node_modules', '@types'),
  join(homedir(), '.dsh', 'profiles', 'node_modules', '@types'),
  'D:/harness/deepseek-harness/node_modules/@types',
  'D:/harness/deepseek-harness/node_modules/@types',
].filter(Boolean)

const typesRoot = typesCandidates.find((candidate) => candidate && existsSync(join(candidate, 'node')))
if (!typesRoot) {
  console.error('typecheck: @types/node not found. Install it with: npm i -D @types/node')
  process.exit(2)
}

const args = [tsc, '--noEmit', '-p', join(root, 'tsconfig.json'), '--typeRoots', typesRoot, '--pretty', 'false']
const outPath = join(root, '.tmp-typecheck.out')
const outFd = openSync(outPath, 'w')
try {
  const result = spawnSync(process.execPath, args, { stdio: ['ignore', outFd, outFd], windowsHide: true })
  const output = readFileSync(outPath, 'utf8')
  if (output.trim()) process.stderr.write(output)
  if (result.error) {
    console.error(`typecheck: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`typecheck: ${result.status} — see errors above`)
    process.exit(1)
  }
  console.log('typecheck: ok')
} finally {
  closeSync(outFd)
  rmSync(outPath, { force: true })
}
