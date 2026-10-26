/**
 * `rTakeover` —— R 段批对齐重排。
 *
 * ## 为什么默认关闭
 *
 * 这是六项增强里**最需要谨慎**的一项。DSH 的 R 段（会话历史）由框架逐条
 * append，我们不改它，只能**观测** I3 违规。开启本项意味着用
 * `surfaceOp: { op: 'replace' }` 主动重写历史分段点。
 *
 * 而 DSH 的 KV cache 语义明确写着：**replace 会从第一个被遮蔽的消息起
 * 失效**。也就是说，重排本身就付一次整段失效的代价。
 *
 * 因此本 feature 的核心设计约束是 **"只在本来就要变异的轮次顺手做"**：
 * 只有当本轮已经因为 compaction / Z4 转移 / S0 重建而必须付一次变异代价时，
 * 才顺便把 R 重排成批对齐形式。**绝不主动制造一次失效去换取未来的收益**——
 * 那笔账算不平。
 *
 * ## 当前状态
 *
 * 骨架已就位，`activate()` 在开关关闭时立即返回 `disabled` 且不触碰任何
 * 资源。真正执行重排需要宿主提供 surface 写入能力，那一步在 Phase 3 实现。
 */

import { unavailableFromError } from '../../contracts/index.js'

/** @type {import('../contracts/index.js').FeatureName} */
export const name = 'rTakeover'

/**
 * 激活。
 *
 * @param {import('../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, trigger?: string, streakThreshold?: number, thetaBreakRatio?: number } | undefined} cfg
 * @returns {Promise<import('../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    // Phase 3 会在这里建立 surface 写入能力检测。
    // 现在明确报告"未就绪"，而不是假装在工作——三态纪律的核心。
    return {
      state: 'unavailable',
      reason:
        'rTakeover requires surface replacement capability, which this build does not implement yet (Phase 3). ' +
        'I3 violations are still observed and recorded in the audit log.',
    }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {}
