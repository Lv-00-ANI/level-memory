/**
 * 贡献管理器 —— 把"注册 prompt 贡献"这件事从入口文件里抽出来。
 *
 * ## 为什么需要单独一件东西
 *
 * `index.js` 原本直接调用 `ctx.systemPrompt.section/context`，这在默认档够用，
 * 但 `pPin` 需要**改 order 后重新注册**。改 order 意味着先释放再注册，而释放
 * 与注册之间存在一个窗口期：如果恰好发生了一次 prompt 组装，P 段会短暂缺失。
 *
 * 把注册/释放收进一个管理器，能做三件入口文件做不到的事：
 *   1. **同步**完成释放与重注册，把窗口压到最小；
 *   2. 记住每个贡献的 disposer，卸载时按序释放（避免泄漏）；
 *   3. 在重注册失败时**回滚到上一份可用的注册**，而不是留下一个空位。
 *
 * ## 第三点是最重要的
 *
 * 没有回滚的话，一次配置写错（比如 order 给了 NaN）就会让系统提示里永久
 * 缺掉 memory 段——而"缺掉"不会报错，只会安静地少一段提示。这是本项目的
 * 一类典型失效模式（静默失效），所以必须有回滚。
 *
 * @module
 */

import { CONTRIBUTION_NAMES, CONTRIBUTION_ORDERS, Render, hashRendering, preambleText } from './contributions.js'

/**
 * 已注册贡献的记录。
 *
 * @typedef {object} Registration
 * @property {string} name
 * @property {number} order
 * @property {'section'|'context'} kind
 * @property {() => void} dispose
 */

/**
 * 贡献管理器。
 *
 * 它**不持有宿主 ctx**：宿主能力通过构造参数注入，这样它可以被单测直接
 * 覆盖，而不需要真实的 Cordis 上下文。
 */
export class ContributionManager {
  /**
   * @param {object} options
   * @param {any} options.systemPrompt `ctx.systemPrompt`。
   * @param {any} options.memory 门面对象（提供 digestText/stateText/slot）。
   * @param {(level: string, message: string, detail?: unknown) => void} options.log
   */
  constructor(options) {
    /** @type {any} */
    this.systemPrompt = options.systemPrompt
    /** @type {any} */
    this.memory = options.memory
    /** @type {(level: string, message: string, detail?: unknown) => void} */
    this.log = options.log
    /** @type {Map<string, Registration>} */
    this.registrations = new Map()
    /** @type {number} 当前 preamble 的 order。 */
    this.preambleOrder = CONTRIBUTION_ORDERS.PREAMBLE
    /** @type {string[]} 注册过程中的非致命问题（供 memory_stats 展示）。 */
    this.warnings = []
  }

  /**
   * 注册全部四个贡献。
   *
   * 每个贡献单独 try/catch：**一个注册失败不影响其余三个**。理由：四个贡献
   * 的职责不同（P/S0/S1/slot），缺了 slot 仍然是可用的（只是没有记忆注入），
   * 而缺了 preamble 只是少一段约定。把它们绑在一起会让单点失败放大成全面失效。
   *
   * @returns {{ ok: string[], failed: { name: string, reason: string }[] }}
   */
  registerAll() {
    const ok = []
    const failed = []
    const tasks = [
      { kind: 'section', name: CONTRIBUTION_NAMES.PREAMBLE, order: this.preambleOrder },
      // 工作区指令排在最前：它是"该怎么做"，记忆是"参考内容"。
      { kind: 'context', name: CONTRIBUTION_NAMES.AGENT, order: CONTRIBUTION_ORDERS.AGENT },
      { kind: 'context', name: CONTRIBUTION_NAMES.DIGEST, order: CONTRIBUTION_ORDERS.DIGEST },
      { kind: 'context', name: CONTRIBUTION_NAMES.STATE, order: CONTRIBUTION_ORDERS.STATE },
      { kind: 'context', name: CONTRIBUTION_NAMES.SLOT, order: CONTRIBUTION_ORDERS.SLOT },
    ]

    for (const task of tasks) {
      const result = this.registerOne(/** @type {any} */ (task))
      if (result.ok) ok.push(task.name)
      else failed.push({ name: task.name, reason: result.reason })
    }
    return { ok, failed }
  }

  /**
   * 注册单个贡献。
   *
   * @param {{ kind: 'section'|'context', name: string, order: number }} task
   * @returns {{ ok: true } | { ok: false, reason: string }}
   */
  registerOne(task) {
    // 已存在同名的注册：先释放，避免"重复注册"抛出（section 同名同层重复会
    // 被 DSH 拒绝）。这是重注册路径的必经步骤。
    this.releaseOne(task.name)

    const text = () => this.renderFor(task.name)
    try {
      const dispose =
        task.kind === 'section'
          ? this.systemPrompt.section({ name: task.name, order: task.order, text, interpolate: false })
          : this.systemPrompt.context({ name: task.name, order: task.order, text, interpolate: false })
      this.registrations.set(task.name, {
        name: task.name,
        order: task.order,
        kind: task.kind,
        dispose: typeof dispose === 'function' ? dispose : () => {},
      })
      if (task.name === CONTRIBUTION_NAMES.PREAMBLE) this.preambleOrder = task.order
      return { ok: true }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.warnings.push(`${task.name}: ${reason}`)
      this.log('error', `dsh-level-memory could not register contribution ${task.name}`, error)
      return { ok: false, reason }
    }
  }

  /**
   * 渲染一个贡献的文本。
   *
   * **纯函数**（不读时钟、不读轮次、不读随机数）。唯一的"动态"来源是
   * `memory` 对象里由外部写入的内容（槽条目、摘要、状态），而那些内容的
   * 变化本身就是有意的。
   *
   * @param {string} name
   * @returns {string}
   */
  renderFor(name) {
    try {
      switch (name) {
        case CONTRIBUTION_NAMES.PREAMBLE:
          return preambleText()
        case CONTRIBUTION_NAMES.AGENT:
          // 读一次文件、渲染一次；内容不变时字节不变，宿主不会重新追加。
          return Render.agent(this.memory.agentInstructions)
        case CONTRIBUTION_NAMES.DIGEST:
          return Render.digest(this.memory.digestText)
        case CONTRIBUTION_NAMES.STATE:
          return Render.state(this.memory.stateText)
        case CONTRIBUTION_NAMES.SLOT: {
          const rendered = Render.slot(this.memory.slot?.items ?? [])
          // 渲染顺带记录本轮的分段信息（Z2 反推缓存点需要 |P| 与 |Z3|）。
          if (typeof this.memory.onSlotRendered === 'function') {
            this.memory.onSlotRendered(rendered)
          }
          return rendered
        }
        default:
          return ''
      }
    } catch (error) {
      // 渲染失败返回空串：等价于"没有这一段"，绝不让 prompt 组装整体失败。
      this.log('error', `dsh-level-memory failed to render contribution ${name}`, error)
      this.warnings.push(`${name}: render failed (${error instanceof Error ? error.message : String(error)})`)
      return ''
    }
  }

  /**
   * 释放单个贡献。
   *
   * **幂等**：重复调用不抛错。释放失败也被吞掉并记录：一个已经失效的
   * disposer 再抛一次错，不该阻断卸载流程。
   *
   * @param {string} name
   * @returns {boolean} 是否释放了一个存在的注册。
   */
  releaseOne(name) {
    const registration = this.registrations.get(name)
    if (registration === undefined) return false
    this.registrations.delete(name)
    try {
      registration.dispose()
    } catch (error) {
      this.log('warn', `dsh-level-memory failed to dispose contribution ${name}`, error)
    }
    return true
  }

  /**
   * 改 preamble 的 order 并重新注册 —— `pPin` 的行为入口。
   *
   * 回滚语义：若新 order 注册失败，**恢复旧 order 的注册**，保证系统提示里
   * 始终有这一段。没有回滚的话，一次写错就会让 P 段永久缺失，而且不报错。
   *
   * @param {number} nextOrder
   * @returns {Promise<{ ok: boolean, detail?: string, previousOrder?: number, order?: number }>}
   */
  async reorderPreamble(nextOrder) {
    if (typeof nextOrder !== 'number' || !Number.isFinite(nextOrder)) {
      return { ok: false, detail: `order must be a finite number, got ${String(nextOrder)}` }
    }
    const previousOrder = this.preambleOrder
    if (previousOrder === nextOrder && this.registrations.has(CONTRIBUTION_NAMES.PREAMBLE)) {
      return { ok: true, previousOrder, order: nextOrder }
    }

    // 同步完成"释放旧的 + 注册新的"：中间不 await，把窗口期压到最小。
    const result = this.registerOne({
      kind: 'section',
      name: CONTRIBUTION_NAMES.PREAMBLE,
      order: nextOrder,
    })
    if (result.ok) {
      return { ok: true, previousOrder, order: nextOrder }
    }

    // 回滚：用旧 order 重新注册。
    const rollback = this.registerOne({
      kind: 'section',
      name: CONTRIBUTION_NAMES.PREAMBLE,
      order: previousOrder,
    })
    return {
      ok: false,
      detail: rollback.ok
        ? `order ${nextOrder} rejected (${result.reason}); rolled back to ${previousOrder}`
        : `order ${nextOrder} rejected (${result.reason}) and rollback to ${previousOrder} also failed (${rollback.reason})`,
      previousOrder,
    }
  }

  /**
   * 释放全部注册。
   * @returns {number} 释放的数量。
   */
  releaseAll() {
    let released = 0
    for (const name of [...this.registrations.keys()]) {
      if (this.releaseOne(name)) released += 1
    }
    return released
  }

  /**
   * 当前注册状态（供 `memory_stats`）。
   *
   * @returns {{ registered: { name: string, order: number, kind: string }[], preambleHash: string, warnings: string[] }}
   */
  describe() {
    const registered = []
    for (const name of [
      CONTRIBUTION_NAMES.PREAMBLE,
      CONTRIBUTION_NAMES.DIGEST,
      CONTRIBUTION_NAMES.STATE,
      CONTRIBUTION_NAMES.SLOT,
    ]) {
      const registration = this.registrations.get(name)
      if (registration === undefined) continue
      registered.push({ name, order: registration.order, kind: registration.kind })
    }
    return {
      registered,
      preambleHash: hashRendering(preambleText()).slice(0, 16),
      warnings: [...this.warnings],
    }
  }
}
