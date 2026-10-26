/**
 * 路由追踪 —— 记住"当前会话正在用哪个 provider/model"。
 *
 * ## 为什么需要它
 *
 * 记忆抽取要**复用会话当前正在用的模型**，而不是让用户再配一套凭据。
 * DSH 的 `ctx.llm.stream({ provider, model, messages })` 要求显式给出
 * provider 与 model，所以我们必须知道当前路由是什么。
 *
 * ## 从哪里拿
 *
 * `agent/request` 是 waterfall 事件，`next()` 返回本轮最终的 `LlmCallConfig`
 * （含 `provider` 与 `model`）。订阅它、调 `next()`、记录、原样返回——
 * 这是**唯一**能拿到"实际生效路由"的地方。
 *
 * 为什么不用 `agentDefaultModel.currentSelection()`：那是**默认**选择，而
 * 会话可能已经覆盖它（用户在 GUI 里换过模型）。读默认值会让抽取调用跑到
 * 错误的模型上——那不会报错，只是花了不该花的钱，或者用了不支持的能力。
 *
 * ## 为什么按 agent 分别记录
 *
 * 一个进程里可能同时有多个 agent（主会话 + 子代理）。它们的路由可以不同。
 * 用一个全局变量会让子代理的抽取调用打到主会话的模型上。
 *
 * @module
 */

/**
 * 一组路由信息。
 *
 * @typedef {object} Route
 * @property {string} provider
 * @property {string} model
 * @property {number} at 记录时刻（毫秒）。仅用于诊断，不参与决策。
 */

export class RouteTracker {
  constructor() {
    /**
     * agent → 路由。
     *
     * 用 `WeakMap` 而不是 `Map`：agent 被销毁后条目自动释放，不需要手动清理。
     * 长会话里 agent 可能反复创建，`Map` 会缓慢泄漏。
     *
     * @type {WeakMap<object, Route>}
     */
    this.byAgent = new WeakMap()
    /** @type {Route | null} 最近一次见到的路由（兜底用）。 */
    this.last = null
  }

  /**
   * 记录一个 agent 的路由。
   *
   * @param {object | undefined} agent
   * @param {unknown} config `LlmCallConfig` 或任何带 provider/model 的对象。
   * @returns {Route | null} 记录下来的路由；参数不合法时返回 null。
   */
  remember(agent, config) {
    if (config === null || typeof config !== 'object') return null
    const node = /** @type {{ provider?: unknown, model?: unknown }} */ (config)
    if (typeof node.provider !== 'string' || node.provider.length === 0) return null
    if (typeof node.model !== 'string' || node.model.length === 0) return null
    /** @type {Route} */
    const route = { provider: node.provider, model: node.model, at: Date.now() }
    if (agent !== null && typeof agent === 'object') this.byAgent.set(agent, route)
    this.last = route
    return route
  }

  /**
   * 取某个 agent 的路由，退回到最近一次见到的。
   *
   * @param {object} [agent]
   * @returns {Route | null}
   */
  get(agent) {
    if (agent !== null && typeof agent === 'object') {
      const route = this.byAgent.get(agent)
      if (route !== undefined) return route
    }
    return this.last
  }

  /** 清空（幂等）。 */
  clear() {
    this.byAgent = new WeakMap()
    this.last = null
  }
}
