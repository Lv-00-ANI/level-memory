/**
 * `embeddingApi` —— 外部 API 向量召回。
 *
 * ## 设计要点
 *
 * - **凭据只从环境变量读**：配置里存的是变量名（`apiKeyEnv`），不是密钥本身。
 *   这保证配置文件可以安全地被纳入版本控制或分享。
 * - **失败即降级**：请求失败 / 超时 / 维度不符时，召回退回 FTS，并把状态报成
 *   `degraded` 或 `unavailable`，绝不报 `ok`。
 * - **不重试**：MemOS 的成熟结论——畸形响应重试没有收益，只会放大延迟。
 * - **维度变化即重建索引**：换模型意味着旧向量全部失效，必须清表重嵌，
 *   并在审计里留痕。静默混用不同维度的向量会让相似度计算失去意义。
 *
 * ## 当前状态
 *
 * 骨架就位，开关关闭时不触碰网络。HTTP 调用与索引重建在 Phase 3 实现。
 */

import { unavailableFromError } from '../../contracts/index.js'

/** @type {import('../contracts/index.js').FeatureName} */
export const name = 'embeddingApi'

/**
 * @param {import('../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, baseURL?: string, apiKeyEnv?: string, model?: string, timeoutMs?: number } | undefined} cfg
 * @returns {Promise<import('../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    if (typeof cfg.baseURL !== 'string' || cfg.baseURL.length === 0) {
      return { state: 'unavailable', reason: 'embeddingApi.enabled is true but baseURL is empty' }
    }
    if (typeof cfg.apiKeyEnv !== 'string' || cfg.apiKeyEnv.length === 0) {
      return { state: 'unavailable', reason: 'embeddingApi.enabled is true but apiKeyEnv is empty (the config stores an env var name, never the key itself)' }
    }
    const key = ctx.env(cfg.apiKeyEnv)
    if (key === undefined || key.length === 0) {
      return { state: 'unavailable', reason: `embeddingApi.apiKeyEnv names \`${cfg.apiKeyEnv}\` but that environment variable is not set` }
    }
    return {
      state: 'unavailable',
      reason: 'embeddingApi configuration is valid but the HTTP embedding client is not implemented in this build (Phase 3)',
    }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {}
