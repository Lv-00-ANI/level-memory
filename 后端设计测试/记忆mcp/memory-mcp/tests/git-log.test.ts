import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { LogEvent } from '../src/core/types.ts'
import { GitLog } from '../src/store/git-log.ts'

function event(seq: number, type: LogEvent['type'], parent: number | null, tag = 'shared'): LogEvent {
  return {
    seq,
    type,
    timestamp: '2026-10-27T00:00:00.000Z',
    actor: 'test',
    session: 's1',
    branch_ref: 'refs/heads/main',
    parent_seq: parent,
    payload: { memory_id: `mem_${tag}_${seq}`, version: 1 },
  }
}

function withLog<T>(fn: (log: GitLog) => T): T {
  const dir = mkdtempSync(join(process.cwd(), '.tmp-git-'))
  const log = new GitLog(join(dir, 'repo.git'))
  log.init()
  try {
    return fn(log)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('append creates commits and read returns events oldest-first', () => {
  withLog((log) => {
    const c1 = log.append(event(1, 'session.start', null), 'refs/heads/main')
    const c2 = log.append(event(2, 'memory.write', 1), 'refs/heads/main')
    const c3 = log.append(event(3, 'memory.read', 2), 'refs/heads/main')
    assert.ok(c1 && c2 && c3)
    assert.equal(log.head('refs/heads/main'), c3)

    const events = log.readRef('refs/heads/main')
    assert.deepEqual(
      events.map((item) => item.seq),
      [1, 2, 3],
    )
    assert.deepEqual(log.parents(c3), [c2])
    assert.equal(log.count('refs/heads/main'), 3)

    const withCommits = log.readRefWithCommits('refs/heads/main', 2)
    assert.equal(withCommits.length, 2)
    assert.deepEqual(
      withCommits.map((item) => item.event.seq),
      [2, 3],
    )
  })
})

test('branches are independent DAGs and merge creates a two-parent commit', () => {
  withLog((log) => {
    // 两条分支的事件**必须可区分**。
    //
    // 早期版本两条分支写了完全相同的事件，于是 commit 对象（空树 + 同一
    // commit message + 同一时间戳 + 同一父）**逐字节相同**，git 内容寻址
    // 把它们合并成同一个对象：head(a) === head(b)，可达 commit 只有 3 个
    // 而不是 5 个。
    //
    // 那不是产品 bug——内容寻址本来就该这样（两条分支历史完全相同时，
    // 合并本来就是 no-op）。是这条测试的期望写错了：它想验证的是"DAG 双父
    // 合并"，那就得让两条分支真的有分歧。
    log.append(event(1, 'session.start', null, 'a'), 'refs/heads/a')
    log.append(event(2, 'memory.write', 1, 'a'), 'refs/heads/a')
    log.append(event(1, 'session.start', null, 'b'), 'refs/heads/b')
    log.append(event(2, 'memory.write', 1, 'b'), 'refs/heads/b')
    const parentA = log.head('refs/heads/a') as string
    const parentB = log.head('refs/heads/b') as string
    assert.notEqual(parentA, parentB, 'the two branches must diverge, or the merge is a no-op')

    const mergeCommit = log.merge('refs/heads/a', 'refs/heads/b', 'refs/heads/c', event(3, 'branch.merge', 2, 'm'))
    assert.deepEqual(new Set(log.parents(mergeCommit)), new Set([parentA, parentB]))
    assert.equal(log.head('refs/heads/a'), parentA, 'merge must not rewrite the source branches')
    assert.equal(log.head('refs/heads/b'), parentB)
    // `rev-list` walks the DAG: a(2) + b(2) + merge(1) = 5 reachable commits.
    assert.equal(log.count('refs/heads/c'), 5)
  })
})

test('identical branch histories collapse to one commit (content addressing)', () => {
  // 把上面那条测试的前提单独钉住：**历史相同 ⇒ commit 相同 ⇒ 合并是 no-op**。
  // 这是内容寻址的正确行为，不是缺陷；写在这里防止以后有人"修"错方向。
  withLog((log) => {
    const a1 = log.append(event(1, 'session.start', null), 'refs/heads/a')
    const b1 = log.append(event(1, 'session.start', null), 'refs/heads/b')
    assert.equal(a1, b1, 'identical events must hash to the same commit')
    assert.equal(log.count('refs/heads/a'), 1)
  })
})

test('refs report their commits and everything passes fsck', () => {
  withLog((log) => {
    log.append(event(1, 'session.start', null), 'refs/heads/main')
    log.append(event(2, 'memory.write', 1), 'refs/heads/main')
    const refs = log.listRefs('refs/heads')
    assert.equal(refs.length, 1)
    assert.equal(refs[0].ref, 'refs/heads/main')
    assert.equal(log.verify().ok, true)
  })
})
