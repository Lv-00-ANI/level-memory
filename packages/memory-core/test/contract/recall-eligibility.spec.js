/**
 * 检索资格层的可观测性（U-P2-09）。
 *
 * ## 缺口是什么
 *
 * 资格（`status` / `scope` / `sensitive`）靠 SQL 的 `WHERE` 结构性保证 ——
 * 不合格的行**根本进不了候选集**。正确，但**不可见**。
 *
 * 于是排障时最常撞上的困惑没有答案：
 *
 * > 「我明明记过这件事，为什么搜不到？」
 *
 * 是排名太靠后，还是资格把它挡在外面了？两者该查的地方完全不同
 * （前者调 `k` / 改措辞，后者查作用域与敏感标记）。而原来的读数一个字都没有。
 *
 * ## 设计成按需
 *
 * `recall({ diagnostics: true })` 才多跑一条聚合查询。默认路径的行数与开销
 * **完全不变** —— 为了一个平时不看的读数给每次召回加一次全匹配扫描不划算。
 *
 * @module test/contract/recall-eligibility.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-elig-'))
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
 * 写一条记忆。
 *
 * @param {string} body
 * @param {object} [extra]
 * @returns {string}
 */
function write(body, extra = {}) {
  const result = service.write({ body, kind: 'fact', scope: 'global', bypassGate: true, ...extra })
  return result.memory_id
}

/**
 * 带回诊断地召回。
 *
 * @param {string} query
 * @param {object} [extra]
 * @returns {any}
 */
function recallWithDiagnostics(query, extra = {}) {
  return service.recall({
    query,
    scopes: [{ scope: 'global', scope_key: '' }],
    k: 8,
    diagnostics: true,
    ...extra,
  })
}

describe('默认路径不受影响', () => {
  test('不传 diagnostics 时不返回 eligibility', () => {
    write('构建工具用 pnpm')
    const result = service.recall({ query: '构建工具', scopes: [{ scope: 'global', scope_key: '' }], k: 8 })
    assert.equal('eligibility' in result, false, 'diagnostics must be opt-in, not default')
  })

  test('传了才返回', () => {
    write('构建工具用 pnpm')
    const result = recallWithDiagnostics('构建工具')
    assert.equal(typeof result.eligibility, 'object')
    assert.equal(typeof result.eligibility.matched, 'number')
  })
})

describe('能回答「为什么搜不到」', () => {
  test('全部合格时 matched === eligible === returned', () => {
    write('构建工具用 pnpm')
    write('构建工具用 npm')
    const result = recallWithDiagnostics('构建工具')
    const eligibility = result.eligibility
    assert.equal(eligibility.matched, 2)
    assert.equal(eligibility.eligible, 2)
    assert.equal(eligibility.returned, 2)
    assert.equal(eligibility.excluded, 0)
  })

  test('敏感记忆被挡掉，且**看得出来**是敏感挡的', () => {
    write('构建工具用 pnpm')
    write('构建工具的密钥放在环境变量里', { sensitive: true })

    const result = recallWithDiagnostics('构建工具')
    const eligibility = result.eligibility
    assert.equal(eligibility.matched, 2, 'both should match the words')
    assert.equal(eligibility.eligible, 1, 'only the non-sensitive one is eligible')
    assert.equal(eligibility.sensitive, 1, 'the reason must be visible')
    assert.equal(eligibility.excluded, 1)
    assert.equal(eligibility.returned, 1)
  })

  test('超出作用域被挡掉，且看得出来是作用域挡的', () => {
    write('构建工具用 pnpm', { scope: 'global' })
    write('构建工具用 bun', { scope: 'session', scope_key: 'sess_other' })

    const result = recallWithDiagnostics('构建工具')
    const eligibility = result.eligibility
    assert.equal(eligibility.matched, 2)
    assert.equal(eligibility.out_of_scope, 1)
    assert.equal(eligibility.eligible, 1)
  })

  test('状态过滤发生在**索引维护时**，所以诊断里没有 `inactive` 这一类', () => {
    const live = write('构建工具用 pnpm')
    const dead = write('构建工具用 yarn')

    // 把一条标成 superseded。注意 `upsert(..., 0)` 会连带删掉它的 FTS 条目 ——
    // 这正是生产路径的行为（supersede / forget 都把失效行移出 FTS）。
    const row = /** @type {any} */ (service.index.get(dead))
    service.index.upsert({ ...row, status: 'superseded' }, 0)

    const result = recallWithDiagnostics('构建工具')
    const eligibility = result.eligibility

    // 失效记忆**根本不在 FTS 里** —— 它不是"被排除"，是"不存在"。
    // 所以这里刻意不报 `inactive`：那个字段结构上永远为 0，报它比不报更误导。
    assert.equal('inactive' in eligibility, false, 'no dead field: status is enforced at index maintenance')
    assert.equal(eligibility.matched, 1, 'the superseded row is not counted at all')

    assert.ok(result.candidates.some((candidate) => candidate.memory_id === live))
    assert.equal(result.candidates.some((candidate) => candidate.memory_id === dead), false)
  })

  test('`forget()` 之后连"被排除"都不算 —— 它不在索引里了', () => {
    write('构建工具用 pnpm')
    const gone = write('构建工具用 yarn')
    service.forget(gone, { reason: 'test' })

    const result = recallWithDiagnostics('构建工具')
    // 只剩那条活的，`matched` 里根本没有忘掉的那条。
    assert.equal(result.eligibility.matched, 1)
    assert.equal('inactive' in result.eligibility, false, 'there is no inactive counter at all')
  })

  test('三项都是 0 但差额仍在 → 差额来自排序与 k（该调 k，不是查资格）', () => {
    for (let index = 0; index < 5; index += 1) write(`构建工具的候选第${index}号`)
    const result = recallWithDiagnostics('构建工具', { k: 2 })
    const eligibility = result.eligibility
    assert.equal(eligibility.eligible, 5)
    assert.equal(eligibility.returned, 2)
    assert.equal(eligibility.out_of_scope, 0)
    assert.equal(eligibility.sensitive, 0)
    assert.equal('inactive' in eligibility, false)
    // 这正是"资格没问题，是 k 太小"的形状。
    assert.equal(eligibility.eligible - eligibility.returned, 3)
  })

  test('三类可以重叠（同一条被多个理由挡住）—— 不做假的不重叠分解', () => {
    write('构建工具正常')
    write('构建工具又敏感又是别的会话的', { sensitive: true, scope: 'session', scope_key: 'sess_x' })

    const result = recallWithDiagnostics('构建工具')
    const eligibility = result.eligibility
    assert.equal(eligibility.matched, 2)
    // 同一条同时被 sensitive 与 out_of_scope 计数。
    assert.equal(eligibility.sensitive, 1)
    assert.equal(eligibility.out_of_scope, 1)
    assert.equal(eligibility.excluded, 1)
    // 所以两项之和 > excluded：这是刻意的诚实，不是 bug。
    assert.ok(eligibility.sensitive + eligibility.out_of_scope > eligibility.excluded)
  })

  test('没有词面命中时诊断不炸', () => {
    write('完全无关的内容')
    const result = recallWithDiagnostics('zzz-不存在的词-zzz')
    assert.equal(result.eligibility.matched, 0)
    assert.equal(result.eligibility.returned, 0)
  })
})
