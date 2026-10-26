/**
 * 特征开关契约 —— 六项增强的统一接口与三态纪律。
 *
 * ## 三态纪律（本项目最硬的一条纪律）
 *
 * 每个 feature 在任何时刻只有四种状态之一：
 *
 *   disabled     用户明确关闭（`enabled: false`）。静默，不报告。
 *   ok           完全可用。
 *   degraded     能用，但有已知损失（**必须给出 reason**）。允许继续工作。
 *   unavailable  不能用（**必须给出 reason**）。**绝不允许伪装成 ok。**
 *
 * 这条纪律是 harness 三态接口约定（06-记忆系统 §1.2「不许把不可区分压成
 * 有问题」）的**对偶**：也不许把不可用压成可用。用户看到 `ok` 就应该能确定
 * 这个能力真的在工作；看到 `degraded` 就应该知道损失了什么。
 *
 * 反面例子（真实会发生的）：onnx 模型没下载，召回退化为关键词。如果这时报
 * `ok`，用户会以为语义召回在工作，直到某次检索莫名其妙地不准——**这比一开始
 * 就说明「语义召回不可用」糟糕得多**。
 *
 * `memory_stats` 工具必须逐 feature 回显真实状态，不得美化。
 *
 * ## 六项增强（全部默认关闭）
 *
 * | 名称             | 作用                                     | 关闭时的行为           |
 * |------------------|------------------------------------------|------------------------|
 * | `rTakeover`      | R 段批对齐重排                           | 只记录 I3 违规，不改历史 |
 * | `pPin`           | P 段钉住（冻结系统提示前缀）             | 只检测漂移，不干预       |
 * | `embeddingApi`   | 外部 API 向量召回                        | 只用 FTS/BM25           |
 * | `embeddingLocal` | 本地 onnx 向量召回                       | 只用 FTS/BM25           |
 * | `llmExtraction`  | LLM 驱动的记忆抽取                       | 只用规则化抽取           |
 * | `decay`          | 记忆权重衰减                             | 所有权重恒为 1.0         |
 *
 * @module
 */

/**
 * 六项增强能力的稳定名称。顺序即报告顺序（确定性来源之一）。
 * @typedef {'rTakeover'|'pPin'|'embeddingApi'|'embeddingLocal'|'llmExtraction'|'decay'} FeatureName
 */

/** 全部 feature 名称，顺序即报告顺序。 */
export const FEATURE_NAMES = /** @type {const} */ ([
  'rTakeover',
  'pPin',
  'embeddingApi',
  'embeddingLocal',
  'llmExtraction',
  'decay',
])

/**
 * feature 激活状态。
 *
 * @typedef {{ state: 'disabled' }} FeatureDisabled
 * @typedef {{ state: 'ok' }} FeatureOk
 * @typedef {{ state: 'degraded', reason: string }} FeatureDegraded
 * @typedef {{ state: 'unavailable', reason: string }} FeatureUnavailable
 * @typedef {FeatureDisabled | FeatureOk | FeatureDegraded | FeatureUnavailable} FeatureState
 */

/**
 * feature 可见的宿主上下文切片 —— **故意极窄**。
 *
 * 窄接口是隔离的手段，不是风格偏好：feature 拿不到 `ctx` 全量，就拿不到
 * 别的 feature 的内部状态，也就无法产生隐式耦合。一个 feature 想依赖另一个
 * feature 的产物，就必须走 `contracts/` 里公开的类型，而这会被 code review
 * 和 `test/architecture.spec.js` 看见。
 *
 * ## 可选能力为什么用 `undefined` 而不是抛错
 *
 * 每一项可选能力都对应一个"宿主可能不提供"的事实（没有 onnx 运行时、
 * 没有 compaction 服务、没有 section 重注册入口）。用 `undefined` 表达
 * **能力缺失**，让 feature 自己决定是降级还是不可用；抛错会把"环境差异"
 * 变成"程序缺陷"，而两者需要完全不同的处置。
 *
 * @typedef {object} FeatureContext
 * @property {(level: 'debug'|'info'|'warn'|'error', message: string, detail?: unknown) => void} log
 *   结构化日志。实现方负责脱敏与限流。
 * @property {() => number} nowTurns
 *   当前会话的轮次计数（**不是**挂钟时间）。用轮次而非时间是确定性的前提：
 *   同一轨迹重放时轮次序列相同，时钟序列不同。
 * @property {(name: string) => string | undefined} env
 *   只读环境变量读取（用于 `apiKeyEnv` 这类「只存变量名、不落盘明文」的配置）。
 * @property {string} dataDir 本插件数据目录的绝对路径。
 * @property {(summary: string, detail?: unknown) => Promise<void>} audit
 *   写一条审计记录。feature 的每个**影响 prompt 字节或记忆状态**的动作都必须
 *   调用它（不变式 I8）。
 * @property {any} [store] 已打开的 sqlite 存储（向量索引与衰减需要写库）。
 * @property {any} [memory] 记忆服务（store/recall 接口）。
 * @property {any} [llm] 宿主 LLM 能力：`{ complete(prompt: string): Promise<string> }`。
 *   由入口按当前轮路由注入；缺失时 llmExtraction 报 `unavailable`。
 * @property {((order: number) => Promise<{ ok: boolean, detail?: string }>) } [reorderPreamble]
 *   重注册记忆 preamble 的 order；缺失时 pPin 退化为「只检测」。
 * @property {any} [compactRegion] 宿主 `ctx.compaction.compactRegion` 的绑定。
 * @property {(() => any[]) } [surfaceNodes]
 *   读取当前会话 surface 节点（`{ seq, type, toolCalls? }`）。
 * @property {((text: string) => Promise<number[]>) } [tokenizer]
 *   模型词表的 BPE 分词器；缺失时 embeddingLocal 报 `unavailable`（并说明缺的正是它）。
 * @property {(texts: readonly string[], purpose?: 'query'|'document') => Promise<Float32Array[]>} [embedQuery]
 *   把查询文本转成向量（由当前生效的向量档提供）。
 */

/**
 * feature 模块契约。
 *
 * **铁律**：feature 之间零互相 import，只通过本文件与 `contracts/index.js`
 * 的接口通信。任一 feature 激活失败只降级它自己，插件整体继续运行。
 * `test/features-isolation.spec.js` 逐个验证「关闭任一 feature 后其余全绿」。
 *
 * @template {unknown} C
 * @typedef {object} FeatureModule
 * @property {FeatureName} name 稳定名称。
 * @property {(ctx: FeatureContext, cfg: C) => Promise<FeatureState>} activate
 *   读取 `features.<name>` 配置，决定是否激活，返回**真实**状态。
 *   约定：`cfg` 为 `undefined` 或 `cfg.enabled !== true` 时直接返回
 *   `{ state: 'disabled' }`，且不触碰任何资源。
 * @property {() => Promise<void>} deactivate 释放全部资源；**必须幂等**。
 * @property {(ctx: FeatureContext, cfg: C) => Promise<FeatureState>} [reconfigure]
 *   配置热更新时调用。缺省语义为 `deactivate()` 后 `activate()`，
 *   需要保留内部状态的 feature 可以自己实现增量更新。
 */

/**
 * 判断一个 feature 状态是否表示「在提供能力」。
 * @param {FeatureState | undefined} state
 * @returns {boolean}
 */
export function isServing(state) {
  return state?.state === 'ok' || state?.state === 'degraded'
}

/**
 * 判断一个 feature 状态是否需要向用户报告。
 *
 * `disabled` 不需要报告（用户自己关的）；`ok` 不需要报告（正常）。
 * @param {FeatureState | undefined} state
 * @returns {boolean}
 */
export function isReportable(state) {
  return state?.state === 'degraded' || state?.state === 'unavailable'
}

/**
 * 规范化一个 feature 状态 —— 防御 feature 实现返回畸形值。
 *
 * 为什么需要它：feature 是**可独立替换**的模块，可能由第三方提供。如果某个
 * 实现返回 `{ state: 'degraded' }` 却没有 reason，上层直接展示就会出现一个
 * 无法解释的降级状态，用户无从修复。这里统一补齐 reason，把「信息缺失」
 * 变成一个**可见的**缺陷而不是沉默的缺陷。
 *
 * @param {FeatureName} name
 * @param {unknown} raw
 * @returns {FeatureState}
 */
export function normalizeFeatureState(name, raw) {
  if (raw === null || typeof raw !== 'object') {
    return { state: 'unavailable', reason: `feature \`${name}\` returned a non-object state` }
  }
  const node = /** @type {{ state?: unknown, reason?: unknown }} */ (raw)
  const reason = node.reason
  switch (node.state) {
    case 'disabled':
      return { state: 'disabled' }
    case 'ok':
      return { state: 'ok' }
    case 'degraded':
    case 'unavailable':
      return {
        state: node.state,
        reason: typeof reason === 'string' && reason.length > 0
          ? reason
          : `feature \`${name}\` reported \`${node.state}\` without a reason (this is a defect in the feature)`,
      }
    default:
      return {
        state: 'unavailable',
        reason: `feature \`${name}\` returned unknown state ${JSON.stringify(node.state)}`,
      }
  }
}

/**
 * 把一个 feature 的激活异常转换为 `unavailable` 状态。
 *
 * **这是 fail-open 的实现点**：任一 feature 抛错不得让插件整体失败，只让它
 * 自己进入 `unavailable`，原因如实记录。
 *
 * @param {FeatureName} name
 * @param {unknown} error
 * @returns {FeatureUnavailable}
 */
export function unavailableFromError(name, error) {
  const message = error instanceof Error ? error.message : String(error)
  return { state: 'unavailable', reason: `feature \`${name}\` failed to activate: ${message}` }
}
