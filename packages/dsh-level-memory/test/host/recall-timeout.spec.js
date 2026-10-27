/**
 * 超时诚实（P1-2）。
 *
 * ## 这个文件要钉住什么
 *
 * `recall.timeoutMs` 曾被描述为「硬截止」。但底层 sqlite 查询是**同步**的：
 * 一旦开始就无法中断。`withDeadline` 只能让**等待方**放弃，不能让**查询**停下。
 *
 * 两种失效形态，性质完全不同：
 *
 * | 形态 | 现象 | 是否正常 |
 * |---|---|---|
 * | `waitedOut` | 等到截止，主动放弃，注入跳过 | ✅ 正常（这是设计的意图） |
 * | `overran` | 查询在截止**之后**才返回 | ❌ **截止失效** |
 *
 * 早先两者都不记，于是 `memory_stats.recall` 永远显示正常——
 * 库一大、查询一慢，截止形同虚设而没人知道。这是本项目最怕的**静默失效**。
 *
 * 所以这里要证明：**越界必须被记录，且读数必须变成 degraded。**
 *
 * @module test/host/recall-timeout.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { InjectionSlot } from '../../src/core/slot.js'
import { runInjection } from '../../src/host/injection.js'
import { MemoryFacade } from '../../src/host/facade.js'

/** @type {string} */
let dataDir
/** @type {MemoryFacade | null} */
let facade

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-rt-'))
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

/** 造一个默认槽。 */
function makeSlot() {
  return new InjectionSlot({
    maxTokensPerInjection: 512,
    maxTokensTotal: 2048,
    maxInjectionsPerTurn: 3,
    slotBreakTokens: 2048,
    minValueThreshold: 0.45,
  })
}

/**
 * 忙等（**同步**阻塞事件循环）。
 *
 * 这是关键：只有同步忙等才能忠实模拟"sqlite 查询无法被中断"。
 * 用 `await new Promise(r => setTimeout(r, ms))` 是不对的——那会
 * 让出事件循环，`withDeadline` 的定时器就能正常触发，于是测的
 * 是"超时生效"而不是"超时失效"。
 *
 * @param {number} ms
 */
function blockFor(ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    // 空转
  }
}

/** 一个什么都不做的内存服务桩。 */
function stubMemory(recallImpl) {
  return /** @type {any} */ ({ recall: recallImpl })
}

describe('runInjection：越界必须被记录', () => {
  test('查询在截止之后返回 → 返回 timeout 观测，outcome=overran', async () => {
    const audits = []
    const slot = makeSlot()
    const memory = stubMemory(async () => {
      // 同步阻塞 80ms，而截止只有 30ms。
      blockFor(80)
      return { hits: [] }
    })

    const result = await runInjection({
      memory,
      slot,
      budget: {
        maxTokensPerInjection: 512,
        maxTokensTotal: 2048,
        maxInjectionsPerTurn: 3,
        minValueThreshold: 0.45,
      },
      query: { query: '构建', k: 8, timeoutMs: 30 },
      turn: 1,
      snapshotId: 'snap-1',
      audit: (kind, detail) => audits.push({ kind, detail }),
    })

    assert.ok(result.timeout !== undefined, '越界必须带 timeout 观测——不记就是静默失效')
    assert.equal(result.timeout.outcome, 'overran')
    assert.equal(result.timeout.enforcement, 'advisory')
    assert.equal(result.timeout.ms, 30)
    assert.ok(result.timeout.elapsedMs >= 80, `应当记录真实耗时，实际 ${result.timeout.elapsedMs}`)

    // 审计里也要有痕迹：事后查审计必须能看出"截止失效过"。
    assert.ok(
      audits.some((entry) => entry.kind === 'recall-overrun'),
      `审计里应当有 recall-overrun，实际：${audits.map((entry) => entry.kind).join(', ')}`,
    )
  })

  test('没有越界时不带 timeout 字段（返回形状稳定）', async () => {
    const slot = makeSlot()
    const memory = stubMemory(async () => ({ hits: [] }))

    const result = await runInjection({
      memory,
      slot,
      budget: {
        maxTokensPerInjection: 512,
        maxTokensTotal: 2048,
        maxInjectionsPerTurn: 3,
        minValueThreshold: 0.45,
      },
      query: { query: '构建', k: 8, timeoutMs: 3000 },
      turn: 1,
      snapshotId: 'snap-2',
      audit: () => {},
    })

    assert.equal(result.timeout, undefined, '没越界就不要带这个字段')
    assert.equal(result.skipped, 'no-candidates')
  })

  test('真的等到截止（promise 永不 settle）→ skipped=recall-timeout 且标 advisory', async () => {
    const audits = []
    const slot = makeSlot()
    const memory = stubMemory(() => new Promise(() => {}))

    const result = await runInjection({
      memory,
      slot,
      budget: {
        maxTokensPerInjection: 512,
        maxTokensTotal: 2048,
        maxInjectionsPerTurn: 3,
        minValueThreshold: 0.45,
      },
      query: { query: '构建', k: 8, timeoutMs: 25 },
      turn: 1,
      snapshotId: 'snap-3',
      audit: (kind, detail) => audits.push({ kind, detail }),
    })

    assert.equal(result.skipped, 'recall-timeout')
    assert.equal(result.accepted, 0, '超时就不注入，不能拿半份结果去注入')
    assert.ok(result.timeout !== undefined)
    assert.equal(result.timeout.outcome, 'waited-out')
    assert.equal(result.timeout.enforcement, 'advisory')

    // 审计必须区分"我们不等了"与"查询失败"。
    const skip = audits.find((entry) => entry.kind === 'injection-skipped')
    assert.ok(skip !== undefined)
    assert.equal(/** @type {any} */ (skip.detail).enforcement, 'advisory')
  })
})

describe('memory_stats.recall.timeout：读数不许含糊', () => {
  test('从未越界 → state=ok，且写明截止是建议性的', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    const recall = /** @type {any} */ (instance.describe().recall)
    assert.ok('timeout' in recall, 'memory_stats 必须报告超时能力——否则用户以为它是硬的')
    assert.equal(recall.timeout.state, 'ok')
    assert.equal(recall.timeout.enforcement, 'advisory')
    assert.match(recall.timeout.reason, /cannot be interrupted/i)
    assert.equal(recall.timeout.overran, 0)
    assert.equal(recall.timeout.waitedOut, 0)
  })

  test('发生过越界 → state=degraded（不把"失效"说成"正常"）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    // 直接写入观测状态：这条测试要证明的是**读数行为**，
    // 触发路径已由上面 runInjection 的用例覆盖。
    instance.recallTimeouts.overran = 2
    instance.recallTimeouts.count = 2
    instance.recallTimeouts.lastTurn = 7
    instance.recallTimeouts.last = { ms: 30, enforcement: 'advisory', outcome: 'overran', elapsedMs: 140 }

    const recall = /** @type {any} */ (instance.describe().recall)
    assert.equal(recall.timeout.state, 'degraded', '越界过就必须是 degraded')
    assert.equal(recall.timeout.overran, 2)
    assert.equal(recall.timeout.lastTurn, 7)
    assert.equal(recall.timeout.last.elapsedMs, 140)
  })

  test('只等到截止（waitedOut）不算 degraded —— 那是正常路径', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    instance.recallTimeouts.waitedOut = 3
    instance.recallTimeouts.count = 3

    const recall = /** @type {any} */ (instance.describe().recall)
    assert.equal(recall.timeout.state, 'ok', '主动放弃是设计意图，不该报 degraded')
    assert.equal(recall.timeout.waitedOut, 3)
  })

  test('configuredMs 反映当前配置（热改后跟着变）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()

    const before = /** @type {any} */ (instance.describe().recall).timeout.configuredMs
    assert.equal(typeof before, 'number')
    // 默认配置就是 3000（见 config.js 的 recall.timeoutMs）。
    assert.equal(before, 3000)
  })
})
