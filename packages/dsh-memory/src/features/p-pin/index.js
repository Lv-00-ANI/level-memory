/**
 * `pPin` —— P 段钉住。
 *
 * ## 目的
 *
 * 默认档只能**检测** P 段漂移（哪个 section 变了），不能阻止它。开启本项
 * 后，把我们的 preamble section 放到系统提示最前，并登记一份「允许漂移」
 * 的 section 名单；名单外的 section 一旦变化即告警。
 *
 * ## 为什么不做 `complete: true` 独占
 *
 * DSH 的 `PromptSection` 支持 `complete: true`，声明它之后该 section 会成为
 * **整个**系统提示。这确实能做到"P 段绝对稳定"，但代价是**打掉所有其他
 * 插件的提示贡献**——harness 身份句、工具使用指南、技能目录、人格设定全部
 * 消失。那个代价远高于缓存收益，因此本 feature 明确不提供这条路径。
 *
 * ## 当前状态
 *
 * 骨架就位。真正的顺序调整需要修改 Cordis 补丁层的 order 值（配置态），
 * 而运行期注册的 order 已经固定。Phase 3 会提供"随配置重注册"的实现。
 */

import { unavailableFromError } from '../../contracts/index.js'

/** @type {import('../contracts/index.js').FeatureName} */
export const name = 'pPin'

/**
 * @param {import('../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, position?: string, excludeSections?: string[] } | undefined} cfg
 * @returns {Promise<import('../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    return {
      state: 'unavailable',
      reason:
        'pPin requires re-registering the preamble section with a different order, which this build does not implement yet (Phase 3). ' +
        'P-segment drift is still detected and reported.',
    }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {}
