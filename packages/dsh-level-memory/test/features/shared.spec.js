/**
 * `withDeadline` 测试。
 *
 * ## 这个文件为什么存在
 *
 * 一份外部测试报告发现：`withDeadline` 的超时定时器调了 `timer.unref()`，
 * 导致**进程里只剩这个定时器时，超时回调永远不执行**——"硬截止"这条
 * 保证只在"恰好还有别的活跃句柄"时成立。
 *
 * 而当时 `withDeadline` **没有任何测试**。所以它带着这个缺陷存在了很久。
 *
 * 这些用例的重点不是"超时能工作"（那在有别的句柄时一直是对的），
 * 而是**"没有任何别的句柄时它也能工作"**——那才是真实失败场景。
 *
 * @module test/features/shared.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { withDeadline, reasonOf } from '../../src/features/shared/math.js'

/** 永不 settle 的 Promise。 */
const hang = () => new Promise(() => {})

describe('withDeadline：基本行为', () => {
  test('promise 先完成时不超时', async () => {
    const value = await withDeadline(Promise.resolve('ok'), 100)
    assert.equal(value, 'ok')
  })

  test('promise 超时时抛错', async () => {
    await assert.rejects(() => withDeadline(hang(), 20, () => new Error('deadline')), /deadline/)
  })

  test('未提供 makeError 时用默认消息', async () => {
    await assert.rejects(() => withDeadline(hang(), 20), /timed out after 20ms/)
  })

  test('timeoutMs 非正数时原样返回原 promise', async () => {
    const promise = Promise.resolve('x')
    assert.equal(withDeadline(promise, 0), promise)
    assert.equal(withDeadline(promise, -1), promise)
    assert.equal(withDeadline(promise, Number.NaN), promise)
  })

  test('promise 报错时原样抛出（不被超时吞掉）', async () => {
    await assert.rejects(() => withDeadline(Promise.reject(new Error('boom')), 100), /boom/)
  })
})

describe('withDeadline：**没有别的活跃句柄时也必须超时**', () => {
  // 这一组是重点。
  //
  // 判定方式：起一个子进程，里面只留 `withDeadline` 的定时器（没有任何
  // socket/interval/文件流），超时后打印结果。若实现里调了 `unref()`，
  // 事件循环会先退出，既没有输出也没有正常退出码。
  //
  // 为什么必须用子进程：在测试进程里跑，测试框架本身持有句柄
  // （IPC 通道、定时器），会把这个问题**遮住**——这正是它长期没被发现的原因。

  test('子进程里只有这一个定时器时，超时仍然触发', () => {
    const home = mkdtempSync(join(tmpdir(), 'dl-'))
    try {
      const script = join(home, 'probe.mjs')
      const mathPath = join(process.cwd(), 'src', 'features', 'shared', 'math.js').replace(/\\/g, '/')
      writeFileSync(
        script,
        [
          `import { withDeadline } from 'file:///${mathPath}'`,
          'const hang = () => new Promise(() => {})',
          'try {',
          '  await withDeadline(hang(), 30)',
          "  console.log('UNEXPECTED_RESOLVE')",
          '} catch (error) {',
          "  console.log('TIMED_OUT')",
          '}',
        ].join('\n'),
        'utf8',
      )

      const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 5000 })
      assert.equal(
        result.stdout.trim(),
        'TIMED_OUT',
        `the deadline must fire even with no other active handles. ` +
          `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)} status=${result.status}`,
      )
      assert.equal(result.status, 0, 'the process must exit cleanly (not by "unsettled top-level await")')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('reasonOf：错误转一行可读原因', () => {
  test('Error 取 message', () => {
    assert.equal(reasonOf(new Error('boom')), 'boom')
  })

  test('字符串原样返回', () => {
    assert.equal(reasonOf('plain'), 'plain')
  })

  test('普通对象被 JSON 序列化（不猜 message 字段）', () => {
    // `reasonOf` 对非 Error 值统一走 JSON.stringify——这是刻意的：
    // 猜 "它可能有个 message 字段" 会让不同形状的错误给出不一致的输出。
    assert.equal(reasonOf({ message: 'from object' }), '{"message":"from object"}')
  })

  test('循环引用时退回 String()（不抛错）', () => {
    /** @type {any} */
    const cyclic = {}
    cyclic.self = cyclic
    assert.equal(typeof reasonOf(cyclic), 'string')
  })

  test('无法识别的值转成字符串', () => {
    assert.equal(reasonOf(42), '42')
    assert.equal(reasonOf(null), 'null')
  })
})
