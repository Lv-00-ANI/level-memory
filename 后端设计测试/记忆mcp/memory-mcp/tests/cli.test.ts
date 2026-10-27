import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const CLI = join(process.cwd(), 'src', 'cli', 'index.ts')

interface CliResult {
  status: number
  stdout: string
  stderr: string
}

/** Run the CLI with file-descriptor stdio (pipes are blocked under the sandbox). */
function runCli(args: string[], env: Record<string, string> = {}, input = ''): CliResult {
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const inPath = join(process.cwd(), `.tmp-cli-${id}.in`)
  const outPath = join(process.cwd(), `.tmp-cli-${id}.out`)
  const errPath = join(process.cwd(), `.tmp-cli-${id}.err`)
  if (input) writeFileSync(inPath, input)
  else writeFileSync(inPath, '')
  const inFd = openSync(inPath, 'r')
  const outFd = openSync(outPath, 'w')
  const errFd = openSync(errPath, 'w')
  try {
    const result = spawnSync(process.execPath, [CLI, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: [inFd, outFd, errFd],
      windowsHide: true,
    })
    return {
      status: result.status ?? 1,
      stdout: readFileSync(outPath, 'utf8'),
      stderr: readFileSync(errPath, 'utf8') + (result.error ? String(result.error) : ''),
    }
  } finally {
    closeSync(inFd)
    closeSync(outFd)
    closeSync(errFd)
    for (const path of [inPath, outPath, errPath]) rmSync(path, { force: true })
  }
}

test('CLI: init → remember → recall → adapt → doctor → uninstall', () => {
  const root = mkdtempSync(join(process.cwd(), '.tmp-cli-flow-'))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  try {
    const init = runCli(['init', '--home', home])
    assert.equal(init.status, 0, init.stderr)

    const remember = runCli(
      ['remember', 'K8s Pod CrashLoopBackOff 先看 kubectl logs', '--facets', 'domain:k8s,task:debug,artifact:pod', '--home', home],
      { MEMORY_HOME: home },
    )
    assert.equal(remember.status, 0, remember.stderr)
    const written = JSON.parse(remember.stdout) as { memory_id: string; concept_id: string }
    assert.match(written.concept_id, /^c_/)

    const recall = runCli(['recall', 'kubectl', '--json', '--home', home])
    assert.equal(recall.status, 0, recall.stderr)
    const found = JSON.parse(recall.stdout) as { candidates: { memory_id: string }[] }
    assert.equal(found.candidates[0]?.memory_id, written.memory_id)

    const adapt = runCli(['adapt', 'dsh', '--profile-name', 'web', '--with-hooks', '--dsh-home', dshHome, '--home', home])
    assert.equal(adapt.status, 0, adapt.stderr)
    const target = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
    assert.equal(existsSync(target), true)
    const patch = readFileSync(target, 'utf8')
    assert.match(patch, /memory-mcp/)
    assert.match(patch, /dsh-hooks-claude-code/)
    assert.match(patch, new RegExp(`MEMORY_HOME: '${home.replace(/\\/g, '\\\\')}'`))

    const doctor = runCli(['doctor', 'dsh', '--profile-name', 'web', '--dsh-home', dshHome, '--home', home])
    assert.equal(doctor.status, 0, doctor.stderr)
    const report = JSON.parse(doctor.stdout) as { ok: boolean; checks: { id: string; status: string }[] }
    assert.equal(report.ok, true)
    assert.equal(report.checks.length, 7)
    assert.equal(report.checks.find((check) => check.id === 'degraded')?.status, 'pass')
    assert.equal(report.checks.find((check) => check.id === 'mcp-handshake')?.status, 'pass')

    const uninstall = runCli(['uninstall', 'dsh', '--home', home])
    assert.equal(uninstall.status, 0, uninstall.stderr)
    assert.equal(existsSync(target), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI: harness lists available profiles and unknown commands fail', () => {
  const harness = runCli(['harness'])
  assert.equal(harness.status, 0)
  assert.match(harness.stdout, /dsh/)

  const unknown = runCli(['nope'])
  assert.equal(unknown.status, 2)
})
