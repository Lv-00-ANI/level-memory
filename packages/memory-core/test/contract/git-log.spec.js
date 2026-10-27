/**
 * 事件日志测试 —— 验证"事件能被 Git 无损承载"，以及 Git 不可用时的降级。
 *
 * @module test/contract/git-log.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOG_EVENT_TYPES, SessionLog, decodeEvent, encodeEvent } from '../../src/log/git-log.js'

/** @type {string} */
let dir
/** @type {SessionLog} */
let log

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-log-'))
  log = new SessionLog({ root: join(dir, 'sessions'), session: 'sess-1' })
  log.init()
})

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 句柄释放偶发延迟。
  }
})

/** 造一条事件。 */
function event(seq, type = 'memory.write', payload = {}) {
  return {
    seq,
    type,
    timestamp: '2026-10-27T00:00:00.000Z',
    actor: 'test',
    session: 'sess-1',
    branch_ref: 'refs/heads/main',
    parent_seq: seq > 1 ? seq - 1 : null,
    payload,
  }
}

// ══════════════════════════════════════════════════════════════════
// 编码 / 解码
// ══════════════════════════════════════════════════════════════════

describe('事件编码：单行、可人读、可机解析', () => {
  test('编码后是单行', () => {
    const message = encodeEvent(event(1, 'memory.write', { memory_id: 'mem_01', body: '多行\n正文' }))
    assert.equal(message.includes('\n'), false, 'the commit message must stay on one line')
  })

  test('开头是人可读的 type 与 seq', () => {
    const message = encodeEvent(event(7, 'memory.write'))
    assert.ok(message.startsWith('memory.write 7 '))
  })

  test('往返无损（含换行与特殊字符）', () => {
    const original = event(3, 'memory.write', { body: '第一行\n第二行\t制表', quote: '双"引号"', cn: '中文内容' })
    const decoded = decodeEvent(encodeEvent(original))
    assert.deepEqual(decoded, original)
  })

  test('未知事件类型被拒（闭集是契约）', () => {
    assert.throws(() => encodeEvent({ ...event(1), type: 'memory.magic' }), /unknown log event type/)
  })

  test('非法 seq 被拒', () => {
    assert.throws(() => encodeEvent({ ...event(1), seq: 0 }), /positive integer/)
  })

  test('格式坏掉时解码报错而不是猜', () => {
    assert.throws(() => decodeEvent('garbage'), /malformed log event message/)
  })

  test('事件类型闭集与源设计对齐', () => {
    assert.ok(LOG_EVENT_TYPES.includes('memory.write'))
    assert.ok(LOG_EVENT_TYPES.includes('branch.merge'))
    assert.ok(LOG_EVENT_TYPES.includes('injection.applied'))
  })
})

// ══════════════════════════════════════════════════════════════════
// Git 承载
// ══════════════════════════════════════════════════════════════════

describe('SessionLog：事件落成 Git commit', () => {
  test('git 可用时 init 成功', () => {
    assert.equal(log.available, true, log.unavailableReason)
  })

  test('追加事件产生 commit，读回来顺序正确', () => {
    log.append(event(1, 'session.start'))
    log.append(event(2, 'memory.write', { memory_id: 'mem_A' }))
    log.append(event(3, 'memory.write', { memory_id: 'mem_B' }))

    const events = log.read()
    assert.deepEqual(events.map((item) => item.seq), [1, 2, 3])
    assert.equal(log.count(), 3)
  })

  test('head 指向最新 commit', () => {
    log.append(event(1, 'session.start'))
    const second = log.append(event(2, 'memory.write'))
    assert.equal(log.head(), second)
  })

  test('空日志读回空数组（不报错）', () => {
    assert.deepEqual(log.read(), [])
    assert.equal(log.count(), 0)
    assert.equal(log.head(), undefined)
  })

  test('完整性与 fsck', () => {
    log.append(event(1, 'session.start'))
    log.append(event(2, 'memory.write'))
    const result = log.verify()
    assert.equal(result.ok, true, result.detail)
  })

  test('refs 列表能列出分支', () => {
    log.append(event(1, 'session.start'), 'refs/heads/a')
    log.append(event(2, 'memory.write'), 'refs/heads/b')
    const refs = log.listRefs().map((item) => item.ref).sort()
    assert.deepEqual(refs, ['refs/heads/a', 'refs/heads/b'])
  })
})

// ══════════════════════════════════════════════════════════════════
// 内容寻址：同样的事件 ⇒ 同样的 commit
// ══════════════════════════════════════════════════════════════════

describe('内容寻址：相同事件历史产生相同 commit sha', () => {
  test('同一事件单独追加两次，sha 相同（时间与作者被固定）', () => {
    const first = log.append(event(1, 'session.start'), 'refs/heads/x')
    const temp = new SessionLog({ root: join(dir, 'sessions2'), session: 'sess-2' })
    temp.init()
    const second = temp.append(event(1, 'session.start'), 'refs/heads/x')
    assert.equal(first, second, 'the commit must depend only on the event, not on wall-clock time')
  })

  test('事件不同则 sha 不同', () => {
    const a = log.append(event(1, 'session.start'), 'refs/heads/x')
    const b = log.append(event(2, 'session.start'), 'refs/heads/y')
    assert.notEqual(a, b)
  })
})

// ══════════════════════════════════════════════════════════════════
// 分支
// ══════════════════════════════════════════════════════════════════

describe('分支：两条分支是独立 DAG', () => {
  test('不同分支各自累积，互不影响', () => {
    log.append(event(1, 'session.start', { branch: 'a' }), 'refs/heads/a')
    log.append(event(2, 'memory.write', { branch: 'a' }), 'refs/heads/a')
    log.append(event(1, 'session.start', { branch: 'b' }), 'refs/heads/b')

    assert.equal(log.count('refs/heads/a'), 2)
    assert.equal(log.count('refs/heads/b'), 1)
  })

  test('历史相同的两条分支会折叠成同一个 commit（内容寻址的正确行为）', () => {
    // 这不是缺陷：两条分支的事件逐字节相同时，commit 对象也相同。
    // 写在这里是为了防止以后有人往错误方向"修"。
    const a = log.append(event(1, 'session.start'), 'refs/heads/a')
    const b = log.append(event(1, 'session.start'), 'refs/heads/b')
    assert.equal(a, b)
    assert.equal(log.count('refs/heads/a'), 1)
  })
})

// ══════════════════════════════════════════════════════════════════
// 降级：git 不可用时不阻断
// ══════════════════════════════════════════════════════════════════

describe('降级：git 不可用时变成 no-op，不抛错', () => {
  test('git 二进制不存在时 available=false 且有原因', () => {
    // `allowGitFallback: false` 关掉"试探 Windows 默认安装位置"的兜底，
    // 否则 PATH 上找不到时仍会在 C:/Program Files/Git 找到 —— 兜底是对的
    // （真实用户环境里 PATH 未配置很常见），但会掩盖这个测试的意图。
    const broken = new SessionLog({
      root: join(dir, 'broken'),
      session: 'sess-x',
      gitBin: 'definitely-not-a-real-git-binary-xyz',
      allowGitFallback: false,
    })
    broken.init()
    assert.equal(broken.available, false)
    assert.match(broken.unavailableReason ?? '', /not runnable/)
  })

  test('不可用时 append 返回 undefined、read 返回空数组', () => {
    const broken = new SessionLog({
      root: join(dir, 'broken2'),
      session: 'sess-y',
      gitBin: 'definitely-not-a-real-git-binary-xyz',
      allowGitFallback: false,
    })
    broken.init()
    assert.equal(broken.append(event(1, 'session.start')), undefined)
    assert.deepEqual(broken.read(), [])
    assert.equal(broken.count(), 0)
    assert.equal(broken.verify().ok, false)
  })
})
