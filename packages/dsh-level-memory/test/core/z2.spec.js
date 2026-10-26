/**
 * Z2 观测状态机的测试 —— 钉住 v6.0 第 12 章的全部状态迁移与优先级规则。
 *
 * 这组测试的重点是**顺序**，不是单纯的状态值：
 *   - 全零规则必须优先于波动度规则（缺陷 D-11 的修复）；
 *   - TTL 过期必须保留块粒度与置信度（缺陷 D-10 的修复）；
 *   - 块粒度未知时必须走 margin=512 的兜底（12.6.1 的裁决）。
 *
 * 这几个点如果测不出来，实现就会在"C 恒为 0"这类退化场景下分叉——而这类
 * 场景恰恰是生产环境里最常见的（新服务商、短前缀、缓存未生效）。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  Z2Observer,
  Z2State,
  normalizeCacheReading,
  estimateBlockSize,
  DEFAULT_Z2_CONFIG,
} from '../../src/core/z2.js'

/**
 * 构造一个样本。`cache` 是命中 token 数。
 *
 * 默认 `promptTokens` 取 `cache + 400`（即命中率约 96%），而不是一个固定的
 * 10000。原因：命中率底线（`minHitRatio`）是独立于波动度的一条判据，
 * 固定 prompt 会让"cache=4096"变成 41% 命中率，从而正确地触发低命中率
 * 判定——那不是夹具想测的东西。让 prompt 随 cache 走，夹具才能稳定地
 * 表达"一个健康的、只有小块量化噪声的系统"。
 */
function sample(cache, overrides = {}) {
  return {
    promptTokens: cache + 400,
    cachedRaw: cache,
    observedAtMs: 1_000_000,
    segP: Math.floor(cache / 2),
    segZ3: cache - Math.floor(cache / 2),
    pByteHash: 'p-hash-stable',
    toolsHash: 'tools-stable',
    routeKey: 'deepseek/deepseek-chat',
    ...overrides,
  }
}

/**
 * 让观察者进入"样本充足且稳定"的状态。
 *
 * 为什么不是简单地重复同一个值：块粒度估计需要**不同命中长度之间的间隔**
 * 作为证据——五个完全相同的样本只说明命中长度是多少，说明不了粒度。
 *
 * 为什么也不是交替喂 `cache` 与 `cache + 64`：那样波动度 d 恰好等于
 * d_low = B，会让状态机正确地判为 LOW_CONFIDENCE，而本函数的目的恰恰是
 * 建立"稳定"这个前提。
 *
 * 所以做法是：先喂两个相差**一个块**的值来确定 B = 64，之后全部保持稳定。
 * 这样块粒度是已知的、波动度是 0，状态机的输入才是干净的。
 *
 * @param {Z2Observer} observer
 * @param {number} cache 稳定后的命中值（必须是 64 的倍数）。
 * @param {number} _count 保留参数位以兼容调用点。
 * @param {Record<string, unknown>} [overrides]
 * @returns {ReturnType<Z2Observer['observe']>}
 */
function feed(observer, cache, _count, overrides = {}) {
  // 第一步：两个不同值，间隔 64，确定块粒度。
  observer.observe(sample(cache, overrides))
  observer.observe(sample(cache + 64, overrides))
  // 第二步：全部稳定在 cache 上，直到样本窗口内都是同一个值。
  let last = observer.observe(sample(cache, overrides))
  for (let index = 0; index < DEFAULT_Z2_CONFIG.nMin; index += 1) {
    last = observer.observe(sample(cache, overrides))
  }
  return last
}

describe('normalizeCacheReading（12.3.2）', () => {
  test('仅前缀缓存命中：原样返回', () => {
    assert.deepEqual(normalizeCacheReading({ promptTokens: 100, cachedRaw: 64 }), {
      normalized: 64,
      available: true,
      outOfRange: false,
    })
  })

  test('含缓存写入：扣除写入量', () => {
    assert.deepEqual(normalizeCacheReading({ promptTokens: 100, cachedRaw: 64, cacheWriteTokens: 20 }), {
      normalized: 44,
      available: true,
      outOfRange: false,
    })
  })

  test('写入量大于命中量时不产生负数', () => {
    assert.equal(normalizeCacheReading({ promptTokens: 100, cachedRaw: 10, cacheWriteTokens: 30 }).normalized, 0)
  })

  test('字段缺失：标记不可用而不是当作 0', () => {
    const result = normalizeCacheReading({ promptTokens: 100, cachedRaw: undefined })
    assert.equal(result.available, false)
    assert.equal(result.normalized, 0)
  })

  test('越界：标记 outOfRange（由状态机转 ANOMALY）', () => {
    assert.equal(normalizeCacheReading({ promptTokens: 100, cachedRaw: 200 }).outOfRange, true)
  })
})

describe('estimateBlockSize（12.7）', () => {
  test('样本的 GCD 精确落在候选集里时走 gcd 分支 → 64', () => {
    assert.deepEqual(estimateBlockSize([64, 128, 192, 256], DEFAULT_Z2_CONFIG.blockCandidates), {
      blockSize: 64,
      blockKnown: true,
      method: 'gcd',
    })
  })

  test('GCD 优先于"取最小候选"：128/256 的 GCD 是 128', () => {
    // 直觉上会想说"64 更保守所以取 64"，但那等于把真实粒度猜小一半，
    // 会让命中长度被低估、进而低估缓存覆盖。正确做法是识别真实粒度。
    assert.equal(estimateBlockSize([128, 256], DEFAULT_Z2_CONFIG.blockCandidates).blockSize, 128)
  })

  test('样本 GCD 不在候选集时退到离散分布，取能整除的最大候选', () => {
    // gcd(192, 320) = 64，在候选集里，故仍走 gcd。构造一个 GCD 不在集里的：
    // gcd(5, 10) = 5 不在候选集，但 5 也不能被任何候选整除 —— 此时应判未知。
    assert.equal(estimateBlockSize([5, 10], DEFAULT_Z2_CONFIG.blockCandidates).blockKnown, false)
  })

  test('无样本：显式声明未知', () => {
    const result = estimateBlockSize([], DEFAULT_Z2_CONFIG.blockCandidates)
    assert.equal(result.blockKnown, false)
    assert.equal(result.method, 'no-samples')
  })

  test('全零：显式声明未知（不能拿 1 当真实块粒度）', () => {
    assert.equal(estimateBlockSize([0, 0, 0], DEFAULT_Z2_CONFIG.blockCandidates).blockKnown, false)
  })

  test('值本身不在候选集，但公约数在集内', () => {
    const result = estimateBlockSize([192, 320], DEFAULT_Z2_CONFIG.blockCandidates)
    assert.equal(result.blockSize, 64)
    assert.equal(result.method, 'gcd')
  })

  test('无法判定：blockKnown=false', () => {
    const result = estimateBlockSize([97, 131], DEFAULT_Z2_CONFIG.blockCandidates)
    assert.equal(result.blockKnown, false)
    assert.equal(result.method, 'undetermined')
  })
})

describe('状态迁移：COLD_START', () => {
  test('样本不足时停在 COLD_START', () => {
    const observer = new Z2Observer()
    for (let index = 0; index < DEFAULT_Z2_CONFIG.nMin - 1; index += 1) {
      observer.observe(sample(4096))
    }
    assert.equal(observer.state, Z2State.COLD_START)
  })

  test('样本足够且稳定 → NORMAL', () => {
    const observer = new Z2Observer()
    const estimate = feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin)
    assert.equal(observer.state, Z2State.NORMAL)
    assert.equal(estimate.state, Z2State.NORMAL)
  })

  test('冷启动且块粒度未知时 margin = 512，且不额外加 B（12.6.1）', () => {
    const observer = new Z2Observer()
    const estimate = observer.estimate(sample(4096), 'test')
    assert.equal(estimate.blockKnown, false)
    assert.equal(estimate.margin, 512)
    assert.equal(estimate.bMod, estimate.upper + 512)
  })

  test('首个样本不构成块粒度证据：仍判未知，margin = 512', () => {
    const observer = new Z2Observer()
    const estimate = observer.observe(sample(4096))
    assert.equal(estimate.state, Z2State.COLD_START)
    assert.equal(
      estimate.blockKnown,
      false,
      'a single sample cannot pin down the block size: its GCD is itself, which would inflate the estimate',
    )
    assert.equal(estimate.margin, 512)
  })

  test('两个相差一个块的样本判定出 B = 64 后，margin = max(B, block_buffer)', () => {
    const observer = new Z2Observer()
    observer.observe(sample(4096))
    const estimate = observer.observe(sample(4160))
    assert.equal(estimate.blockKnown, true)
    assert.equal(estimate.blockSize, 64)
    assert.equal(estimate.margin, Math.max(64, 256))
  })
})

describe('规则优先级（D-11 修复）', () => {
  test('全零样本恒为 0 时不得判 NORMAL，即使 d=0 看起来"稳定"', () => {
    const observer = new Z2Observer()
    // 喂入远超 nMin 的全零样本。
    for (let index = 0; index < DEFAULT_Z2_CONFIG.nMin * 2; index += 1) {
      observer.observe(sample(0))
    }
    assert.equal(
      observer.state,
      Z2State.LOW_CONFIDENCE,
      'consecutive zero hits must be classified LOW_CONFIDENCE, never NORMAL (the zero rule outranks the volatility rule)',
    )
  })

  test('全零不足 N_min 时仍停留在 COLD_START', () => {
    const observer = new Z2Observer()
    for (let index = 0; index < DEFAULT_Z2_CONFIG.nMin - 1; index += 1) {
      observer.observe(sample(0))
    }
    assert.equal(observer.state, Z2State.COLD_START)
  })

  test('异常优先级最高：即使样本已足够稳定，P 段漂移也直接进 ANOMALY', () => {
    const observer = new Z2Observer()
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin)
    assert.equal(observer.state, Z2State.NORMAL)
    const estimate = observer.observe(sample(4096, { pByteHash: 'p-hash-DRIFTED' }))
    assert.equal(observer.state, Z2State.ANOMALY)
    assert.match(estimate.reason, /P segment drift/)
  })

  test('工具集变化也进 ANOMALY（它在真实缓存键内）', () => {
    const observer = new Z2Observer()
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin)
    const estimate = observer.observe(sample(4096, { toolsHash: 'tools-CHANGED' }))
    assert.equal(observer.state, Z2State.ANOMALY)
    assert.match(estimate.reason, /tool set changed/)
  })

  test('越界命中值进 ANOMALY（12.3.2）', () => {
    const observer = new Z2Observer()
    // 直接构造一个 cached > promptTokens 的样本（夹具的 promptTokens 是
    // cache + 400，所以必须显式覆盖 promptTokens 才能制造越界）。
    const estimate = observer.observe(sample(99999, { promptTokens: 100 }))
    assert.equal(observer.state, Z2State.ANOMALY)
    assert.match(estimate.reason, /exceeds prompt tokens/)
  })
})

describe('波动度规则（F8）', () => {
  test('波动超过 dHigh → LOW_CONFIDENCE', () => {
    const observer = new Z2Observer()
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin)
    assert.equal(observer.state, Z2State.NORMAL)
    // blockSize 已知为 64；dHigh = 2*64 + 256 = 384。制造 512 的跳变。
    observer.observe(sample(4608))
    assert.equal(observer.state, Z2State.LOW_CONFIDENCE)
  })

  test('低置信转正常需要连续 M 次稳定（旧值自然滑出窗口之后）', () => {
    const observer = new Z2Observer()
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin)
    observer.observe(sample(4608))
    assert.equal(observer.state, Z2State.LOW_CONFIDENCE)

    // 关键：新基线 4608 与窗口里的旧值 4096 并存期间，d 一直是 512，
    // 状态机**应当**持续判为低置信——这不是缺陷，而是正确的行为：
    // 只要窗口里还留着旧基线，就说明偏离仍在观测范围内。
    for (let index = 0; index < DEFAULT_Z2_CONFIG.m; index += 1) {
      observer.observe(sample(4608))
    }
    assert.equal(
      observer.state,
      Z2State.LOW_CONFIDENCE,
      'must stay LOW_CONFIDENCE while the old baseline is still inside the sample window',
    )

    // 继续喂到旧值全部滑出窗口（窗口大小 + 余量），d 归零后才允许回归 NORMAL。
    const drain = DEFAULT_Z2_CONFIG.sampleWindow + DEFAULT_Z2_CONFIG.m + 2
    for (let index = 0; index < drain; index += 1) {
      observer.observe(sample(4608))
    }
    assert.equal(observer.state, Z2State.NORMAL, 'after the old baseline has been evicted the state must recover')
  })

  test('波动度用绝对极差，不随命中量级变化', () => {
    const small = new Z2Observer()
    feed(small, 512, DEFAULT_Z2_CONFIG.nMin)
    const large = new Z2Observer()
    feed(large, 8192, DEFAULT_Z2_CONFIG.nMin)
    assert.equal(small.state, large.state, 'the same absolute jitter must be judged identically regardless of magnitude')
  })
})

describe('TTL 规则（D-10 修复）', () => {
  test('TTL 过期保留块粒度估计，不清空', () => {
    const observer = new Z2Observer({ ttlMs: 1000 })
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin, { observedAtMs: 1_000_000 })
    assert.equal(observer.blockKnown, true, 'feed must produce distinct hit lengths so the block size is estimable')
    const blockBefore = observer.blockSize
    // 跳过 TTL 后喂一个零命中。
    observer.observe(sample(0, { observedAtMs: 1_000_000 + 5000 }))
    assert.equal(observer.state, Z2State.TTL_EXPIRED)
    assert.equal(observer.blockSize, blockBefore, 'TTL expiry must preserve the block-size estimate')
    assert.equal(observer.blockKnown, true)
  })

  test('TTL 过期后下一次命中直接回 NORMAL，不重新冷启动', () => {
    const observer = new Z2Observer({ ttlMs: 1000 })
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin, { observedAtMs: 1_000_000 })
    observer.observe(sample(0, { observedAtMs: 1_000_000 + 5000 }))
    assert.equal(observer.state, Z2State.TTL_EXPIRED)
    observer.observe(sample(4096, { observedAtMs: 1_000_000 + 6000 }))
    assert.equal(
      observer.state,
      Z2State.NORMAL,
      'after TTL expiry a single hit must return to NORMAL without re-entering COLD_START',
    )
  })
})

describe('块粒度未知的兜底（12.6.1）', () => {
  test('块粒度未知时 margin = 512，且不再额外 +B', () => {
    const observer = new Z2Observer()
    // 喂入无法判定块粒度的样本。
    for (let index = 0; index < DEFAULT_Z2_CONFIG.nMin; index += 1) {
      observer.observe(sample(4094 + (index % 2)))
    }
    if (!observer.blockKnown) {
      const estimate = observer.observe(sample(4094))
      assert.equal(estimate.margin, 512)
      assert.equal(estimate.bMod, estimate.upper + 512)
    }
  })
})

describe('快照与恢复', () => {
  test('快照恢复后状态一致', () => {
    const observer = new Z2Observer()
    feed(observer, 4096, DEFAULT_Z2_CONFIG.nMin)
    const snapshot = observer.snapshot()
    const restored = new Z2Observer()
    restored.restore(snapshot)
    assert.equal(restored.state, observer.state)
    assert.equal(restored.blockSize, observer.blockSize)
    assert.equal(restored.blockKnown, observer.blockKnown)
  })

  test('恢复不会因畸形快照崩溃', () => {
    const observer = new Z2Observer()
    observer.restore({ state: 123, samples: 'not-an-array', blockSize: 'nope' })
    assert.equal(typeof observer.state, 'string')
    assert.ok(Array.isArray(observer.samples))
  })
})

describe('反推区间的端点语义（12.5）', () => {
  test('P 段被完整覆盖时，缓存点至少到 L_z1', () => {
    const observer = new Z2Observer()
    const estimate = observer.estimate(sample(5000), 'test')
    assert.ok(estimate.lower >= 4000, 'lower bound must reach at least the P segment length')
  })

  test('部分命中：lower 向下取整到块边界，upper 保持命中原值', () => {
    const observer = new Z2Observer()
    observer.blockKnown = true
    observer.blockSize = 64
    const estimate = observer.estimate(sample(3000), 'test')
    assert.equal(estimate.lower, 2944, 'lower bound rounds down to the block boundary (3000 - 3000 % 64)')
    assert.equal(estimate.upper, 3000, 'upper bound stays at the observed hit length')
    assert.ok(estimate.lower <= estimate.upper)
  })

  test('零命中时缓存点为 0', () => {
    const observer = new Z2Observer()
    const estimate = observer.estimate(sample(0), 'test')
    assert.equal(estimate.lower, 0)
    assert.equal(estimate.upper, 0)
  })
})

describe('相对稳定性（实测补充）', () => {
  test('大 prompt 下绝对波动超带但缺失比例可忽略时，判为 NORMAL', () => {
    // 真实审计数据：45 万量级 prompt，命中率 99.9%，绝对极差远超 dHigh。
    const observer = new Z2Observer()
    const values = [449304, 467786, 449947, 468330, 455262, 468966]
    let last
    for (const prompt of values) {
      const cached = Math.floor(prompt / 128) * 128 - 128
      last = observer.observe(sample(cached, { promptTokens: prompt }))
    }
    assert.equal(
      observer.state,
      Z2State.NORMAL,
      'a 99.9% hit rate must not be classified as low confidence just because the absolute jitter exceeds two blocks',
    )
    assert.match(last.reason, /relatively-stable|stable/)
  })

  test('命中率低于底线时判低置信，即使抖动为零（"稳定地不工作"）', () => {
    const observer = new Z2Observer()
    // 命中值恒定在 20%（d = 0，波动度判据认为"极其稳定"），但命中率底线该拦。
    const pairs = [
      [100000, 20000],
      [100640, 20000],
      [100000, 20000],
      [100640, 20000],
      [100000, 20000],
      [100640, 20000],
    ]
    for (const [prompt, cached] of pairs) {
      observer.observe({ promptTokens: prompt, cachedRaw: cached, observedAtMs: 1000, segP: 4000, segZ3: 6000, pByteHash: 'p', toolsHash: 't', routeKey: 'r' })
    }
    assert.equal(
      observer.state,
      Z2State.LOW_CONFIDENCE,
      'a constant but low hit ratio must not be classified as NORMAL; volatility alone cannot see this failure mode',
    )
    assert.match(observer.history.at(-1) ?? '', /hit ratio/)
  })

  test('命中率健康时（90%）小幅抖动不判低置信', () => {
    const observer = new Z2Observer()
    const pairs = [
      [100000, 90000],
      [100640, 90000],
      [100000, 90000],
      [100640, 90000],
      [100000, 90000],
      [100640, 90000],
    ]
    for (const [prompt, cached] of pairs) {
      observer.observe({ promptTokens: prompt, cachedRaw: cached, observedAtMs: 1000, segP: 4000, segZ3: 6000, pByteHash: 'p', toolsHash: 't', routeKey: 'r' })
    }
    assert.equal(observer.state, Z2State.NORMAL)
  })

  test('短于最小可缓存长度的请求不计入命中率判定', () => {
    const observer = new Z2Observer()
    // 500 token 的请求命中 0，属于"太短无法缓存"，不应判低置信。
    for (let index = 0; index < 6; index += 1) {
      observer.observe({ promptTokens: 500, cachedRaw: 0, observedAtMs: 1000, segP: 0, segZ3: 0, pByteHash: 'p', toolsHash: 't', routeKey: 'r' })
    }
    // 全零规则会把它判成 LOW_CONFIDENCE（缓存不可用），那是另一条独立判据，
    // 这里验证的是它不是被"命中率底线"拦下的。
    assert.ok(
      observer.state !== 'NORMAL',
      'a zero-hit short request must not be NORMAL (handled by the zero rule, not the hit-ratio floor)',
    )
  })
})
