/**
 * `embeddingLocal` —— 本地 onnx 向量召回。
 *
 * ## 与 embeddingApi 为什么必须分开
 *
 * 两者的**失败模式截然不同**：
 *   - api 档失败通常是凭据或网络问题，用户改配置即可修复；
 *   - local 档失败可能是 `onnxruntime-node` 未安装（原生模块，需要批准构建
 *     脚本）、模型文件未下载、或 sha256 校验不符。
 *
 * 分开之后，两种降级原因可以分别报告，用户能知道自己该修哪一样。合成一项
 * 会得到一个"向量不可用但不知道为什么"的状态——那是不可维护的。
 *
 * ## 模型获取的安全约束
 *
 * 照 DSH `dsh-experimental-speech-to-text-sensevoice` 的既定做法：模型用
 * `runtime/assets.json` 声明 `url` / `bytes` / `sha256`，按需下载并校验。
 *
 * - `autoDownload: false` 时**绝不联网**；
 * - 校验不符即 `unavailable`，**绝不使用坏模型**——用坏模型算出的向量会让
 *   检索结果看起来合理但实际错误，比直接报错危险得多。
 *
 * ## 当前状态
 *
 * 骨架就位，开关关闭时不触碰文件系统与网络。
 */

import { unavailableFromError } from '../../contracts/index.js'

/** @type {import('../contracts/index.js').FeatureName} */
export const name = 'embeddingLocal'

/**
 * @param {import('../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, model?: string, autoDownload?: boolean } | undefined} cfg
 * @returns {Promise<import('../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    return {
      state: 'unavailable',
      reason:
        'embeddingLocal requires the onnxruntime-node native module and a verified ONNX model, neither of which this build bundles (Phase 3). ' +
        'Recall falls back to keyword matching.',
    }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {}
