/**
 * 门面级的审计分级行为（U-P2-04 的后半段）。
 *
 * `test/host/audit-grading.spec.js` 测的是审计器本身的 fail-closed 语义；
 * 这里测的是**门面有没有正确使用它**：
 *
 * 1. `forget` 审计写不进去时 → 抛错，且记忆**仍然可召回**
 * 2. `purgeDeferred` 审计写不进去时 → 抛错，且候选**仍然在库里**
 *
 * 第 2 条尤其重要：原来的顺序是「先删、后审计」，审计失败时内容已经没了。
 * 现在改成「预读 → 审计 → 删除」，所以这条测试要证明**删之前就失败了**。
 *
 * @module test/host/audit-grading-facade.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import { AuditUnavailableError } from '../../src/host/auditor.js'

/** @type {string} */
let dataDir
/** @type {MemoryFacade | null} */
let facade

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-audit-facade-'))
  facade = null
})

afterEach(() => {
  facade?.stop()
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 启动一个门面。
 *
 * @returns {MemoryFacade}
 */
function startFacade() {
  const instance = new MemoryFacade({ dataDir })
  instance.start()
  assert.ok(instance.memory !== null, 'the facade must open its memory service')
  return instance
}

/**
 * 把门面的审计日志路径变成目录，让后续 `append` 抛 EISDIR。
 *
 * 跨平台可移植的失败注入 —— 比改文件权限可靠（Windows 的权限语义不一样）。
 *
 * @param {MemoryFacade} instance
 */
function breakAudit(instance) {
  const auditor = /** @type {any} */ (instance).auditor
  assert.ok(auditor !== null, 'the facade must have created an auditor')
  rmSync(auditor.logPath, { force: true })
  mkdirSync(auditor.logPath, { recursive: true })
}

/**
 * 写一条记忆（绕过写入闸门，测试只关心审计）。
 *
 * @param {MemoryFacade} instance
 * @param {string} body
 * @returns {string} addr
 */
function writeMemory(instance, body) {
  const memory = /** @type {any} */ (instance.memory)
  const result = memory.store_memory({ body, kind: 'fact', scope: 'global', bypassGate: true })
  assert.notEqual(result.decision, 'DROP', `gate dropped the test memory: ${result.reason}`)
  return String(result.addr)
}

describe('forget：审计失败必须让操作失败', () => {
  test('**审计写不进去时抛 AuditUnavailableError，且记忆仍然可召回**', async () => {
    const instance = startFacade()
    facade = instance
    const memory = /** @type {any} */ (instance.memory)

    const addr = writeMemory(instance, '不要用 npm，一律 pnpm')
    const before = await memory.recall({ query: 'pnpm', scope: 'global', k: 10 })
    assert.ok(before.hits.length > 0, '前置条件：记忆写入后能召回')

    breakAudit(instance)

    // 审计坏了 → forget 必须在**动手之前**拒绝。
    assert.throws(
      () => instance.forget(addr, '用户说这条记错了'),
      (error) => {
        assert.ok(
          error instanceof AuditUnavailableError,
          `expected AuditUnavailableError, got ${error?.constructor?.name}`,
        )
        assert.equal(/** @type {any} */ (error).code, 'E_AUDIT_UNAVAILABLE')
        return true
      },
    )

    // **关键断言**：拒绝之后记忆仍然活着 —— 不能出现"忘了但没留痕"。
    const after = await memory.recall({ query: 'pnpm', scope: 'global', k: 10 })
    assert.ok(
      after.hits.length > 0,
      'a refused forget must leave the memory untouched; otherwise we lost data with no audit trail',
    )
  })

  test('审计正常时 forget 生效，且留下审计', async () => {
    const instance = startFacade()
    facade = instance
    const memory = /** @type {any} */ (instance.memory)

    const addr = writeMemory(instance, '这条要被忘掉')
    const result = instance.forget(addr, '测试用')
    assert.equal(result.forgotten, true)
    assert.equal(result.addr, addr)

    const after = await memory.recall({ query: '要被忘掉', scope: 'global', k: 10 })
    assert.equal(after.hits.length, 0, 'a forgotten memory must leave recall')

    const auditor = /** @type {any} */ (instance).auditor
    assert.equal(auditor.verify().ok, true, 'the audit chain must stay valid')
  })
})

describe('purgeDeferred：必须先审计、后删除', () => {
  /**
   * 往候选表里塞一条"很久以前见过"的候选。
   *
   * @param {MemoryFacade} instance
   * @param {string} addr
   * @param {number} turn
   */
  function seedCandidate(instance, addr, turn) {
    const store = /** @type {any} */ (instance).store
    assert.ok(store !== null)
    store.upsertCandidate({
      addr,
      kind: 'fact',
      body: '很久以前见过的候选',
      scope: 'session',
      scopeKey: 'default',
      confidence: 0.5,
      turn,
      source: {},
    })
  }

  test('**审计写不进去时抛错，且候选仍然在库里**', () => {
    const instance = startFacade()
    facade = instance
    const store = /** @type {any} */ (instance).store

    seedCandidate(instance, 'mem://dsh-plugin/candidate0001', 1)
    const before = store.candidateStats()
    assert.ok(before.pending >= 1, '前置条件：候选已入库')

    breakAudit(instance)

    // 当前轮次远大于 last_turn + ttl，所以它一定过期。
    instance.turn = 100
    assert.throws(
      () => instance.purgeDeferred(30),
      (error) => error instanceof AuditUnavailableError,
      'an irreversible purge must not proceed when its audit cannot be written',
    )

    // **关键断言**：候选还在。
    const after = store.candidateStats()
    assert.equal(
      after.pending,
      before.pending,
      'the purge must not have run: audit comes first, deletion second',
    )
  })

  test('审计正常时 purge 生效并留下审计', () => {
    const instance = startFacade()
    facade = instance
    const store = /** @type {any} */ (instance).store

    seedCandidate(instance, 'mem://dsh-plugin/candidate0002', 1)
    instance.turn = 100

    const purged = instance.purgeDeferred(30)
    assert.equal(purged, 1, 'the expired candidate should be purged')
    assert.equal(store.candidateStats().pending, 0)

    // 审计里有那条记录，且链仍完整。
    const auditor = /** @type {any} */ (instance).auditor
    assert.equal(auditor.verify().ok, true, 'the audit chain must stay valid')
    assert.ok(
      auditor.recent.some((entry) => String(entry).includes('forgetting')),
      `the purge must leave a forgetting record; recent = ${JSON.stringify(auditor.recent)}`,
    )
  })

  test('没有过期候选时不写任何审计（不制造噪声）', () => {
    const instance = startFacade()
    facade = instance
    const auditor = /** @type {any} */ (instance).auditor
    const before = auditor.count

    instance.turn = 1
    assert.equal(instance.purgeDeferred(30), 0)
    assert.equal(auditor.count, before, 'an empty purge must not append anything')
  })
})
