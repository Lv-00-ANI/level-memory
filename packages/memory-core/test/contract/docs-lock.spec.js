/**
 * 文档写入的文件锁（U-CAP-03 / U-ERR-06）。
 *
 * ## 它补的是哪条缝
 *
 * 版本校验只能**缩小**覆盖窗口，关不掉它：
 *
 * ```
 *   A: 重读 version → 3
 *   B: 重读 version → 3      ← A 还没 rename
 *   A: 算出 4，rename         ← 成功
 *   B: 算出 4，rename         ← 覆盖了 A，且版本号相同
 * ```
 *
 * B 的校验会通过（那时盘上确实是 3）。所以"乐观校验"在**两个写者拿到同一个
 * 版本**时完全失效 —— 而这恰恰是最常见的并发形态。
 *
 * 锁把整个"重读 → 校验 → rename"包起来，于是 B 等到 A 释放后重读会看到 4，
 * 正确地抛 `VERSION_CONFLICT`。
 *
 * ## 这里测什么
 *
 * | 用例 | 判据 |
 * |---|---|
 * | 拿不到锁 | 等超时 → `LOCKED`（不是静默继续） |
 * | 释放幂等 | `finally` 里调两次也不炸 |
 * | 陈旧锁 | 超过 `staleMs` 能抢回（进程崩溃不会永久锁死文档） |
 * | 异常路径 | 版本冲突抛错后**锁必须已释放** |
 * | 不泄漏 | 连续 50 次写入后锁文件不存在 |
 *
 * @module test/contract/docs-lock.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DocStore } from '../../src/docs/store.js'
import { LOCK_FILE_NAME, acquireLock, lockPathOf } from '../../src/docs/lock.js'
import { ERR, MemoryError } from '../../src/contract/errors.js'

/** @type {string} */
let root
/** @type {DocStore} */
let store

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-doclock-'))
  store = new DocStore({ root })
})

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

describe('acquireLock：互斥语义', () => {
  test('第一次能拿到，第二次在超时后抛 LOCKED', () => {
    const first = acquireLock(root, { timeoutMs: 50 })
    try {
      assert.throws(
        () => acquireLock(root, { timeoutMs: 30 }),
        (error) => {
          assert.ok(error instanceof MemoryError)
          assert.equal(/** @type {any} */ (error).code, ERR.LOCKED)
          assert.match(/** @type {any} */ (error).message, /could not acquire the document write lock/)
          return true
        },
      )
    } finally {
      first.release()
    }
  })

  test('释放之后别人能拿到', () => {
    const first = acquireLock(root, { timeoutMs: 50 })
    first.release()
    const second = acquireLock(root, { timeoutMs: 50 })
    second.release()
    assert.equal(existsSync(lockPathOf(root)), false)
  })

  test('释放是幂等的（finally 里可能调两次）', () => {
    const lock = acquireLock(root)
    assert.doesNotThrow(() => {
      lock.release()
      lock.release()
    })
  })

  test('锁文件里写着持有者（给人排障看）', () => {
    const lock = acquireLock(root)
    try {
      const content = readFileSync(lockPathOf(root), 'utf8')
      assert.match(content, new RegExp(`^${process.pid} `))
      assert.match(content, /\d{4}-\d{2}-\d{2}T/)
    } finally {
      lock.release()
    }
  })

  test('锁文件名是约定的那个', () => {
    assert.equal(LOCK_FILE_NAME, '.write.lock')
    assert.ok(lockPathOf(root).endsWith(LOCK_FILE_NAME))
  })
})

describe('acquireLock：陈旧锁必须能被抢回', () => {
  test('超过 staleMs 的锁被抢回，并标记 stolen', () => {
    const lockPath = lockPathOf(root)
    writeFileSync(lockPath, 'dead-pid 2000-01-01T00:00:00.000Z\n', 'utf8')
    // 把 mtime 推到很久以前。
    const past = new Date(Date.now() - 60_000)
    utimesSync(lockPath, past, past)

    const lock = acquireLock(root, { timeoutMs: 100, staleMs: 1000 })
    try {
      assert.equal(lock.stolen, true, 'a stale lock must be reclaimed, not waited on forever')
    } finally {
      lock.release()
    }
  })

  test('**未**过期的锁不会被抢（否则互斥就没了）', () => {
    const first = acquireLock(root, { timeoutMs: 50 })
    try {
      assert.throws(
        () => acquireLock(root, { timeoutMs: 30, staleMs: 60_000 }),
        (error) => /** @type {any} */ (error).code === ERR.LOCKED,
      )
    } finally {
      first.release()
    }
  })
})

describe('DocStore：写入路径的锁行为', () => {
  test('别人持锁时写入抛 LOCKED（不是静默等待或静默覆盖）', () => {
    const held = acquireLock(root, { timeoutMs: 50 })
    try {
      assert.throws(
        () => store.create({ title: '被锁住的文档', body: 'x' }),
        (error) => /** @type {any} */ (error).code === ERR.LOCKED,
      )
    } finally {
      held.release()
    }
  })

  test('**版本冲突抛错后锁必须已释放**（否则文档被永久锁死）', () => {
    const created = store.create({ title: '会冲突的文档', body: '初稿' })
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: '别人的追加' } })

    assert.throws(
      () =>
        store.mutate({
          doc_id: created.doc_id,
          operation: 'append',
          payload: { text: '我的追加' },
          expected_version: 1,
        }),
      (error) => /** @type {any} */ (error).code === ERR.VERSION_CONFLICT,
    )

    assert.equal(existsSync(lockPathOf(root)), false, 'the lock must be released on the error path')
    // 而且还能继续写。
    assert.doesNotThrow(() => store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: '之后的追加' } }))
  })

  test('连续 50 次写入后锁文件不存在（不泄漏）', () => {
    const created = store.create({ title: '反复写', body: 'x' })
    for (let index = 0; index < 50; index += 1) {
      store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: `第 ${index} 段` } })
    }
    assert.equal(existsSync(lockPathOf(root)), false)
    assert.equal(store.read(created.doc_id)?.version, 51)
  })

  test('两个写者交替写：版本一路递增，没有覆盖', () => {
    // 这条模拟"两个进程轮流写"的**串行化**结果 —— 锁保证它们不会交错。
    const created = store.create({ title: '交替写', body: '起点' })
    const a = new DocStore({ root })
    const b = new DocStore({ root })

    a.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'A 的第一段' } })
    b.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'B 的第一段' } })
    a.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'A 的第二段' } })

    const final = store.read(created.doc_id)
    assert.equal(final?.version, 4)
    assert.ok(final?.body.includes('A 的第一段'))
    assert.ok(final?.body.includes('B 的第一段'))
    assert.ok(final?.body.includes('A 的第二段'))
  })
})
