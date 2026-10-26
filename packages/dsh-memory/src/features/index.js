/**
 * Feature 注册表 —— 六项增强的统一装载器。
 *
 * ## 一条铁律的落地
 *
 * 「任一 feature 加载失败只降级它自己，插件整体继续运行」。
 *
 * 实现方式：每个 feature 的 `activate()` 都包在 try/catch 里，异常被转成
 * `unavailable` 状态。**没有任何一条路径会让异常向上冒泡**。
 *
 * ## 为什么失败是"可预期"而不是"意外"
 *
 * 六项增强里有五项依赖外部条件（surface 写入能力、onnx 运行时、API 凭据、
 * 模型路由）。这些条件在多数部署里都不满足。因此"激活失败"是**常规路径**
 * 而不是异常路径，必须有一致的表达方式——这就是三态里的 `unavailable`。
 *
 * 如果把激活失败当成意外（抛错 / 静默忽略），就会得到两种坏结果：要么整机
 * 不可用，要么用户以为功能在工作。
 *
 * @module
 */

import { FEATURE_NAMES, normalizeFeatureState, unavailableFromError } from '../contracts/index.js'
import * as rTakeover from './r-takeover/index.js'
import * as pPin from './p-pin/index.js'
import * as embeddingApi from './embedding-api/index.js'
import * as embeddingLocal from './embedding-local/index.js'
import * as llmExtraction from './llm-extraction/index.js'
import * as decay from './decay/index.js'

/**
 * 名称 → 模块的映射。
 *
 * 顺序与 `FEATURE_NAMES` 一致，报告时按 `FEATURE_NAMES` 输出以保证确定性。
 *
 * @type {Record<string, { name: string, activate: Function, deactivate?: Function }>}
 */
const MODULES = {
  rTakeover,
  pPin,
  embeddingApi,
  embeddingLocal,
  llmExtraction,
  decay,
}

/**
 * 全部 feature 的统一管理器。
 */
export class FeatureRegistry {
  /**
   * @param {import('../contracts/index.js').FeatureContext} ctx
   */
  constructor(ctx) {
    /** @type {import('../contracts/index.js').FeatureContext} */
    this.ctx = ctx
    /** @type {Map<string, import('../contracts/index.js').FeatureState>} */
    this.states = new Map()
    /** @type {Map<string, unknown>} 各 feature 的配置快照，便于热更新比对。 */
    this.configs = new Map()
    /** @type {((featureName: string, state: import('../contracts/index.js').FeatureState) => void) | null} */
    this.onActivated = null
  }

  /**
   * 按配置激活全部 feature。
   *
   * @param {Record<string, unknown>} featuresConfig `config.features`
   * @returns {Promise<Record<string, import('../contracts/index.js').FeatureState>>}
   */
  async activateAll(featuresConfig) {
    for (const featureName of FEATURE_NAMES) {
      await this.activateOne(featureName, featuresConfig?.[featureName])
    }
    return this.snapshot()
  }

  /**
   * 激活单个 feature。**永不抛错**。
   *
   * @param {string} featureName
   * @param {unknown} cfg
   * @returns {Promise<import('../contracts/index.js').FeatureState>}
   */
  async activateOne(featureName, cfg) {
    const module = MODULES[featureName]
    if (module === undefined) {
      const state = { state: 'unavailable', reason: `no module registered for feature \`${featureName}\`` }
      this.states.set(featureName, state)
      return state
    }
    const normalizedConfig = /** @type {any} */ (cfg ?? { enabled: false })
    this.configs.set(featureName, structuredClone(normalizedConfig))

    let raw
    try {
      raw = await module.activate(this.ctx, normalizedConfig)
    } catch (error) {
      // 兜底：即使 feature 自己忘了 try/catch，这里也必须接住。
      raw = unavailableFromError(/** @type {any} */ (featureName), error)
    }
    const state = normalizeFeatureState(/** @type {any} */ (featureName), raw)
    this.states.set(featureName, state)
    // 激活完成后，把"有运行时句柄"的事实通知宿主。门面据此取走具体对象
    // （EmbeddingClient / DecayScheduler / Extractor）。
    //
    // 为什么用回调而不是让门面轮询 `isServing()`：`isServing` 只说明"能用"，
    // 门面还需要**具体对象**才能驱动它。让 feature 通过模块级 `getActive()`
    // 暴露对象、门面在回调里取走，是最简单且不引入循环依赖的做法。
    if (typeof this.onActivated === 'function') {
      try {
        this.onActivated(featureName, state)
      } catch {
        // 回调失败不影响 feature 状态本身。
      }
    }
    return state
  }

  /**
   * 注册"激活完成"回调。
   * @param {(featureName: string, state: import('../contracts/index.js').FeatureState) => void} callback
   */
  setActivatedListener(callback) {
    this.onActivated = callback
  }

  /**
   * 配置热更新：只重新激活**配置发生变化**的 feature。
   *
   * 为什么不是全部重激活：重激活意味着 `deactivate()` 后 `activate()`，
   * 对于已经在工作的 feature 会造成不必要的抖动（例如向量索引被清空重建）。
   *
   * @param {Record<string, unknown>} featuresConfig
   * @returns {Promise<Record<string, import('../contracts/index.js').FeatureState>>}
   */
  async reconfigure(featuresConfig) {
    for (const featureName of FEATURE_NAMES) {
      const next = /** @type {any} */ (featuresConfig?.[featureName] ?? { enabled: false })
      const previous = /** @type {any} */ (this.configs.get(featureName) ?? { enabled: false })
      if (JSON.stringify(next) === JSON.stringify(previous)) continue
      await this.deactivateOne(featureName)
      await this.activateOne(featureName, next)
    }
    return this.snapshot()
  }

  /**
   * **强制**重新激活全部 feature，不管配置有没有变。
   *
   * 与 `reconfigure()` 的区别：后者只重跑配置变了的项（避免无意义抖动），
   * 而本方法用于**能力晚到**的场景——配置没变，但 feature 激活时看到的
   * 宿主能力变了（例如 `pPin` 需要 `reorderPreamble`，它只有在贡献注册
   * 完成后才存在）。
   *
   * 不重新激活的后果：那个 feature 会永远停在第一次激活时的判断上，而那个
   * 判断在当时是正确的——所以看起来完全合理，只是之后再也不会更新。
   *
   * @param {Record<string, unknown>} featuresConfig
   * @returns {Promise<Record<string, import('../contracts/index.js').FeatureState>>}
   */
  async reactivateAll(featuresConfig) {
    for (const featureName of FEATURE_NAMES) {
      await this.deactivateOne(featureName)
      // 清掉配置快照，让 activateOne 重新记录——否则下次 reconfigure 会
      // 误判"配置没变"而跳过。
      this.configs.delete(featureName)
      await this.activateOne(featureName, /** @type {any} */ (featuresConfig?.[featureName] ?? { enabled: false }))
    }
    return this.snapshot()
  }

  /**
   * 释放单个 feature（幂等，永不抛错）。
   * @param {string} featureName
   */
  async deactivateOne(featureName) {
    const module = MODULES[featureName]
    try {
      await module?.deactivate?.()
    } catch {
      // 释放失败不阻断卸载流程。
    }
  }

  /** 释放全部（幂等）。 */
  async deactivateAll() {
    for (const featureName of FEATURE_NAMES) {
      await this.deactivateOne(featureName)
    }
    this.states.clear()
  }

  /**
   * 当前状态快照（按 `FEATURE_NAMES` 顺序，保证报告确定性）。
   * @returns {Record<string, import('../contracts/index.js').FeatureState>}
   */
  snapshot() {
    /** @type {Record<string, import('../contracts/index.js').FeatureState>} */
    const out = {}
    for (const featureName of FEATURE_NAMES) {
      out[featureName] = this.states.get(featureName) ?? { state: 'disabled' }
    }
    return out
  }
}
