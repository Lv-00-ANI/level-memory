/**
 * Token 计量三档（P1-1）。
 *
 * ## 这个文件要钉住什么
 *
 * 一份外部调研实测出一个数：本项目的 token 估计是宿主的 **2.60 倍**
 * （中文场景），于是 `maxTokensTotal: 2048` 实际只用了设计意图的 38%。
 *
 * 根因不是"算错了"，而是**口径混用**：
 * - 超窗检查要高估（安全）
 * - 分配预算要高估就是浪费（少注入 2.6 倍）
 *
 * 这些用例钉住三件事：
 * 1. 三档各自的公式与边界
 * 2. **中文场景下新口径确实让预算利用率接近 100%**（这是修它的全部理由）
 * 3. `meter` 档与宿主逐 token 一致（用宿主的 compute 复现）
 *
 * @module test/core/token-meter.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  HOST_CHARS_PER_TOKEN,
  TOKEN_ESTIMATE_MODES,
  createTokenEstimator,
  estimateConservative,
  estimateHostContent,
  estimateWithMeter,
  getTokenEstimator,
  setTokenEstimator,
} from '../../src/core/token-meter.js'
import { estimateTokens, estimateTokensUpperBound } from '../../src/core/budget.js'

// ══════════════════════════════════════════════════════════════════
// 两档纯函数
// ══════════════════════════════════════════════════════════════════

describe('estimateHostContent：宿主密度 ceil(字符/4)', () => {
  test('ASCII 按 4 字符/token', () => {
    assert.equal(estimateHostContent('abcd'), 1)
    assert.equal(estimateHostContent('abcdefgh'), 2)
    assert.equal(estimateHostContent('abcdefghi'), 3) // 向上取整
  })

  test('中文也是 4 字符/token（宿主不区分语言）', () => {
    assert.equal(estimateHostContent('构建构建'), 1) // 4 字
    assert.equal(estimateHostContent('构建构建构建构建'), 2) // 8 字
  })

  test('空文本返回 1（避免零成本条目）', () => {
    assert.equal(estimateHostContent(''), 1)
  })

  test('用码点数而不是 UTF-16 代码单元', () => {
    // emoji 是 astral 平面：`text.length` 会算 2，码点数是 1。
    const emoji = '😀😀😀😀'
    assert.equal(emoji.length, 8, '前置条件：4 个 emoji 的 length 是 8')
    assert.equal(estimateHostContent(emoji), 1, '4 个码点 → 1 token')
  })

  test('常数与宿主源码一致', () => {
    // 抄自 dsh-token-meter/lib/types/estimate.js 的 CHARS_PER_TOKEN = 4
    assert.equal(HOST_CHARS_PER_TOKEN, 4)
  })
})

describe('estimateConservative：上界 ceil(UTF-8 字节/3)', () => {
  test('中文接近 1 字符/token', () => {
    // 中文 UTF-8 每字符 3 字节 → bytes/3 ≈ 字数
    assert.equal(estimateConservative('构建构建'), 4)
  })

  test('ASCII 高估约 1.33 倍', () => {
    // 8 个 ASCII = 8 字节 → ceil(8/3) = 3（宿主是 2）
    assert.equal(estimateConservative('abcdefgh'), 3)
  })

  test('空文本返回 1', () => {
    assert.equal(estimateConservative(''), 1)
  })

  test('**恒不低于宿主密度**（这是它作为上界的定义）', () => {
    const samples = ['', 'a', 'abcd', 'abcdefgh', '中文', '构建一律使用 pnpm', 'a'.repeat(100), '中文'.repeat(50)]
    for (const sample of samples) {
      assert.ok(
        estimateConservative(sample) >= estimateHostContent(sample),
        `保守估计应当 ≥ 宿主密度："${sample.slice(0, 20)}" ` +
          `${estimateConservative(sample)} vs ${estimateHostContent(sample)}`,
      )
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 三档估计器
// ══════════════════════════════════════════════════════════════════

describe('createTokenEstimator：档位选择', () => {
  test('模式是闭集', () => {
    assert.deepEqual([...TOKEN_ESTIMATE_MODES], ['meter', 'host', 'conservative'])
  })

  test('没有 meter 且未指定 fallback → host 档', () => {
    const estimator = createTokenEstimator({})
    assert.equal(estimator.mode, 'host')
  })

  test('显式 fallback=conservative → conservative 档', () => {
    const estimator = createTokenEstimator({ fallback: 'conservative' })
    assert.equal(estimator.mode, 'conservative')
  })

  test('meter 缺 estimateMessage → 不算可用，退回 fallback', () => {
    const estimator = createTokenEstimator({ meter: { measure: () => 1 } })
    assert.equal(estimator.mode, 'host', '只有 measure 的 meter 对逐文本定价没用')
  })

  test('meter 有 estimateMessage → meter 档', () => {
    const estimator = createTokenEstimator({ meter: { estimateMessage: () => 42 } })
    assert.equal(estimator.mode, 'meter')
  })

  test('describe() 报出档位与来源', () => {
    assert.deepEqual(createTokenEstimator({ source: 'unit-test' }).describe(), {
      mode: 'host',
      source: 'unit-test',
      charsPerToken: 4,
    })
    assert.equal(createTokenEstimator({ source: 'x', fallback: 'conservative' }).describe().charsPerToken, null)
    assert.equal(createTokenEstimator({ meter: { estimateMessage: () => 1 } }).describe().charsPerToken, null)
  })
})

describe('meter 档：与宿主的算术一致', () => {
  /**
   * 复刻宿主的 `estimateMessage`（照抄 dsh-token-meter 的算术）。
   *
   * 用它当"假宿主"，验证我们的减法确实把框架开销消掉了。
   *
   * @param {{ role: string, content: { type: string, text: string }[] }} message
   * @returns {number}
   */
  function fakeHostEstimateMessage(message) {
    const CHARS = 4
    const BLOCK = 4
    if (message.role === 'system') {
      if (message.content.length === 0) return 0
      let chars = 0
      for (const block of message.content) chars += block.text.length
      return Math.ceil(chars / CHARS) + 4
    }
    let tokens = 0
    for (const block of message.content) tokens += Math.ceil(block.text.length / CHARS) + BLOCK
    return tokens + 4
  }

  test('内容定价 = 宿主消息定价减去框架开销', () => {
    const meter = { estimateMessage: fakeHostEstimateMessage }
    // 8 个字符：宿主消息 = ceil(8/4)+4+4 = 10；内容 = 2。
    assert.equal(estimateWithMeter(meter, 'abcdefgh'), 2)
    // 12 个字符：ceil(12/4)=3
    assert.equal(estimateWithMeter(meter, 'abcdefghijkl'), 3)
  })

  test('与 host 档在同一输入上给出相同答案（因为宿主的密度就是 4）', () => {
    const meter = { estimateMessage: fakeHostEstimateMessage }
    for (const sample of ['', 'a', 'abcd', 'abcdefghijkl', '构建一律使用 pnpm']) {
      assert.equal(
        estimateWithMeter(meter, sample),
        estimateHostContent(sample),
        `meter 与 host 档应当一致："${sample}"`,
      )
    }
  })

  test('meter 抛错时退回 host 密度，不让注入挂掉', () => {
    const estimator = createTokenEstimator({
      meter: {
        estimateMessage: () => {
          throw new Error('meter exploded')
        },
      },
    })
    assert.equal(estimator.mode, 'meter')
    // 不抛错，退回 host 密度。
    assert.equal(estimator.estimate('abcdefgh'), 2)
  })
})

// ══════════════════════════════════════════════════════════════════
// 全局切换（facade 装配用）
// ══════════════════════════════════════════════════════════════════

describe('setTokenEstimator / estimateTokens：全局档位切换', () => {
  /** @type {() => void} */
  let restore

  beforeEach(() => {
    restore = setTokenEstimator(createTokenEstimator({ source: 'test-baseline' }))
  })

  afterEach(() => {
    restore()
  })

  test('默认是 host 档', () => {
    assert.equal(getTokenEstimator().mode, 'host')
  })

  test('estimateTokens 跟随当前档位', () => {
    const sample = '构建一律使用 pnpm 而不是 npm'
    const hostValue = estimateTokens(sample)
    assert.equal(hostValue, estimateHostContent(sample))

    const undo = setTokenEstimator(createTokenEstimator({ fallback: 'conservative' }))
    try {
      assert.equal(estimateTokens(sample), estimateConservative(sample))
      assert.ok(estimateTokens(sample) > hostValue, '保守档应当更大')
    } finally {
      undo()
    }
  })

  test('estimateTokensUpperBound 不受档位影响，恒为上界', () => {
    const sample = '构建一律使用 pnpm 而不是 npm'
    assert.equal(estimateTokensUpperBound(sample), estimateConservative(sample))
  })

  test('还原函数把档位收回去（不留下悬挂状态）', () => {
    const before = getTokenEstimator()
    const undo = setTokenEstimator(createTokenEstimator({ fallback: 'conservative' }))
    assert.notEqual(getTokenEstimator(), before)
    undo()
    assert.equal(getTokenEstimator(), before)
  })
})

// ══════════════════════════════════════════════════════════════════
// 核心价值：预算利用率
// ══════════════════════════════════════════════════════════════════

describe('修复的实质：中文场景下预算利用率从 38% 到接近 100%', () => {
  test('2048 预算能装下的中文条目数，新口径约为旧口径的 2.6 倍', () => {
    const sample = '构建一律使用 pnpm 而不是 npm'
    const budget = 2048

    const conservative = estimateConservative(sample)
    const host = estimateHostContent(sample)

    const fitConservative = Math.floor(budget / conservative)
    const fitHost = Math.floor(budget / host)

    // 旧口径大约只能装 157 条（157 × 13 = 2041）——设计意图的 38%。
    // 新口径能装 400 条以上。
    assert.ok(fitConservative > 100 && fitConservative < 200, `旧口径装 ${fitConservative} 条`)
    assert.ok(fitHost > fitConservative * 2, `新口径 ${fitHost} 条应当超过旧口径的 2 倍`)

    // 换算成"真实占用的宿主 token"：
    const realTokensOld = fitConservative * host
    const utilization = realTokensOld / budget
    assert.ok(
      utilization < 0.45,
      `旧口径的真实利用率应当低于 45%（实测 38%），实际 ${(utilization * 100).toFixed(0)}%`,
    )
  })

  test('新口径下按预算装满 ≈ 用满预算', () => {
    const sample = '构建一律使用 pnpm 而不是 npm'
    const budget = 2048
    const host = estimateHostContent(sample)
    const fit = Math.floor(budget / host)
    assert.ok(fit * host <= budget, '不能超预算')
    assert.ok(fit * host > budget * 0.95, `按新口径装满后应当贴近预算，实际 ${fit * host}/${budget}`)
  })
})
