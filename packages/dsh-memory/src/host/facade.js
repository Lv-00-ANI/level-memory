/**
 * 记忆服务门面 —— 把 config / backend / 观测 / 审计串成一个可用的对象。
 *
 * 本文件**不接触任何 `@deepseek-ai/*` 运行时包**，只是一层组合。真正的宿主
 * 绑定在 `index.js` 里做。这样拆分的原因：门面可以用 `node --test` 直接
 * 测（不需要起 DSH 实例），而宿主绑定层薄到可以人工审阅。
 *
 * @module
 */

import { join } from 'node:path'
import { FEATURE_NAMES } from '../contracts/index.js'
import { MemoryService } from '../backend/service.js'
import { SqliteStore } from '../backend/sqlite.js'
import { InjectionSlot } from '../core/slot.js'
import { Z2Observer } from '../core/z2.js'
import { FeatureRegistry } from '../features/index.js'
import { Auditor } from './auditor.js'
import { ConfigManager } from './config.js'

/**
 * 记忆门面。
 */
export class MemoryFacade {
  /**
   * @param {object} options
   * @param {string} options.dataDir 数据目录。
   * @param {string} [options.configPath] 显式配置路径。
   * @param {(level: string, message: string, detail?: unknown) => void} [options.log]
   * @param {(name: string) => string | undefined} [options.env]
   */
  constructor(options) {
    /** @type {string} */
    this.dataDir = options.dataDir
    /** @type {(level: string, message: string, detail?: unknown) => void} */
    this.log = options.log ?? (() => {})
    /** @type {(name: string) => string | undefined} */
    this.env = options.env ?? ((name) => process.env[name])
    /** @type {ConfigManager} */
    this.config = new ConfigManager({ dataDir: options.dataDir, configPath: options.configPath })
    /** @type {SqliteStore | null} */
    this.store = null
    /** @type {MemoryService | null} */
    this.memory = null
    /** @type {Auditor | null} */
    this.auditor = null
    /** @type {Z2Observer} */
    this.observer = new Z2Observer()
    /** @type {InjectionSlot} */
    this.slot = null
    /** @type {number} */
    this.turn = 0
    /** @type {string | null} */
    this.lastSnapshotId = null
    /** @type {string} */
    this.sessionKey = ''
    /** @type {string} */
    this.workspaceKey = ''
    /** @type {Map<string, { state: string, reason?: string }>} */
    this.featureStates = new Map()
    /** @type {FeatureRegistry | null} 六项增强的统一装载器。 */
    this.features = null
    /** @type {Record<string, unknown> | null} 上一轮的组装快照。 */
    this.previousSnapshot = null
    /** @type {string} 当前 S0 摘要。 */
    this.digestText = ''
    /** @type {string} 当前 S1 状态。 */
    this.stateText = ''
    /** @type {Array<{ name: string, state: string, reason?: string }>} */
    this.startupWarnings = []
  }

  /**
   * 启动：读配置、开库、建审计。
   * @returns {void}
   */
  start() {
    const config = this.config.load()
    this.config.watch()
    const storage = /** @type {Record<string, unknown>} */ (config.storage ?? {})
    const dbDir = typeof storage.dir === 'string' && storage.dir.length > 0 ? storage.dir : this.dataDir
    const dbPath = join(dbDir, 'memory.db')

    try {
      this.store = new SqliteStore({ path: dbPath }).open()
      this.memory = new MemoryService({ store: this.store })
    } catch (error) {
      // 数据库打不开不是致命错误：记忆功能降级为不可用，插件仍应让宿主继续运行。
      this.startupWarnings.push({
        name: 'backend',
        state: 'unavailable',
        reason: `cannot open memory database at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      })
    }

    const auditorConfig = /** @type {Record<string, unknown>} */ (config.auditor ?? {})
    const auditorDir = typeof auditorConfig.dir === 'string' && auditorConfig.dir.length > 0
      ? auditorConfig.dir
      : join(this.dataDir, 'audit')
    this.auditor = new Auditor({ dir: auditorDir, enabled: auditorConfig.enabled !== false })
    const init = this.auditor.init()
    if (init.warning !== undefined) {
      this.startupWarnings.push({ name: 'auditor', state: 'degraded', reason: init.warning })
    }

    this.applyConfig(config)
    this.auditor.append('config', { generation: this.config.generation, path: this.config.configPath })

    // 六项增强：全部装载但默认关闭。`activateAll` 永不抛错——每一项的失败
    // 只让它自己进入 unavailable，其他功能不受影响。
    this.features = new FeatureRegistry({
      log: (level, message, detail) => this.log(level, message, detail),
      nowTurns: () => this.turn,
      env: (name) => this.env(name),
      dataDir: this.dataDir,
      audit: async (summary) => {
        this.auditor?.append('feature', { summary })
      },
    })
    // 不 await：激活是异步的（可能涉及 I/O），但插件装载不应被它阻塞。
    // 激活结果通过 featureStates 异步可见，memory_stats 会如实反映。
    void this.features.activateAll(/** @type {Record<string, unknown>} */ (config.features ?? {})).then((states) => {
      for (const [featureName, state] of Object.entries(states)) {
        this.featureStates.set(featureName, /** @type {any} */ (state))
      }
    })

    this.config.onChange((next) => {
      this.applyConfig(next)
      this.auditor?.append('config', { generation: this.config.generation, path: this.config.configPath })
      void this.features?.reconfigure(/** @type {Record<string, unknown>} */ (next.features ?? {})).then((states) => {
        for (const [featureName, state] of Object.entries(states)) {
          this.featureStates.set(featureName, /** @type {any} */ (state))
        }
      })
    })
  }

  /**
   * 应用配置到运行时对象。
   *
   * 关键约束：**只重建被配置驱动的对象**（槽、观测器参数），不重建记忆库与
   * 审计器——那两者的状态（rev 水位、哈希链）不属于配置，重建会丢数据。
   *
   * @param {Record<string, unknown>} config
   */
  applyConfig(config) {
    const injection = /** @type {Record<string, any>} */ (config.injection ?? {})
    const slotConfig = injection.slot ?? {}
    this.slot = new InjectionSlot({
      maxTokensPerInjection: slotConfig.maxTokensPerInjection ?? 512,
      maxTokensTotal: slotConfig.maxTokensTotal ?? 2048,
      maxInjectionsPerTurn: slotConfig.maxInjectionsPerTurn ?? 3,
      slotBreakTokens: slotConfig.slotBreakTokens ?? 2048,
      minValueThreshold: slotConfig.minValueThreshold ?? 0.45,
    })

    const observerConfig = /** @type {Record<string, any>} */ (config.observer ?? {})
    if (observerConfig.enabled !== false) {
      // 保留块粒度与样本历史：改阈值不该让已学到的粒度作废。
      const previous = this.observer.snapshot()
      this.observer = new Z2Observer({
        nMin: observerConfig.nMin,
        m: observerConfig.m,
        blockBuffer: observerConfig.blockBuffer,
        blockCandidates: observerConfig.blockCandidates,
        ttlMs: observerConfig.ttlMs,
        fixedMissMax: observerConfig.fixedMissMax,
      })
      this.observer.restore(previous)
    }
  }

  /**
   * 递增轮次。
   * @returns {number}
   */
  nextTurn() {
    this.turn += 1
    return this.turn
  }

  /**
   * 生成一个快照标识。
   *
   * 用 `turn + 单调计数` 而不是 UUID：同一轮内必须唯一，跨轮必须可比较，
   * 且要能被人读。UUID 会让审计日志难以人工核对。
   *
   * @returns {string}
   */
  newSnapshotId() {
    const id = `t${this.turn}`
    this.lastSnapshotId = id
    return id
  }

  /** 停止：关库、停监听、释放全部 feature（幂等）。 */
  stop() {
    this.config.unwatch()
    void this.features?.deactivateAll()
    this.features = null
    this.store?.close()
    this.store = null
    this.memory = null
  }

  /**
   * 汇总统计，供 `memory_stats` 工具输出。
   *
   * 六项增强按 `FEATURE_NAMES` 的固定顺序输出（不是 Map 遍历顺序），保证
   * 同一状态下报告逐字节稳定。
   *
   * @returns {Record<string, unknown>}
   */
  describe() {
    const memory = this.memory
    const config = this.config.describe()
    /** @type {Record<string, unknown>} */
    const features = {}
    for (const featureName of FEATURE_NAMES) {
      features[featureName] = this.featureStates.get(featureName) ?? { state: 'disabled' }
    }
    return {
      service: {
        version: 1,
        turn: this.turn,
        sessionKey: this.sessionKey,
        workspaceKey: this.workspaceKey,
      },
      storage: memory === null
        ? { state: 'unavailable', reason: 'memory database is not open' }
        : { state: 'ok', ...memory.stats() },
      recall: {
        tier: /** @type {Record<string, any>} */ (this.config.current.recall ?? {}).tier ?? 'fts',
        note: 'fts is keyword matching (CJK bigram + BM25), not semantic recall',
      },
      observer: this.observer.snapshot(),
      slot: {
        gen: this.slot.gen,
        items: this.slot.items.length,
        tokens: this.slot.tokens,
        remaining: this.slot.remaining,
        consumedTokens: this.slot.consumedTokens,
        churnedTokens: this.slot.churnedTokens,
      },
      auditor: this.auditor?.describe() ?? { enabled: false },
      features,
      warnings: this.startupWarnings,
      config,
    }
  }
}
