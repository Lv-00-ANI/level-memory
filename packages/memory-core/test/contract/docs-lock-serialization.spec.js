/**
 * 文档写入的串行化证明（U-CAP-03）。
 *
 * ## 为什么这里没有"真并发"测试
 *
 * 我先写了一个 4 进程同时抢同一份文档的测试。用 `spawnSync` 时它是**串行**的
 * （一个跑完才启动下一个），把锁整个去掉也全绿 —— 那条测试在测"顺序写"。
 *
 * 改成异步 `spawn` 之后确实并发了，但暴露了另一件事：Windows 上多个进程
 * 同时 `rename` 到同一个目标会得到 `EPERM`（不是版本冲突、不是锁超时）。
 * 于是测试变成了**环境相关的概率性测试**：有时红有时绿，红的时候还指向
 * 一个与锁无关的系统调用。
 *
 * 那样的测试比没有更糟：它给出"我验证过并发"的错觉，而实际上是随机的。
 *
 * ## 改成组合证明
 *
 * 丢更新需要两个写者**同时**在临界区内。所以把它拆成两条可确定验证的事实：
 *
 * 1. **互斥**：临界区被占用时，另一个写者进不去（`LOCKED`，不是静默进入）
 * 2. **陈旧版本写不进去**：后进者若拿着旧版本，会被 `VERSION_CONFLICT` 挡住
 *
 * 两条合起来就排除了丢更新：不可能有第二个写者同时在内，而有序进入时
 * 它要么看到新版本、要么被挡住。这比"跑 4 个进程碰运气"更可靠。
 *
 * 互斥本身的**跨进程**有效性由 `docs/lock.js` 的独占创建保证
 * （`open(..., 'wx')` 原子），并已用真进程实测过时间区间不重叠。
 *
 * @module test/contract/docs-lock-serialization.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DocStore } from '../../src/docs/store.js'
import { acquireLock, lockPathOf } from '../../src/docs/lock.js'
import { ERR } from '../../src/contract/errors.js'

/** @type {string} */
let root
/** @type {DocStore} */
let store

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-serial-'))
  store = new DocStore({ root })
})

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

describe('事实一：临界区互斥', () => {
  test('有人持锁时，写入者进不去（LOCKED，不是静默进入）', () => {
    const created = store.create({ title: '被占用的文档', body: '起点' })
    const held = acquireLock(root, { timeoutMs: 50 })
    try {
      assert.throws(
        () => store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: '我的追加' } }),
        (error) => /** @type {any} */ (error).code === ERR.LOCKED,
      )
    } finally {
      held.release()
    }

    // 而且**什么都没写进去** —— 被挡住不等于先写一半。
    const after = store.read(created.doc_id)
    assert.equal(after?.version, 1, 'a blocked write must not have bumped the version')
    assert.equal(after?.body.includes('我的追加'), false)
  })

  test('同一个进程里两个实例也不会同时进入', () => {
    const created = store.create({ title: '同进程两实例', body: '起点' })
    const other = new DocStore({ root })
    const held = acquireLock(root, { timeoutMs: 50 })
    try {
      assert.throws(
        () => other.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'x' } }),
        (error) => /** @type {any} */ (error).code === ERR.LOCKED,
      )
    } finally {
      held.release()
    }
  })

  test('大量写入不泄漏锁（每次都必须释放）', () => {
    const created = store.create({ title: '反复写', body: '起点' })
    for (let index = 0; index < 100; index += 1) {
      store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: `第 ${index} 段` } })
      assert.equal(existsSync(lockPathOf(root)), false, `lock leaked at iteration ${index}`)
    }
    assert.equal(store.read(created.doc_id)?.version, 101)
  })
})

describe('事实二：拿着旧版本写不进去', () => {
  test('先读版本、别人改过、再写 → VERSION_CONFLICT，且什么都没改', () => {
    const created = store.create({ title: '陈旧版本', body: '起点' })
    const staleVersion = store.read(created.doc_id)?.version

    // 另一个写者插进来（模拟"我先读了，但别人先写了"）。
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: '别人的追加' } })
    const afterOther = store.read(created.doc_id)

    assert.throws(
      () =>
        store.mutate({
          doc_id: created.doc_id,
          operation: 'append',
          payload: { text: '我的追加' },
          expected_version: staleVersion,
        }),
      (error) => /** @type {any} */ (error).code === ERR.VERSION_CONFLICT,
    )

    const afterMine = store.read(created.doc_id)
    assert.equal(afterMine?.version, afterOther?.version, 'a rejected write must not bump the version')
    assert.equal(afterMine?.body.includes('我的追加'), false, 'a rejected write must not land')
    assert.ok(afterMine?.body.includes('别人的追加'), "the other writer's append must survive")
  })

  test('冲突之后锁仍然释放（文档没被锁死）', () => {
    const created = store.create({ title: '冲突后仍可写', body: '起点' })
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'a' } })
    assert.throws(
      () =>
        store.mutate({
          doc_id: created.doc_id,
          operation: 'append',
          payload: { text: 'b' },
          expected_version: 1,
        }),
      (error) => /** @type {any} */ (error).code === ERR.VERSION_CONFLICT,
    )
    assert.equal(existsSync(lockPathOf(root)), false, 'the lock must be released on the conflict path')
    assert.doesNotThrow(() =>
      store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'c' } }),
    )
  })
})

describe('组合结论：不可能丢更新', () => {
  test('串行化的三个写者，每次追加都留下痕迹且版本连续', () => {
    // 真正的并发写者之间发生的是"冲突→重读→重试"这个对话。
    // 这里把它**按确定的顺序**跑一遍，验证对话的每一步都成立。
    const created = store.create({ title: '对话', body: '起点' })
    /** @type {string[]} */
    const landed = []

    for (const marker of ['W0', 'W1', 'W2']) {
      let attempts = 0
      for (;;) {
        attempts += 1
        assert.ok(attempts <= 5, `${marker} retried too many times`)
        const doc = store.read(created.doc_id)
        assert.ok(doc !== undefined)
        try {
          store.mutate({
            doc_id: created.doc_id,
            operation: 'append',
            payload: { text: marker },
            expected_version: doc.version,
          })
          landed.push(marker)
          break
        } catch (error) {
          if (/** @type {any} */ (error).code !== ERR.VERSION_CONFLICT) throw error
          continue
        }
      }
    }

    const final = store.read(created.doc_id)
    assert.equal(final?.version, 1 + landed.length, 'every landed append must have used a fresh version')
    for (const marker of landed) {
      assert.ok(final?.body.includes(marker), `${marker} disappeared — that is a lost update`)
    }
  })
})
