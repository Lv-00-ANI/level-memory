import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { isMemError } from '../src/core/errors.ts'
import { SessionManager } from '../src/store/session-manager.ts'

function withSessions<T>(fn: (sessions: SessionManager, home: string, advance: (ms: number) => void) => T): T {
  const home = mkdtempSync(join(process.cwd(), '.tmp-session-'))
  let now = new Date('2026-10-27T00:00:00Z')
  const config = loadConfig({ home, env: { MEMORY_HOME: home }, clock: () => new Date(now) })
  const sessions = new SessionManager(config)
  sessions.init()
  try {
    return fn(sessions, home, (ms) => {
      now = new Date(now.getTime() + ms)
    })
  } finally {
    sessions.close()
    rmSync(home, { recursive: true, force: true })
  }
}

test('session resolution order: explicit > hook > env > process', () => {
  withSessions((sessions) => {
    const previousEnv = process.env.MEMORY_SESSION
    try {
      process.env.MEMORY_SESSION = 'from-env'
      assert.equal(sessions.resolve().source, 'env')
      assert.equal(sessions.resolve().session_id, 'from-env')

      sessions.bind('from-hook')
      assert.equal(sessions.resolve().source, 'hook')
      assert.equal(sessions.resolve().session_id, 'from-hook')
      assert.equal(sessions.resolve().source, 'hook')

      assert.deepEqual(sessions.resolve('from-explicit'), { session_id: 'from-explicit', source: 'explicit' })
    } finally {
      if (previousEnv === undefined) delete process.env.MEMORY_SESSION
      else process.env.MEMORY_SESSION = previousEnv
    }
  })
})

test('expired hook binding falls back', () => {
  withSessions((sessions, _home, advance) => {
    sessions.bind('hook-session')
    assert.equal(sessions.resolve().session_id, 'hook-session')
    advance(31 * 60 * 1000)
    const resolved = sessions.resolve()
    assert.equal(resolved.source, 'process')
    assert.match(resolved.session_id, /^proc_/)
  })
})

test('invalid session ids are rejected', () => {
  withSessions((sessions) => {
    assert.throws(
      () => sessions.resolve('bad id with spaces'),
      (error: unknown) => isMemError(error) && error.code === 'E_ARGS',
    )
    assert.throws(
      () => sessions.bind('../escape'),
      (error: unknown) => isMemError(error) && error.code === 'E_ARGS',
    )
  })
})

test('events are appended to the per-session repo with a parent chain', () => {
  withSessions((sessions) => {
    const first = sessions.append('session.start', {}, 's1')
    const second = sessions.append('memory.write', { memory_id: 'mem_1', version: 1 }, 's1')
    const third = sessions.append('memory.read', { memory_id: 'mem_1', version: 1 }, 's1')
    assert.equal(first.event.seq + 1, second.event.seq)
    assert.equal(second.event.parent_seq, first.event.seq)
    assert.equal(third.event.parent_seq, second.event.seq)
    assert.equal(second.event.branch_ref, 'refs/heads/main')

    const events = sessions.read('s1')
    assert.deepEqual(
      events.map((event) => event.type),
      ['session.start', 'memory.write', 'memory.read'],
    )
    assert.equal(sessions.head('s1'), third.commit)
  })
})

test('sessions are isolated repositories', () => {
  withSessions((sessions, home) => {
    sessions.append('session.start', {}, 'alpha')
    sessions.append('session.start', {}, 'beta')
    assert.equal(sessions.read('alpha').length, 1)
    assert.equal(sessions.read('beta').length, 1)
    assert.ok(sessions.listSessions().includes('alpha'))
    assert.ok(sessions.listSessions().includes('beta'))
    assert.ok(home.length > 0)
  })
})
