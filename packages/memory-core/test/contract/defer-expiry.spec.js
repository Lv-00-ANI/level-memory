/**
 * 观察期候选的过期清理（U-CAP-04）。
 *
 * ## 补的是什么
 *
 * `write()` 在置信度不足时把内容放进**观察期**（`memory_candidate`），
 * 不落 markdown，等它复现时转正。核心库里原本有 `purgeExpiredCandidates`，
 * 但**服务层从不调用** —— 于是 `next` 后端的候选永不清理。
 *
 * 更糟的是唯一那处调用是错的：转正一条候选之后调的是
 * `purgeExpiredCandidates(Number.MAX_SAFE_INTEGER)`，那会删掉**全部**候选。
 * 转正 A 的同时把还在观察期的 B、C、D 一起抹了，而它们要重新观察两轮
 * 才能再进候选 —— 用户完全不知道。
 *
 * ## 这里钉住三件事
 *
 * | 判据 | 为什么重要 |
 * |---|---|
 * | 过期候选被清理，且**先审计后删** | 直接 DELETE 会让内容无声消失，事后无法回答"那条为什么没转正" |
 * | 转正只删**那一条** | 否则并发观察项会被互相踩掉（静默） |
 * | 读数区分"当前"与"累计" | 只看 `total` 会以为观察期在正常工作，而它可能一直在烂 |
 *
 * @module test/contract/defer-expiry.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import { GATE_CODES } from '../../src/contract/errors.js'
import { DEFAULT_DEFER_TTL_TURNS } from '../../src/gate/write.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-defer-'))
  service = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
})

afterEach(() => {
  try {
    service.close?.()
  } catch {
    // ignore
  }
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 写一条"置信度不足"的记忆 —— 它会进观察期而不是落盘。
 *
 * @param {string} body
 * @param {number} turn
 * @returns {{ action: string, code: string }}
 */
function deferOne(body, turn) {
  const result = service.write(
    { body, kind: 'fact', confidence: 0.3, scope: 'global' },
    { turn },
  )
  return { action: result.decision.action, code: String(result.decision.code) }
}

describe('观察期候选：确实进得去', () => {
  test('低置信度内容进观察期，不落 markdown', () => {
    const decision = deferOne('这条内容置信度不足，先观察', 1)
    assert.equal(decision.action, 'defer')
    assert.equal(decision.code, GATE_CODES.DEFERRED_LOW_CONFIDENCE)

    assert.equal(service.index.candidateStats().total, 1)
    // 而且没有产生记忆行 —— 观察期候选**不落 markdown**，这是它的定义。
    assert.equal(service.index.stats().total, 0, 'a deferred candidate must not create a memory row')
  })
})

describe('过期清理', () => {
  test('超过 TTL 之后，下一次写入会把它清掉', () => {
    deferOne('会被清理掉的观察项', 1)
    assert.equal(service.index.candidateStats().total, 1)

    // 什么都不做，只在很久以后的另一轮写一条正常记忆。
    const later = DEFAULT_DEFER_TTL_TURNS + 10
    service.write({ body: '正常写入触发清理', kind: 'fact', scope: 'global', bypassGate: true }, { turn: later })

    assert.equal(service.index.candidateStats().total, 0, 'the expired candidate must be purged')
    assert.equal(/** @type {any} */ (service.stats()).candidates.deferExpired, 1)
  })

  test('**清理之前先写审计**（否则内容无声消失）', () => {
    deferOne('要留下下场的观察项', 1)
    const later = DEFAULT_DEFER_TTL_TURNS + 10
    service.write({ body: '触发清理', kind: 'fact', scope: 'global', bypassGate: true }, { turn: later })

    // `stats().gate` 记的是**动作**（accept/merge/defer/drop）的次数，
    // 不是按码分的。要看"哪一条为什么被丢"，得读审计。
    const drops = service
      .auditTail()
      .filter((record) => /** @type {any} */ (record).code === GATE_CODES.DROPPED_DEFER_EXPIRED)
    assert.equal(
      drops.length,
      1,
      `expected one ${GATE_CODES.DROPPED_DEFER_EXPIRED} audit record, got ${drops.length}`,
    )
  })

  test('审计记录里带内容摘要（能认出是哪条）', () => {
    deferOne('审计里应当能看到这段话的开头', 1)
    const later = DEFAULT_DEFER_TTL_TURNS + 10
    service.write({ body: '触发清理', kind: 'fact', scope: 'global', bypassGate: true }, { turn: later })

    const records = service
      .auditTail()
      .filter((record) => /** @type {any} */ (record).code === GATE_CODES.DROPPED_DEFER_EXPIRED)
    assert.equal(records.length, 1)
    const record = /** @type {any} */ (records[0])
    assert.match(String(record.excerpt), /这段话的开头/)
    assert.equal(record.action, 'drop')
    assert.equal(typeof record.sightings, 'number')
    assert.equal(typeof record.expires_turn, 'number')
  })

  test('没到期的候选不会被清掉', () => {
    deferOne('还没到期', 1)
    service.write({ body: '正常写入', kind: 'fact', scope: 'global', bypassGate: true }, { turn: 2 })
    assert.equal(service.index.candidateStats().total, 1, 'a candidate inside its window must survive')
    assert.equal(/** @type {any} */ (service.stats()).candidates.deferExpired, 0)
  })

  test('清理是幂等的（同一轮写两次不会重复计数）', () => {
    deferOne('清理一次就够', 1)
    const later = DEFAULT_DEFER_TTL_TURNS + 10
    service.write({ body: '第一次触发', kind: 'fact', scope: 'global', bypassGate: true }, { turn: later })
    service.write({ body: '第二次触发', kind: 'fact', scope: 'global', bypassGate: true }, { turn: later + 1 })
    assert.equal(/** @type {any} */ (service.stats()).candidates.deferExpired, 1)
  })
})

describe('转正：只删那一条（修掉清空全部候选的 bug）', () => {
  test('转正 A 不会连带抹掉同时观察的 B', () => {
    // 三条同时进观察期。
    assert.equal(deferOne('观察项甲：构建用 pnpm', 1).action, 'defer')
    assert.equal(deferOne('观察项乙：测试用 node:test', 1).action, 'defer')
    assert.equal(deferOne('观察项丙：日志用 git', 1).action, 'defer')
    assert.equal(service.index.candidateStats().total, 3)

    // 让"甲"复现一次（sightings 达到转正条件），并且这次给足置信度。
    const promoted = service.write(
      { body: '观察项甲：构建用 pnpm', kind: 'fact', confidence: 0.9, scope: 'global' },
      { turn: 2 },
    )
    assert.equal(promoted.decision.action, 'accept', `expected accept, got ${promoted.decision.action}`)
    assert.equal(typeof promoted.memory_id, 'string')

    // 甲被清掉，乙丙还在。
    const remaining = service.index.candidateStats().total
    assert.equal(
      remaining,
      2,
      `promoting one candidate must not wipe the others; ${remaining} left (expected 2)`,
    )
    // 还能查到两条候选（乙丙都还在观察期）。
    const survivors = service.index.expiredCandidates(Number.MAX_SAFE_INTEGER)
    assert.equal(survivors.length, 2, `expected 2 survivors, got ${survivors.length}`)
    // 而且甲的正文不在幸存者里。
    assert.equal(
      survivors.some((row) => String(row.body).includes('观察项甲')),
      false,
      'the promoted candidate itself must be gone',
    )
  })
})

describe('读数：当前 vs 累计', () => {
  test('candidates.total 与 deferExpired 是两件事', () => {
    deferOne('会被烂掉的一条', 1)
    deferOne('不会被烂掉的一条', 1)
    assert.equal(/** @type {any} */ (service.stats()).candidates.total, 2)
    assert.equal(/** @type {any} */ (service.stats()).candidates.deferExpired, 0)

    const later = DEFAULT_DEFER_TTL_TURNS + 5
    service.write({ body: '触发清理', kind: 'fact', scope: 'global', bypassGate: true }, { turn: later })

    const stats = /** @type {any} */ (service.stats())
    assert.equal(stats.candidates.total, 0, 'both expired and were purged')
    assert.equal(stats.candidates.deferExpired, 2, 'the cumulative counter remembers them')
  })
})
