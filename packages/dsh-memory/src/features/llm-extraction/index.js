/**
 * `llmExtraction` —— LLM 驱动的记忆抽取。
 *
 * ## 为什么默认关闭
 *
 * 它会给每一轮增加**一次额外的模型调用**。这与"纯本地零外部调用"的默认档
 * 契约直接冲突，因此必须显式开启。
 *
 * ## 复用当前路由，不引入第二套凭据
 *
 * `reuseRoute: true`（默认）时，抽取调用走当前轮已经在用的 provider/model。
 * 这让用户不需要为了记忆功能再配一份 API key——MemOS 的 DSH 适配器验证过
 * 这条路径可行。
 *
 * ## 抽取结果必须可追溯
 *
 * 抽出的每条记忆都带 `source: { turn, seq }`。这既是审计要求（I8），也是
 * 用户能回答"这条记忆是从哪句话来的"的前提。**没有出处的记忆不该被信任。**
 *
 * ## 当前状态
 *
 * 骨架就位。规则化抽取（`extraction.rules`）已在默认档工作，不依赖本项。
 */

import { unavailableFromError } from '../../contracts/index.js'

/** @type {import('../contracts/index.js').FeatureName} */
export const name = 'llmExtraction'

/**
 * @param {import('../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, reuseRoute?: boolean } | undefined} cfg
 * @returns {Promise<import('../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    return {
      state: 'unavailable',
      reason:
        'llmExtraction requires a model call per turn and is not implemented in this build (Phase 3). ' +
        'Rule-based extraction is active and needs no model call.',
    }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {}
