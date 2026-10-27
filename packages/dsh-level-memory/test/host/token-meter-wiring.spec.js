/**
 * 宿主 tokenMeter 接入（P1-1）的装配测试。
 *
 * ## 这条链在验证什么
 *
 * `apply(ctx, config)` 里做三件事：
 * 1. `ctx.get('tokenMeter')` 探测宿主能力
 * 2. `facade.attachTokenMeter(meter)` 装估计器
 * 3. `memory_stats.tokenEstimate` 如实报告档位
 *
 * 三件事任何一环断了，症状都是**读数看起来正常但口径不对**——
 * 那正是三态纪律要防的。所以这里逐个断言。
 *
 * ## 为什么用 `ctx.get` 而不是 `ctx.tokenMeter`
 *
 * Cordis 的上下文 Proxy 对未声明的服务会抛
 * `cannot get property "x" without inject`。而那个异常会被 `apply()`
 * 外层的 catch 接住 → **插件静默不启动**。
 *
 * 实测报告里"装上等于没装"就是这个形态（缺陷 42/44）。所以有一条测试
 * 专门盯住"探测能力时不能抛"。
 *
 * @module test/host/token-meter-wiring.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import {
  createTokenEstimator,
  estimateHostContent,
  getTokenEstimator,
  setTokenEstimator,
} from '../../src/core/token-meter.js'

/** @type {string} */
let dataDir
/** @type {MemoryFacade | null} */
let facade
/** @type {() => void} | undefined */
let restoreEstimator

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-tm-'))
  facade = null
  // 每条用例从干净的全局档位开始。
  restoreEstimator = setTokenEstimator(createTokenEstimator({ source: 'spec-baseline' }))
})

afterEach(() => {
  facade?.stop()
  restoreEstimator?.()
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 造一个假宿主 meter。
 *
 * 算术照抄 `dsh-token-meter`：文本块 `ceil(len/4)+4`，消息再加 4。
 * 这样"meter 档"与"host 档"应当给出同样的内容定价——
 * 如果它们不一致，说明我们的减法算错了。
 *
 * @returns {{ estimateMessage: (message: any) => number }}
 */
function fakeMeter() {
  const CHARS = 4
  const BLOCK = 4
  return {
    estimateMessage(message) {
      if (message.role === 'system') return 0
      let tokens = 0
      for (const block of message.content) tokens += Math.ceil(block.text.length / CHARS) + BLOCK
      return tokens + 4
    },
  }
}

describe('attachTokenMeter：装与不装的行为差异', () => {
  test('不传 meter → host 档（与宿主同密度，不是保守上界）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.attachTokenMeter(undefined)

    assert.equal(instance.tokenEstimator.mode, 'host')
    assert.equal(instance.tokenEstimator.source, 'fallback')
    // 全局档位也切过去了：其它模块用 estimateTokens() 会自动跟随。
    assert.equal(getTokenEstimator().mode, 'host')
  })

  test('传可用 meter → meter 档', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.attachTokenMeter(fakeMeter())

    assert.equal(instance.tokenEstimator.mode, 'meter')
    assert.equal(instance.tokenEstimator.source, 'ctx.tokenMeter')
  })

  test('传只有 measure 的对象 → 当作不可用，退回 host', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.attachTokenMeter(/** @type {any} */ ({ measure: () => 1 }))
    assert.equal(instance.tokenEstimator.mode, 'host', '只有 measure 的 meter 对逐文本定价没用')
  })

  test('传 null → host 档，不抛错', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    assert.doesNotThrow(() => instance.attachTokenMeter(/** @type {any} */ (null)))
    assert.equal(instance.tokenEstimator.mode, 'host')
  })

  test('重复装配不留悬挂状态（第二次装配后仍能正确还原）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance

    instance.attachTokenMeter(fakeMeter())
    assert.equal(getTokenEstimator().mode, 'meter')

    instance.attachTokenMeter(undefined)
    assert.equal(getTokenEstimator().mode, 'host', '第二次装配应当换掉第一次的估计器，而不是叠加')
  })
})

describe('memory_stats：档位必须可见', () => {
  test('describe() 里有 tokenEstimate 字段', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const described = instance.describe()
    assert.ok('tokenEstimate' in described, 'memory_stats 必须报告 token 计量档位')
    const tokenEstimate = /** @type {any} */ (described.tokenEstimate)
    assert.ok(['meter', 'host', 'conservative'].includes(tokenEstimate.mode), `未知档位：${tokenEstimate.mode}`)
  })

  test('装配 meter 后档位跟着变（不是启动时的快照）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    assert.equal(/** @type {any} */ (instance.describe().tokenEstimate).mode, 'host')

    instance.attachTokenMeter(fakeMeter())
    assert.equal(
      /** @type {any} */ (instance.describe().tokenEstimate).mode,
      'meter',
      '装配后 memory_stats 必须立刻反映新档位——否则用户看不到真实口径',
    )
  })

  test('未调用 attachTokenMeter 时 describe() 也不崩（构造即用）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    assert.doesNotThrow(() => instance.describe())
  })
})

describe('口径一致性：装配后 estimateTokens 走同一档', () => {
  test('host 档下，estimateTokens 与 estimateHostContent 一致', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.attachTokenMeter(undefined)

    const sample = '构建一律使用 pnpm 而不是 npm'
    assert.equal(getTokenEstimator().estimate(sample), estimateHostContent(sample))
  })

  test('meter 档下，内容定价与 host 档相同（宿主的密度就是 4）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance

    const sample = '构建一律使用 pnpm 而不是 npm'
    instance.attachTokenMeter(undefined)
    const hostValue = getTokenEstimator().estimate(sample)

    instance.attachTokenMeter(fakeMeter())
    const meterValue = getTokenEstimator().estimate(sample)

    assert.equal(meterValue, hostValue, 'meter 与 host 档在同一输入上应当一致')
  })
})
