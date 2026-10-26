/**
 * Z2：缓存点观测状态机 —— 由命中反馈反推服务商实际缓存截断位置。
 *
 * ## 这一层为什么值得单独做
 *
 * 前缀缓存的命中长度是**服务商内部状态**，调用方看不见。但它是全部缓存
 * 决策的前提：不知道缓存点在哪，就不知道该写到哪里、该不该更新某段。
 *
 * v6.0 的立场是「观测优先于假设」（原则 3）：缓存点不是设计常量，是运行时
 * 观测量。本文件就是那个观测量。
 *
 * ## 三条容易做错的地方（本文件显式处理）
 *
 * ### 1. 规则优先级（缺陷 D-11）
 *
 * v5.0 里「样本数够且波动小 → NORMAL」与「连续 N 次命中为 0 → 低置信」在
 * 命中恒为 0 时**同时成立**（σ=0 看起来「很稳定」），未规定优先级，实现会
 * 分叉。v6.0 规定固定优先级：
 *
 *     异常检测 > 全零规则 > TTL 规则 > 波动度规则 > 样本量规则
 *
 * 理由：命中恒为 0 意味着「完全没有命中」，σ=0 是**退化的稳定**而不是
 * 真正的稳定。先判全零，才能避免把它误判成 NORMAL。
 *
 * ### 2. 波动度用绝对量而不是相对量（缺陷 D-11 的另一半）
 *
 * v5.0 用 `CV = σ/μ`。CV 是相对量，可检测下限随 μ 缩小：μ=5000 时
 * CV_low=0.05 对应 σ=250，约等于两个缓存块——**小于两块的漂移会被判为
 * 「方差小，正常」**，而安全余量恰恰只有一到两块。两处阈值一个按比例一个
 * 按绝对值，无法互相校验。
 *
 * v6.0 改用绝对极差 `d = max(C) - min(C)`，阈值直接挂块粒度：
 * `d_low = B`（一个块的抖动是正常量化噪声）、`d_high = 2B + buffer`。
 *
 * ### 3. TTL 过期是正常事件（缺陷 D-10）
 *
 * v5.0 把 TTL 过期当作异常重置到 COLD_START，于是用户每次离开超过 TTL
 * 再回来，都要重新采样 5 次才能回到 NORMAL——这段时间里所有段更新都会被
 * 挡在门外或被迫升级审批。v6.0 新增 TTL_EXPIRED 状态：只重置「缓存可用」
 * 标记，**保留块粒度估计与置信度历史**，下一次命中直接回 NORMAL。
 *
 * @module
 */

import { compareNumbers } from '../core/order.js'

/** Z2 的状态闭集。 */
export const Z2State = /** @type {const} */ ({
  /** 会话开始、适配配置切换后：无任何样本。 */
  COLD_START: 'COLD_START',
  /** 样本不足或波动大，边界保守。 */
  LOW_CONFIDENCE: 'LOW_CONFIDENCE',
  /** 观测稳定，边界按 12.6 计算。 */
  NORMAL: 'NORMAL',
  /** 上次命中距今超过服务商 TTL，缓存已失效但系统本身健康。 */
  TTL_EXPIRED: 'TTL_EXPIRED',
  /** 观测异常（漂移字节、缓存键变化、语义越界）。 */
  ANOMALY: 'ANOMALY',
  /** 主动探测中。 */
  RECALIBRATING: 'RECALIBRATING',
})

/** 全部状态，顺序即报告顺序。 */
export const Z2_STATES = /** @type {const} */ ([
  Z2State.COLD_START,
  Z2State.LOW_CONFIDENCE,
  Z2State.NORMAL,
  Z2State.TTL_EXPIRED,
  Z2State.ANOMALY,
  Z2State.RECALIBRATING,
])

/**
 * Z2 配置参数。
 *
 * 全部默认值是**初始值**（v6.0 附录的标定表），证据等级多为 B/C/D。
 * 字段名旁注明证据等级；验收时只对 A/B 级参数做阻断判定。
 *
 * @typedef {object} Z2Config
 * @property {number} nMin 进入 NORMAL 所需最小样本数（evidence: B）。
 * @property {number} m 低置信转正常所需连续稳定次数（evidence: B）。
 * @property {number} blockBuffer 固定 buffer（evidence: B）。
 * @property {number} ttlMs TTL 过期判定窗口（evidence: B，按服务商）。
 * @property {number} fixedMissMax 服务商固定 miss 余数上限（evidence: A，DeepSeek 实测 12–30）。
 * @property {readonly number[]} blockCandidates 块粒度候选集（evidence: A，覆盖 OpenAI 128 / DeepSeek 64）。
 * @property {number} recalSamples 重新校准所需采样次数（evidence: B）。
 * @property {number} anomalyStreak 连续异常判定阈值（evidence: B）。
 * @property {number} sampleWindow 保留最近多少个样本用于波动度判定（evidence: B）。
 */

/**
 * 默认 Z2 配置。
 * @type {Z2Config}
 */
export const DEFAULT_Z2_CONFIG = Object.freeze({
  nMin: 5,
  m: 3,
  blockBuffer: 256,
  ttlMs: 300_000,
  fixedMissMax: 30,
  blockCandidates: Object.freeze([64, 128, 256, 512, 1024, 2048]),
  recalSamples: 5,
  anomalyStreak: 3,
  sampleWindow: 5,
  // 缺失比例低于此值时，绝对波动超带仍视为「相对稳定」（实测补充）。
  // 1% 与 v6.0 §5.4.1 的固定 miss 12–30 token 相容：在 45 万 prompt 上
  // 1% 是 4500 token，远大于固定余数；在 4k prompt 上 1% 是 40 token，
  // 此时绝对判据（d > 2B+buffer）才是主判据，不会被这条放宽。
  negligibleMissRatio: 0.01,
  // 命中率底线：低于它时无论波动度多小都不判 NORMAL。
  // 与 `negligibleMissRatio` 是两个正交的判据：前者管"抖动是否要紧"，
  // 这条管"命中是否够用"。真实数据出现过"命中恒定 10% 但 d=0"的情形，
  // 只靠波动度会把系统性失效读成健康。
  // 50% 是 v6.0 §21.3 验收线（命中 ≥70%）下方的警示位。
  minHitRatio: 0.5,
  // 判定命中率底线的前提：prompt 至少达到最小可缓存长度。
  // 短于该长度的请求本来就无法命中，不应算作"命中率低"。
  minCacheLength: 1024,
})

/**
 * 一次缓存观测样本。
 *
 * `observedAtMs` 是**唯一允许读挂钟的地方**（仅用于 TTL 判定，不进入 prompt
 * 字节、不进入任何段边界计算）。v6.0 §4.6 明确允许审计时间戳读时钟，但禁止
 * 任何进入 prompt 字节的决策读时钟。
 *
 * @typedef {object} CacheSample
 * @property {number} promptTokens 本轮 prompt token 数。
 * @property {number} cachedRaw 服务商原始命中字段。
 * @property {number} [cacheWriteTokens] 缓存写入 token（仅「含写入」语义的服务商）。
 * @property {number} observedAtMs 观测时刻（仅用于 TTL）。
 * @property {number} segP P 段长度。
 * @property {number} segZ3 Z3（S0+R+S1+slot）总长度。
 * @property {string} pByteHash P 段字节哈希。
 * @property {string} toolsHash 工具集哈希。
 * @property {string} routeKey `provider/model`。
 * @property {number} [blockSize] 已知块粒度（未知则不传）。
 */

/**
 * 反推结果。
 *
 * @typedef {object} CachePointEstimate
 * @property {number} lower 缓存点下界（保守：真实缓存点不会小于此值）。
 * @property {number} upper 缓存点上界（保守：真实缓存点不会大于此值）。
 * @property {number} blockSize 块粒度估计。
 * @property {boolean} blockKnown 块粒度是否已确定。
 * @property {string} state 当前 Z2 状态。
 * @property {number} bMod 可修改边界（B_mod）。
 * @property {number} margin 本次使用的安全余量。
 * @property {string} reason 判定理由（审计与诊断用）。
 */

/**
 * 按 12.3.2 归一化命中字段。
 *
 * 语义映射（服务商适配的**唯一**差异点）：
 *   - 仅前缀缓存命中（DeepSeek / OpenAI）：`normalized = raw`
 *   - 含缓存写入（Anthropic 形态）：`normalized = raw - write`
 *   - 字段缺失：`normalized = 0` 且标记不可用
 *
 * 归一化后必须满足 `0 <= normalized <= promptTokens`。越界时**抛错**而不是
 * 钳制——钳制会吃掉「服务商字段语义与假设不符」这个信号（12.3.2）。
 *
 * @param {CacheSample} sample
 * @returns {{ normalized: number, available: boolean, outOfRange: boolean }}
 */
export function normalizeCacheReading(sample) {
  const raw = sample.cachedRaw
  const hasRaw = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
  const hasWrite = typeof sample.cacheWriteTokens === 'number' && Number.isFinite(sample.cacheWriteTokens)
  if (!hasRaw) {
    return { normalized: 0, available: false, outOfRange: false }
  }
  const normalized = hasWrite ? Math.max(0, raw - /** @type {number} */ (sample.cacheWriteTokens)) : raw
  const outOfRange = normalized > sample.promptTokens
  return { normalized, available: true, outOfRange }
}

/**
 * 从一组命中值估计块粒度。
 *
 * 方法优先级（12.7.1）：
 *   1. **离散分布检测**优先：若命中值集中落在 `{0, B, 2B, ...}` 上，取该 B。
 *   2. 样本不足时用最近样本的**最大公约数**。
 *   3. 都失败则 `B = 1`（退化为「无块粒度假设」）。
 *
 * 关键前提（12.7.1 的 G2 结论）：**GCD 方法只对「返回值严格为块整数倍」的
 * 服务商有效**（OpenAI / DeepSeek）。断点式缓存（Anthropic `cache_control`）
 * 的命中长度任意，GCD 恒返回 1，此时应显式走 `blockKnown = false` 的兜底，
 * 而不是拿 1 当真实块粒度。
 *
 * @param {readonly number[]} values 归一化后的命中值（已剔除 0 与不可用）。
 * @param {readonly number[]} candidates 块粒度候选集。
 * @returns {{ blockSize: number, blockKnown: boolean, method: string }}
 */
export function estimateBlockSize(values, candidates) {
  const usable = values.filter((value) => Number.isInteger(value) && value > 0)
  if (usable.length === 0) {
    return { blockSize: 1, blockKnown: false, method: 'no-samples' }
  }

  // 1) GCD 优先。理由：64 / 128 / 256 互相整除，任何「能整除全部样本」的
  //    校验都会把最小候选（64）判为答案，于是 GCD 分支永远不可达。必须
  //    先看样本的最大公约数是否精确等于某个候选值——那是比「能整除」更强的
  //    证据，因为它唯一确定了增量的粒度。
  //
  //    **至少需要两个样本**。单个样本的 GCD 就是它自己：样本值 4096 会算出
  //    gcd = 4096，于是取候选集里能整除它的最大值 2048——块粒度被凭空放大
  //    32 倍，安全余量随之变成 2048，可修改边界被推到几乎无意义的位置。
  //    一个样本只能证明"命中长度是 4096"，不能证明"粒度是 4096 的某个因数"。
  //    **按「不同取值」计数，而不是按样本数**。五个完全相同的样本（4096
  //    重复五次）仍然只说明一件事：命中长度是 4096。它的 GCD 还是 4096，
  //    会把粒度放大到 2048。真正的粒度证据来自"不同值之间的间隔"——至少
  //    需要两个不同的命中长度，GCD 才携带信息。
  const distinct = [...new Set(usable)].sort((left, right) => left - right)
  if (distinct.length >= 2) {
    let gcdValue = 0
    for (const value of distinct) {
      gcdValue = gcdValue === 0 ? value : greatestCommonDivisor(gcdValue, value)
    }
    if (gcdValue > 1 && candidates.includes(gcdValue)) {
      return { blockSize: gcdValue, blockKnown: true, method: 'gcd' }
    }
  }

  // 2) 离散分布检测。样本的最大公约数不在候选集里时，退一步问：是否存在
  //    候选 B 能整除全部样本？若有多个，取最大的那个——最大者最能解释样本，
  //    最小的往往只是一个公共因数。安全余量由 margin 单独负责，这里的目标
  //    是识别真实粒度而不是保守。
  if (distinct.length >= 2) {
    let bestSize = 0
    for (const size of candidates) {
      let all = true
      for (const value of distinct) {
        if (value % size !== 0) {
          all = false
          break
        }
      }
      if (all && size > bestSize) bestSize = size
    }
    if (bestSize > 0) {
      return { blockSize: bestSize, blockKnown: true, method: 'discrete-distribution' }
    }
  }

  // 3) 无法判定：显式声明未知，走 margin = 512 的兜底（12.6.1）。
  return { blockSize: 1, blockKnown: false, method: 'undetermined' }
}

/**
 * 判断一个候选块粒度是否仍然被样本支持。
 *
 * 用途：**已确定的块粒度不允许被单个离群样本放大**。
 *
 * 场景：块粒度已学为 64，之后出现一个命中值 4608（64 的倍数，但恰好也是
 * 512 的倍数）。若每轮用全窗口重算 GCD，样本族 [4096,4096,4096,4096,4608]
 * 的 GCD 会变成 512——粒度被一个样本放大 8 倍，安全余量随之从 256 涨到
 * 2048，可修改边界被推到几乎无法写入的位置。
 *
 * 正确语义：块粒度是服务商属性，**只会因持续的反证而降级**，不会因单个
 * 样本而升格。判定标准是容差比例：若样本中能被既定粒度整除的比例低于
 * 阈值，才认为粒度变了。
 *
 * @param {readonly number[]} values
 * @param {number} blockSize
 * @param {number} tolerance 允许的不符比例（0..1）
 * @returns {boolean}
 */
export function blockSizeStillHolds(values, blockSize, tolerance = 0.2) {
  const usable = values.filter((value) => Number.isInteger(value) && value > 0)
  if (usable.length === 0) return true
  if (!Number.isInteger(blockSize) || blockSize <= 1) return false
  let mismatches = 0
  for (const value of usable) {
    if (value % blockSize !== 0) mismatches += 1
  }
  return mismatches / usable.length <= tolerance
}

/**
 * 欧几里得算法求最大公约数。
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function greatestCommonDivisor(a, b) {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y !== 0) {
    const t = y
    y = x % y
    x = t
  }
  return x
}

/**
 * Z2 状态机 —— 有状态，按 `z2_scope_key` 隔离。
 *
 * 作用域键刻意**不含 sessionId**（12.9.1）：前缀缓存是跨会话共享的，两个
 * 会话若 P 段相同，它们的 P 段缓存就是同一份。把会话 ID 放进键会重复学习
 * 同一份服务端行为，收敛慢一倍且各自得到更差的估计。
 *
 * 代价（必须承认）：同一作用域内的多个会话，观测数据共享，因此异常归因
 * 需要额外信息——本实现记录 `routeKey` 与 `pByteHash`，通过它们区分「是
 * 谁让前缀变了」。
 */
export class Z2Observer {
  /**
   * @param {Partial<Z2Config>} [config]
   */
  constructor(config = {}) {
    /** @type {Z2Config} 冻结的配置。 */
    this.config = Object.freeze({ ...DEFAULT_Z2_CONFIG, ...config })
    /** @type {string} 当前状态。 */
    this.state = Z2State.COLD_START
    /** @type {number[]} 最近的命中样本（用于波动度与块粒度）。 */
    this.samples = []
    /** @type {number[]} 最近一次「满命中」样本的 miss 余数（用于 fixed_miss 估计）。 */
    this.missResiduals = []
    /** @type {string | null} 上一次的 P 段字节哈希。 */
    this.lastPByteHash = null
    /** @type {string | null} 上一次的工具集哈希。 */
    this.lastToolsHash = null
    /** @type {number | null} 上次命中的时刻（用于 TTL）。 */
    this.lastHitAtMs = null
    /** @type {number} 连续异常计数。 */
    this.anomalyStreak = 0
    /** @type {number} 连续稳定计数（低置信转正常用）。 */
    this.stableStreak = 0
    /** @type {number} 连续零命中计数。 */
    this.zeroStreak = 0
    /** @type {number} 当前块粒度估计。 */
    this.blockSize = 1
    /** @type {boolean} 块粒度是否已确定。 */
    this.blockKnown = false
    /** @type {string} 块粒度的估计方法（诊断用）。 */
    this.blockMethod = 'cold'
    /** @type {number} 最近一次的缓存点估计下界。 */
    this.lastLower = 0
    /** @type {number} 最近一次的缓存点估计上界。 */
    this.lastUpper = 0
    /** @type {string[]} 最近若干次判定的理由（诊断用，环形）。 */
    this.history = []
  }

  /**
   * 喂入一个观测样本，推进状态机。
   *
   * 判定顺序严格照 12.2.4 的优先级，**不可调换**。
   *
   * @param {CacheSample} sample
   * @returns {CachePointEstimate}
   */
  observe(sample) {
    const { normalized, available, outOfRange } = normalizeCacheReading(sample)
    const c = normalized
    // 基线哈希必须在**判定之后、更新之前**捕获，否则本轮的漂移会被自己
    // 更新掉基线，检测永远不触发（这是一个真实存在过的缺陷：检测逻辑写对
    // 了，但基线从不前进，于是第一次之后永远"没有变化"）。
    const baselineP = this.lastPByteHash
    const baselineTools = this.lastToolsHash

    // ── 优先级 1：异常检测（最高）────────────────────────────────
    const anomaly = this.detectAnomaly(sample, c, available, outOfRange, baselineP, baselineTools)
    if (anomaly !== null) {
      this.anomalyStreak += 1
      this.state = Z2State.ANOMALY
      this.history.push(`ANOMALY: ${anomaly}`)
      // 异常后把基线推进到当前值：否则同一个漂移会被反复报告，掩盖真正
      // 新出现的异常（告警淹没是比漏报更难处理的问题）。
      this.lastPByteHash = sample.pByteHash
      this.lastToolsHash = sample.toolsHash
      return this.estimate(sample, anomaly)
    }
    this.anomalyStreak = 0
    // 无异常时推进基线，供下一轮比对。
    this.lastPByteHash = sample.pByteHash
    this.lastToolsHash = sample.toolsHash

    // ── 优先级 2：TTL 规则（必须先于全零规则）────────────────────
    // 为什么 TTL 要排在零命中之前：两者在「本次 C = 0」时同时成立，但语义截然
    // 不同。零命中意味着「缓存完全不工作」，是异常信号；TTL 过期意味着「只是
    // 离开太久，缓存自然失效」，是**正常事件**（v6.0 D-10 的修复）。若不先判
    // TTL，用户每次离开超过 TTL 回来都会被误判成「缓存不可用」，进而被挡在
    // 全部段更新之外。
    if (this.lastHitAtMs !== null && sample.observedAtMs - this.lastHitAtMs > this.config.ttlMs && c === 0) {
      this.state = Z2State.TTL_EXPIRED
      this.history.push('TTL_EXPIRED: idle beyond TTL')
      return this.estimate(sample, 'ttl-expired')
    }

    // ── 优先级 3：全零规则（先于波动度）──────────────────────────
    if (available && c === 0) {
      this.zeroStreak += 1
      this.samples.push(0)
      this.trimSamples()
      // 全零规则：连续 nMin 次 C=0 → 标记「缓存不可用」，进 LOW_CONFIDENCE。
      // 注意这里**不判 NORMAL**，即使 d=0 看起来"很稳定"。
      if (this.zeroStreak >= this.config.nMin) {
        this.state = Z2State.LOW_CONFIDENCE
        this.history.push(`LOW_CONFIDENCE: cache unavailable (${this.zeroStreak} consecutive zero hits)`)
        return this.estimate(sample, 'cache-unavailable')
      }
      // 未达阈值前，保持原状态（可能是 COLD_START 的早期样本）。
      this.state = this.state === Z2State.COLD_START ? Z2State.COLD_START : this.state
      this.history.push(`ZERO-HIT: ${this.zeroStreak}/${this.config.nMin}`)
      return this.estimate(sample, 'zero-hit')
    }
    this.zeroStreak = 0

    // ── 正常采样 ─────────────────────────────────────────────────
    //
    // 顺序很关键：先用**本样本入窗之前**的窗口计算波动度，再决定是否入窗。
    //
    // 若先入窗再算 d，一个突然的 512 跳变会被窗口里占多数的历史值"抹平"：
    // 窗口 [4096,4096,4096,4096,4608] 的极差确实是 512，看起来没问题，但
    // 一旦这个 4608 被后续样本挤出去（或者窗口恰好被重置成同值），跳变就
    // 消失了。更糟的是：连续出现同样的跳变时，窗口会稳定成同值，d 归零，
    // 于是"持续偏离"被读成"稳定"。
    //
    // 用入窗前的窗口算 d，语义是「相对既有基线的偏离量」——这才符合
    // "波动度"的定义：它衡量的是**偏离**，不是**新窗口内部的离散度**。
    // 把一个临时窗口算完再丢弃，避免"当前样本入窗"污染 samples 的语义。
    const volatilityBeforePush = this.volatilityWith(c)

    if (available) {
      this.samples.push(c)
      this.trimSamples()
      if (c > 0) {
        this.lastHitAtMs = sample.observedAtMs
        // 满命中时记录 miss 余数（H-4：DeepSeek 恒有 12-30 token 的 miss）
        const residual = sample.promptTokens - c
        if (residual >= 0 && residual <= this.config.fixedMissMax) {
          this.missResiduals.push(residual)
          if (this.missResiduals.length > 20) this.missResiduals.shift()
        }
      }
      // 块粒度估计：**一旦确定就具有粘性**。
      //
      // 为什么不能每轮重算覆盖：块粒度是服务商属性，会话内不会变。而样本
      // 窗口是滑动的——一旦命中稳定下来，窗口里就只剩同一批值（比如连续五
      // 个 4096），估计器会正确地回答"这些样本不足以判断粒度"，于是
      // blockKnown 被翻回 false。这会让一个**已经学到的**事实被遗忘，
      // 安全余量反复在 256 与 512 之间跳动，可修改边界随之抖动。
      //
      // 正确语义：只有在"当前样本给出了新证据"时才更新；估计器说未知时，
      // 保留既有结论。要强制重学，走 resetBlockSize()。
      // 具体规则：若已有块粒度，先验证它是否仍被样本支持；支持则**不动**，
      // 只有持续的反证（不符比例超过容差）才重新估计。这防止单个离群样本
      // 把粒度放大——例如已知 64 时出现一个 4608，重算 GCD 会得到 512。
      if (this.blockKnown && this.blockSize > 1) {
        if (!blockSizeStillHolds(this.samples, this.blockSize)) {
          const estimate = estimateBlockSize(this.samples, this.config.blockCandidates)
          if (estimate.blockKnown) {
            this.blockSize = estimate.blockSize
            this.blockMethod = estimate.method
          }
        }
      } else {
        const estimate = estimateBlockSize(this.samples, this.config.blockCandidates)
        if (estimate.blockKnown) {
          this.blockSize = estimate.blockSize
          this.blockKnown = true
          this.blockMethod = estimate.method
        }
      }
    }

    // ── 优先级 4：波动度规则 ─────────────────────────────────────
    const d = volatilityBeforePush
    const dLow = this.blockKnown ? this.blockSize : 1
    const dHigh = 2 * dLow + this.config.blockBuffer

    // ── 相对视角的辅助判定（实测补充）──────────────────────────────
    //
    // 绝对极差 d 有一个在大 prompt 下必然暴露的缺陷：命中值在 45 万 token
    // 量级时，几百 token 的正常抖动就会让 d 超过 dHigh（2*128+256=512），
    // 于是状态永远停在 LOW_CONFIDENCE——即使实际命中率是 99.9%。
    //
    // 这是真实数据暴露的：连续 20 条样本命中率 99.8%–100%，块粒度正确估出
    // 128，但状态一直是 LOW_CONFIDENCE。把这种系统判成"低置信"没有意义，
    // 它会挡掉所有依赖 NORMAL 的保守性调整。
    //
    // 修正方式不是放弃绝对判据（v6.0 换成绝对判据是为了修 D-11：CV 的相对
    // 判据对小块粒度不敏感），而是**同时看两个视角**：
    //   - 绝对：d 是否超过块量级的噪声带（判"缓存点有没有移动"）
    //   - 相对：缺失比例 (1 - c/prompt) 是否可忽略（判"少的那部分要不要紧"）
    // 只有**两者都坏**才判高波动。任一视角健康就认为观测可用。
    //
    // 阈值 `negligibleMissRatio` = 1%，与 v6.0 §5.4.1 的"固定 miss 12–30
    // token"相融：在 45 万的 prompt 上 1% 是 4500 token，远大于固定余数。
    const missRatio = sample.promptTokens > 0 ? 1 - c / sample.promptTokens : 0
    const relativelyHealthy = missRatio <= this.config.negligibleMissRatio

    // ── 命中率底线判定（实测补充，与波动度**正交**）──────────────────
    //
    // 波动度只回答"缓存点在不在动"，完全不回答"命中率高不高"。这两者是
    // 不同的失效模式，而且可以同时出现其一：
    //
    //   - 命中值恒定但很低（比如稳定命中 10%）：d = 0，波动度判据认为"极其
    //     稳定"，于是判 NORMAL。可实际上缓存几乎没起作用。
    //     这是真实会发生的：服务商缓存被系统性驱逐、或 P 段太长而缓存窗口
    //     太短。
    //   - 命中值抖动但都很高（99.9%）：d 很大，波动度判据认为"高波动"，
    //     判 LOW_CONFIDENCE。可实际上缓存工作得很好。
    //
    // 所以必须补一条**独立**的命中率底线。低于它时，无论波动度多小，
    // 都不能判 NORMAL。
    //
    // 底线取 50%：语义是"一半以上的 prompt 都没命中"，此时缓存收益已
    // 不可依赖，保守才是对的。v6.0 §21.3 的验收目标是尾窗重算 ≤30%，
    // 对应命中率 ≥70%；50% 是明显低于验收线的警示位。
    const hitRatio = sample.promptTokens > 0 ? c / sample.promptTokens : 0
    const hitRatioTooLow = hitRatio < this.config.minHitRatio && sample.promptTokens >= this.config.minCacheLength

    // ── 优先级 5：样本量规则 ─────────────────────────────────────
    const enough = this.samples.length >= this.config.nMin

    if (this.state === Z2State.TTL_EXPIRED && c > 0) {
      // TTL 过期后首次命中：**直接回 NORMAL**，不经过冷启动的 nMin 次采样。
      this.state = this.blockKnown ? Z2State.NORMAL : Z2State.LOW_CONFIDENCE
      this.history.push(`TTL_EXPIRED -> ${this.state}`)
      return this.estimate(sample, 'ttl-recovered')
    }

    if (!enough) {
      this.state = Z2State.COLD_START
      this.history.push(`COLD_START: ${this.samples.length}/${this.config.nMin} samples`)
      return this.estimate(sample, 'collecting-samples')
    }

    // 命中率底线：与波动度正交，先判它。
    //
    // 为什么必须在波动度之前：命中恒定但很低时 d = 0，波动度判据会给出
    // "极其稳定"，把系统性失效读成健康。这条判定独立于 d，专门拦截
    // "稳定地不工作"。
    if (hitRatioTooLow) {
      this.stableStreak = 0
      this.state = Z2State.LOW_CONFIDENCE
      this.history.push(
        `LOW_CONFIDENCE: hit ratio ${(hitRatio * 100).toFixed(1)}% below floor ${(this.config.minHitRatio * 100).toFixed(0)}%`,
      )
      return this.estimate(sample, 'low-hit-ratio')
    }

    // dHigh 同理用严格大于：正好等于 `2B + block_buffer` 仍属可解释范围，
    // 只有**超过**它才是异常波动。
    // 判定顺序：先异常（超过 dHigh），再正常（不高于 dLow），最后中间地带。
    // 顺序不能反：若先判 `d <= dLow`，那么一个 512 的跳变如果样本窗口里
    // 恰好都是一致的值（d 被后续样本抹平），就会先命中"稳定"分支。
    // 必须先看是否超过上限，那是唯一确定的坏消息。
    if (d > dHigh) {
      if (relativelyHealthy) {
        // 绝对波动超带，但缺失比例可忽略：缓存点实际没有显著移动，
        // 只是命中值随 prompt 长度自然浮动。按稳定处理，但记录原因，
        // 让审计里能区分"真的稳定"与"相对稳定"。
        this.stableStreak += 1
        this.state = Z2State.NORMAL
        this.history.push(
          `NORMAL: absolute d=${d} > dHigh=${dHigh} but miss ratio ${(missRatio * 100).toFixed(2)}% is negligible`,
        )
        return this.estimate(sample, 'relatively-stable')
      }
      this.stableStreak = 0
      this.state = Z2State.LOW_CONFIDENCE
      this.history.push(`LOW_CONFIDENCE: volatility d=${d} > dHigh=${dHigh}, miss ratio ${(missRatio * 100).toFixed(2)}%`)
      return this.estimate(sample, 'high-volatility')
    }

    if (d <= dLow) {
      this.stableStreak += 1
      if (this.state === Z2State.LOW_CONFIDENCE) {
        if (this.stableStreak >= this.config.m) {
          this.state = Z2State.NORMAL
          this.history.push(`LOW_CONFIDENCE -> NORMAL after ${this.stableStreak} stable samples`)
        } else {
          this.history.push(`LOW_CONFIDENCE: stabilizing ${this.stableStreak}/${this.config.m}`)
        }
        return this.estimate(sample, 'stabilizing')
      }
      this.state = Z2State.NORMAL
      this.history.push(`NORMAL: volatility d=${d} <= dLow=${dLow}`)
      return this.estimate(sample, 'stable')
    }

    // d 落在 [dLow, dHigh) 之间：可接受但不理想。
    this.state = this.state === Z2State.NORMAL ? Z2State.NORMAL : Z2State.LOW_CONFIDENCE
    this.history.push(`${this.state}: volatility d=${d} in [${dLow}, ${dHigh})`)
    return this.estimate(sample, 'marginal-volatility')
  }

  /**
   * 异常检测（12.8 的矩阵，只包含能在本地判定的部分）。
   *
   * @param {CacheSample} sample
   * @param {number} c 归一化命中值。
   * @param {boolean} available 字段是否可用。
   * @param {boolean} outOfRange 是否越界。
   * @returns {string | null} 异常原因；无异常返回 null。
   */
  detectAnomaly(sample, c, available, outOfRange, baselineP, baselineTools) {
    if (outOfRange) {
      return `normalized cached tokens ${c} exceeds prompt tokens ${sample.promptTokens} (12.3.2 requires ANOMALY)`
    }
    if (!available) {
      // 字段缺失不等于异常——它意味着该服务商不返回命中信息。
      // 保持当前状态即可；只有从未有过可用样本时才在 estimate 里降级。
      return null
    }
    // P 段漂移：字节哈希变了。
    if (baselineP !== null && baselineP !== sample.pByteHash) {
      return `P segment drift: byte hash changed from ${short(baselineP)} to ${short(sample.pByteHash)}`
    }
    // 工具集变化：在真实缓存键内，会整体失效。
    if (baselineTools !== null && baselineTools !== sample.toolsHash) {
      return `tool set changed: hash ${short(baselineTools)} -> ${short(sample.toolsHash)} (tool definitions are inside the real cache key)`
    }
    return null
  }

  /**
   * 把候选值 c 一并纳入后的波动度。
   *
   * 为什么不直接用 `this.volatility()`：那样算的是"历史窗口内部的离散度"，
   * 单个跳变（窗口里全是 4096，本次是 4608）在入窗之前 d 恒为 0，跳变永远
   * 不可见。而"波动度"要回答的是**这次读数相对基线偏离了多少**，所以当前
   * 样本必须参与计算。
   *
   * 也不能先入窗再算：一旦入窗，后续同值样本会把跳变挤出窗口，持续偏离
   * 会被读成稳定。合成临时窗口是唯一同时满足两者的做法。
   *
   * @param {number} c
   * @returns {number}
   */
  volatilityWith(c) {
    if (this.samples.length === 0) return 0
    let min = c
    let max = c
    for (const value of this.samples) {
      if (value < min) min = value
      if (value > max) max = value
    }
    return max - min
  }

  /**
   * 波动度（F8）：`d = max(C) - min(C)`。
   * @returns {number}
   */
  volatility() {
    if (this.samples.length === 0) return 0
    let min = Infinity
    let max = -Infinity
    for (const value of this.samples) {
      if (value < min) min = value
      if (value > max) max = value
    }
    return max - min
  }

  /** 修剪样本窗口。 */
  trimSamples() {
    while (this.samples.length > this.config.sampleWindow) this.samples.shift()
  }

  /**
   * 由归一化命中值反推缓存点区间（12.5）。
   *
   * ```
   * 若 C = 0        → 缓存点 = 0
   * 若 0 < C < L_z1 → 部分命中（P 段未完全覆盖），以下界 = C 反推
   * 若 C >= L_z1    → Z3 命中部分 = C - L_z1
   * ```
   *
   * 返回值语义（v6.0 明确，消除 v5.0 的歧义）：
   *   `lower` 取**区间下界**并向下取整到块边界 → 用于**记账**参考
   *   `upper` 取**区间上界**            → 用于**决策**（B_mod = upper + margin）
   *
   * 这两个端点方向相反是设计意图：决策要保守（宁可提前），记账要准确。
   *
   * @param {CacheSample} sample
   * @param {string} reason
   * @returns {CachePointEstimate}
   */
  estimate(sample, reason) {
    const { normalized, available } = normalizeCacheReading(sample)
    let lower = 0
    let upper = 0

    if (available && normalized > 0) {
      const lz1 = sample.segP
      if (normalized >= lz1) {
        // P 段被完整覆盖：缓存点至少到 L_z1，最多到 L_z1 + Z3 长度。
        lower = Math.min(normalized, lz1 + sample.segZ3)
        upper = lower
      } else {
        // 部分命中：P 段未被完整覆盖。
        lower = normalized
        upper = normalized
      }
      if (this.blockKnown && this.blockSize > 1) {
        lower = Math.floor(lower / this.blockSize) * this.blockSize
      }
    }

    this.lastLower = lower
    this.lastUpper = upper
    const { margin, bMod } = this.computeModifiableBoundary(sample, lower, upper)

    return {
      lower,
      upper,
      blockSize: this.blockSize,
      blockKnown: this.blockKnown,
      state: this.state,
      bMod,
      margin,
      reason,
    }
  }

  /**
   * 计算可修改边界 B_mod（12.6 的判定表）。
   *
   * | 条件                        | B_mod                        |
   * |-----------------------------|------------------------------|
   * | NORMAL 且 C 远离块边界      | `upper + margin`             |
   * | NORMAL 且 C 接近块边界      | `upper + margin + B`         |
   * | LOW_CONFIDENCE              | `upper + margin + B`         |
   * | TTL_EXPIRED                 | `L_z1 + margin + B`          |
   * | ANOMALY                     | `L_z1 + margin + B`          |
   * | RECALIBRATING               | `upper + margin + B`         |
   * | 块粒度未知                  | `upper + 512`（margin=512）  |
   *
   * `margin = max(B, block_buffer)`（F9）。块粒度未知时 `margin = 512` 且
   * **不再额外 +B**（12.6.1 的统一裁决）。
   *
   * @param {CacheSample} sample
   * @param {number} lower
   * @param {number} upper
   * @returns {{ margin: number, bMod: number }}
   */
  computeModifiableBoundary(sample, lower, upper) {
    if (!this.blockKnown) {
      // 12.6.1 的裁决：块粒度未知时 margin = 512 = 2 * block_buffer，
      // 且**不再额外 +B**。512 取「已知最小块 64 的 8 倍、已知最大块 2048
      // 的 1/4」作为折中。若实测发现块粒度可达 2048，应更新候选集上限并
      // 相应放大 margin。
      const margin = 512
      const safe = Math.min(upper + margin, Math.max(sample.promptTokens, upper + margin))
      const hardSafety = upper + margin
      // 冷启动/低置信仍需要额外保守；但块粒度未知时这个额外量已含在 512 里，
      // 故只在**非** COLD_START 且已知状态为异常时补一个 buffer。
      const extra = this.state === Z2State.ANOMALY ? this.config.blockBuffer : 0
      return { margin, bMod: Math.max(safe, hardSafety) + extra }
    }
    const margin = Math.max(this.blockSize, this.config.blockBuffer)
    const safe = Math.min(upper + margin, sample.promptTokens)

    switch (this.state) {
      case Z2State.NORMAL: {
        // 判定「是否接近块边界」：命中值到下一个块边界的距离 < B/2。
        const distance = this.blockSize - (lower % this.blockSize)
        const nearBoundary = this.blockSize > 1 && distance < this.blockSize / 2
        return { margin, bMod: nearBoundary ? safe + this.blockSize : safe }
      }
      case Z2State.LOW_CONFIDENCE:
      case Z2State.RECALIBRATING:
        return { margin, bMod: safe + this.blockSize }
      case Z2State.TTL_EXPIRED:
      case Z2State.ANOMALY:
        return { margin, bMod: sample.segP + margin + this.blockSize }
      case Z2State.COLD_START:
      default:
        // 冷启动：等同低置信，宁可保守。
        return { margin, bMod: safe + this.blockSize }
    }
  }

  /**
   * 把状态重置回冷启动（适配配置切换时调用）。
   *
   * **不清空块粒度估计**——块粒度是服务商属性，切换配置通常不改变它。
   * 只有显式调用 `resetBlockSize()` 才清。
   */
  resetState() {
    this.state = Z2State.COLD_START
    this.samples = []
    this.zeroStreak = 0
    this.stableStreak = 0
    this.anomalyStreak = 0
  }

  /** 清空块粒度与全部历史（仅在确认块粒度变化时调用）。 */
  resetBlockSize() {
    this.blockSize = 1
    this.blockKnown = false
    this.blockMethod = 'cold'
    this.samples = []
  }

  /**
   * 导出可持久化的快照（会话恢复后不必重新冷启动）。
   * @returns {Record<string, unknown>}
   */
  snapshot() {
    return {
      state: this.state,
      samples: [...this.samples],
      missResiduals: [...this.missResiduals],
      lastPByteHash: this.lastPByteHash,
      lastToolsHash: this.lastToolsHash,
      lastHitAtMs: this.lastHitAtMs,
      anomalyStreak: this.anomalyStreak,
      stableStreak: this.stableStreak,
      zeroStreak: this.zeroStreak,
      blockSize: this.blockSize,
      blockKnown: this.blockKnown,
      blockMethod: this.blockMethod,
      lastLower: this.lastLower,
      lastUpper: this.lastUpper,
      history: this.history.slice(-20),
    }
  }

  /**
   * 从快照恢复。
   * @param {Record<string, unknown>} snapshot
   */
  restore(snapshot) {
    if (typeof snapshot.state === 'string') this.state = snapshot.state
    if (Array.isArray(snapshot.samples)) this.samples = snapshot.samples.filter((v) => typeof v === 'number')
    if (Array.isArray(snapshot.missResiduals)) {
      this.missResiduals = snapshot.missResiduals.filter((v) => typeof v === 'number')
    }
    if (typeof snapshot.lastPByteHash === 'string') this.lastPByteHash = snapshot.lastPByteHash
    if (typeof snapshot.lastToolsHash === 'string') this.lastToolsHash = snapshot.lastToolsHash
    if (typeof snapshot.lastHitAtMs === 'number') this.lastHitAtMs = snapshot.lastHitAtMs
    if (typeof snapshot.anomalyStreak === 'number') this.anomalyStreak = snapshot.anomalyStreak
    if (typeof snapshot.stableStreak === 'number') this.stableStreak = snapshot.stableStreak
    if (typeof snapshot.zeroStreak === 'number') this.zeroStreak = snapshot.zeroStreak
    if (typeof snapshot.blockSize === 'number') this.blockSize = snapshot.blockSize
    if (typeof snapshot.blockKnown === 'boolean') this.blockKnown = snapshot.blockKnown
    if (typeof snapshot.blockMethod === 'string') this.blockMethod = snapshot.blockMethod
    if (typeof snapshot.lastLower === 'number') this.lastLower = snapshot.lastLower
    if (typeof snapshot.lastUpper === 'number') this.lastUpper = snapshot.lastUpper
    if (Array.isArray(snapshot.history)) this.history = snapshot.history.filter((v) => typeof v === 'string')
  }
}

/**
 * 取哈希的前 8 位用于日志（避免日志被长哈希淹没）。
 * @param {string} hash
 * @returns {string}
 */
function short(hash) {
  return hash.length > 8 ? hash.slice(0, 8) : hash
}
