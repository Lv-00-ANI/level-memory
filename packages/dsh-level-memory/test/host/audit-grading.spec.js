/**
 * 审计强度随可逆性分级（U-P2-04）。
 *
 * ## 判据不是"重不重要"，是"出错后能不能重来"
 *
 * | 操作 | 可逆性 | 审计失败时 |
 * |---|---|---|
 * | 注入、召回、写决策 | 可逆（下一轮重来） | fail-open，记 `lastError` |
 * | `forget` / `purge` / `supersede` | **不可逆** | fail-closed，抛错且**什么都不做** |
 *
 * 原来所有审计都是 fail-open。那条理由对注入成立（每轮都在发，一条日志写不
 * 进去不该打断对话），但对不可逆操作**反向**：`forget` 之后正文还在但模型
 * 再也想不起来，事后唯一能回答"当时为什么忘掉它"的就是这条审计。
 * 审计丢了，操作就没有解释链了。
 *
 * ## 顺带修掉的顺序错误
 *
 * `purgeDeferred` 原来是「先删、后审计」。审计写不进去时内容已经没了，
 * 且没有任何痕迹。现在改成「预读 → 写审计（required）→ 真的删」。
 *
 * 代价是多一次 SELECT；换来的是"要么两者都发生，要么都不发生"。
 *
 * @module test/host/audit-grading.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Auditor, AuditUnavailableError } from '../../src/host/auditor.js'

/** @type {string} */
let dir

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-audit-'))
})

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 上句柄可能还没释放。
  }
})

/**
 * 造一个**写不进去**的审计器。
 *
 * 手法：把 `audit.log.jsonl` 这个位置先建成一个**目录**。
 * `appendFileSync` 对目录会抛 EISDIR —— 这是跨平台可移植的失败注入，
 * 比改文件权限可靠（Windows 的权限语义不一样）。
 *
 * @returns {Auditor}
 */
function makeBrokenAuditor() {
  const brokenDir = join(dir, 'broken')
  mkdirSync(brokenDir, { recursive: true })
  const auditor = new Auditor({ dir: brokenDir })
  // 在 init 之后、append 之前把日志路径变成目录。
  auditor.init()
  mkdirSync(auditor.logPath, { recursive: true })
  return auditor
}

// ══════════════════════════════════════════════════════════════════
// 默认 fail-open
// ══════════════════════════════════════════════════════════════════

describe('默认路径：fail-open（可逆操作用）', () => {
  test('正常写入返回三元组', () => {
    const auditor = new Auditor({ dir: join(dir, 'ok') })
    auditor.init()
    const result = auditor.append('injection', { turn: 1 })
    assert.ok(result !== null)
    assert.equal(result.seq, 1)
    assert.equal(typeof result.logHash, 'string')
    assert.equal(typeof result.auditHash, 'string')
  })

  test('写盘失败时**不抛错**，返回 null 并记 lastError', () => {
    const auditor = makeBrokenAuditor()
    const result = auditor.append('injection', { turn: 1 })
    assert.equal(result, null, 'reversible operations must not be blocked by an audit failure')
    assert.equal(typeof auditor.lastError, 'string')
    assert.ok(auditor.lastError.length > 0)
  })

  test('审计被关掉时返回 null（不是抛错）', () => {
    const auditor = new Auditor({ dir: join(dir, 'off'), enabled: false })
    assert.equal(auditor.append('injection', {}), null)
  })
})

// ══════════════════════════════════════════════════════════════════
// required：fail-closed（不可逆操作用）
// ══════════════════════════════════════════════════════════════════

describe('required 路径：fail-closed（forget / purge / supersede 用）', () => {
  test('正常写入仍然成功（required 不改变成功路径）', () => {
    const auditor = new Auditor({ dir: join(dir, 'ok2') })
    auditor.init()
    const result = auditor.append('forgetting', { decision: 'FORGET' }, { required: true })
    assert.ok(result !== null)
    assert.equal(result.seq, 1)
  })

  test('**写盘失败时抛 AuditUnavailableError**', () => {
    const auditor = makeBrokenAuditor()
    assert.throws(
      () => auditor.append('forgetting', { decision: 'FORGET' }, { required: true }),
      (error) => {
        assert.ok(error instanceof AuditUnavailableError, 'must be the dedicated error class')
        assert.equal(/** @type {any} */ (error).code, 'E_AUDIT_UNAVAILABLE')
        assert.equal(/** @type {any} */ (error).kind, 'forgetting')
        assert.match(/** @type {any} */ (error).message, /refusing to perform an irreversible operation/)
        return true
      },
    )
  })

  test('**审计被关掉时也抛错**（"没开审计"≠"可以不留痕地做不可逆操作"）', () => {
    const auditor = new Auditor({ dir: join(dir, 'off2'), enabled: false })
    assert.throws(
      () => auditor.append('forgetting', {}, { required: true }),
      (error) => error instanceof AuditUnavailableError && /disabled/.test(error.message),
    )
  })

  test('抛错后链状态没有被推进（不留下半条记录）', () => {
    const auditor = makeBrokenAuditor()
    const before = auditor.count
    assert.throws(() => auditor.append('forgetting', {}, { required: true }))
    assert.equal(auditor.count, before, 'a failed required append must not advance the chain')
  })
})

// ══════════════════════════════════════════════════════════════════
// 审计内容：forget 必须说清"为什么"
// ══════════════════════════════════════════════════════════════════

describe('forget 的审计必须能重建因果', () => {
  test('记录里带 addr、reason、decision', () => {
    const auditor = new Auditor({ dir: join(dir, 'content') })
    auditor.init()
    auditor.append(
      'forgetting',
      { turn: 7, decision: 'FORGET', reason: '用户说这条记错了', addr: 'mem://dsh-plugin/abc' },
      { required: true },
    )

    const lines = readFileSync(join(dir, 'content', 'audit.log.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    const record = JSON.parse(lines[0])
    assert.equal(record.kind, 'forgetting')
    assert.equal(record.detail.addr, 'mem://dsh-plugin/abc')
    assert.equal(record.detail.reason, '用户说这条记错了')
    assert.equal(record.detail.decision, 'FORGET')
    // 双哈希链仍完整。
    assert.equal(auditor.verify().ok, true)
  })
})
