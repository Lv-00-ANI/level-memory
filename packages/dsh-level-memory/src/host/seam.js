/**
 * `ctx.memory` 服务缝 —— 让别的插件能用我们的记忆，而不必知道我们的内部。
 *
 * ## 为什么需要服务缝
 *
 * 一个只注册工具的插件，别人只能"通过模型"用它：模型决定调不调、调几次。
 * 而另一个插件（比如自定义的上下文装配器、审计面板、导出工具）需要的是
 * **编程接口**。
 *
 * DSH 的插件体系里这件事的标准做法是提供一个 Cordis 服务：`ctx.memory`。
 * 生态里 `dsh-memento` 就把自己的实现做成了"candidate `ctx.memory` seam"。
 *
 * ## 接口刻意窄
 *
 * | 方法 | 语义 |
 * |---|---|
 * | `recall(request)` | 按查询召回（受会话隔离约束），返回命中 + 档位 + digest |
 * | `query(filter)` | **确定性**子串查询：不给分数、不做语义排序 |
 * | `budgets()` | 各作用域的用量与注入预算 |
 * | `stats()` | 与 `memory_stats` 同源的状态快照 |
 * | `onChange(fn)` | 变更订阅，返回幂等释放函数 |
 *
 * ### 为什么 `query` 与 `recall` 分开
 *
 * `recall` 会做价值排序、可能走向量精排、受隔离与预算影响——它是"给模型
 * 用的"。`query` 是"给人或工具用的"：给一个子串，返回确定匹配的条目，
 * 顺序稳定，不受任何打分影响。
 *
 * 把两者合成一个会导致"不知道自己在用哪一种"：调用方以为拿到了语义结果，
 * 实际拿到的是子串结果，或者反过来。
 *
 * ### 为什么不暴露写入
 *
 * 本插件的写入路径**对模型无感**（自动抽取 + 写入闸门）。如果服务缝暴露
 * `add`，就等于开了第二个绕过闸门的入口——生态里 `dsh-memento` 的教训是
 * "写审批门必须在服务内部，任何模型路径都不能绕过"。
 *
 * 所以服务缝**只读**。要写入请走会话（系统会自动抽取），这也符合我们的
 * 设计哲学：记忆是观察的结果，不是调用的结果。
 *
 * ## 契约元数据
 *
 * `seam.protocol` 声明接口版本，`seam.provider` 声明实现身份与 schema 版本。
 * 消费者可以据此判断兼容性——比"读 README 猜"可靠。
 *
 * @module
 */

/** 服务缝的接口版本。改动不兼容时递增。 */
export const SEAM_PROTOCOL = Object.freeze({
  id: 'dsh-level-memory-seam',
  version: 1,
})

/** provider 身份。 */
export const SEAM_PROVIDER = Object.freeze({
  name: '@level0000x/dsh-level-memory',
  // 与 backend/sqlite.js 的 SCHEMA_VERSION 对应。
  schema: 2,
})

/** `query` 一次最多返回多少条（硬上限，防止调用方拉爆内存）。 */
export const MAX_QUERY_LIMIT = 500

/**
 * 构建服务缝对象。
 *
 * 它**不持有**任何自己的状态：所有读写都转给门面。这样缝没有"自己的视图
 * 与真实状态不一致"的可能。
 *
 * @param {import('./facade.js').MemoryFacade} facade
 * @returns {Record<string, unknown>}
 */
export function createSeam(facade) {
  return {
    protocol: { ...SEAM_PROTOCOL },
    provider: { ...SEAM_PROVIDER },

    /**
     * 召回（与模型看到的同一套召回逻辑）。
     *
     * @param {object} [request]
     * @param {string} [request.query]
     * @param {number} [request.k]
     * @param {number} [request.timeoutMs]
     * @returns {Promise<{ hits: Array<Record<string, unknown>>, tier: string, digest: string | null }>}
     */
    async recall(request = {}) {
      const service = facade.memory
      if (service === null) {
        return { hits: [], tier: 'unavailable', digest: null }
      }
      const query = typeof request.query === 'string' ? request.query : ''
      if (query.trim().length === 0) {
        return { hits: [], tier: facade.effectiveRecallTier(), digest: null }
      }
      const k = Number.isFinite(request.k) ? Math.min(50, Math.max(1, Number(request.k))) : 8
      const result = await service.recall({
        query,
        // 与注入用同一套作用域：服务缝不该成为绕过会话隔离的通道。
        ...facade.recallScope(),
        k,
      })
      return {
        hits: (result.hits ?? []).map((hit) => ({
          addr: String(hit.addr),
          kind: String(hit.kind),
          body: String(hit.body),
          status: String(hit.status),
          score: Number(hit.score ?? 0),
        })),
        tier: String(result.tier ?? facade.effectiveRecallTier()),
        digest: typeof result.digest === 'string' ? result.digest : null,
      }
    },

    /**
     * 确定性查询：子串匹配，不给分数。
     *
     * 顺序固定（按 `addr` 升序），所以同一份数据在任何时刻返回同一序列——
     * 调用方可以拿它做 diff。
     *
     * @param {object} [filter]
     * @param {string} [filter.text] 子串（大小写不敏感）
     * @param {string} [filter.kind]
     * @param {number} [filter.limit]
     * @param {'active'|'any'} [filter.status]
     * @returns {{ entries: Array<Record<string, unknown>>, asOf: number, truncated: boolean }}
     */
    query(filter = {}) {
      const store = facade.store
      const service = facade.memory
      if (store === null || service === null) {
        return { entries: [], asOf: 0, truncated: false }
      }
      const limit = Number.isFinite(filter.limit)
        ? Math.min(MAX_QUERY_LIMIT, Math.max(1, Number(filter.limit)))
        : MAX_QUERY_LIMIT
      const needle = typeof filter.text === 'string' ? filter.text.toLowerCase() : ''
      const status = filter.status === 'any' ? 'any' : 'active'

      // 作用域：隔离开启时只看本会话，与服务缝的其他方法保持一致。
      const scope = facade.recallScope()
      const scopes = new Set(
        [
          scope.includeWorkspace === false ? null : scope.workspaceKey,
          scope.sessionKey,
          scope.includeGlobal === false ? null : '',
        ].filter((value) => typeof value === 'string'),
      )

      /** @type {Array<Record<string, unknown>>} */
      const entries = []
      let asOf = 0
      try {
        asOf = store.currentRev()
        for (const candidate of store.listDecayCandidates(MAX_QUERY_LIMIT * 4)) {
          if (entries.length >= limit) break
          const hit = store.getByAddr(candidate.addr)
          if (hit === undefined) continue
          const hitStatus = String(hit.status)
          if (status === 'active' && hitStatus !== 'active') continue
          if (filter.status !== 'any' && hitStatus !== 'active' && hitStatus !== 'superseded') continue
          // 作用域过滤：只保留本会话（或未隔离时的工作区/全局）。
          const key = String(hit.scopeKey ?? '')
          if (!scopes.has(key)) continue
          const body = String(hit.body ?? '')
          if (needle.length > 0 && !body.toLowerCase().includes(needle)) continue
          if (typeof filter.kind === 'string' && String(hit.kind) !== filter.kind) continue
          entries.push({
            addr: String(hit.addr),
            kind: String(hit.kind),
            body,
            status: hitStatus,
            scope: String(hit.scope),
            scopeKey: key,
            createdTurn: Number(hit.createdTurn ?? candidate.createdTurn ?? 0),
            reinforceCount: Number(hit.reinforceCount ?? 0),
          })
        }
      } catch (error) {
        facade.log('warn', 'dsh-level-memory seam query failed', error)
      }
      entries.sort((left, right) => (String(left.addr) < String(right.addr) ? -1 : String(left.addr) > String(right.addr) ? 1 : 0))
      return { entries, asOf, truncated: entries.length >= limit }
    },

    /**
     * 各作用域的用量与注入预算。
     *
     * ## 为什么"没有存储上限"要说清楚
     *
     * 生态里有些实现用"每轨每层字符上限 + 超限报 BUDGET_EXCEEDED"来约束
     * 存储。我们**不设存储上限**：记忆的收敛靠衰减与整理，不靠拒绝写入。
     *
     * 所以这里的 `limit` 是**注入预算**（每轮能进 prompt 多少），不是存储
     * 上限。把它叫成存储预算会让消费者误判"写满了会失败"——那是另一套语义。
     *
     * @returns {{ rows: Array<Record<string, unknown>>, note: string }}
     */
    budgets() {
      const store = facade.store
      if (store === null) return { rows: [], note: 'memory database is not open' }
      const slotConfig = /** @type {any} */ (facade.config.current.injection)?.slot ?? {}
      const injectionLimit = Number(slotConfig.maxTokensTotal ?? 2048)
      /** @type {Array<Record<string, unknown>>} */
      const rows = []
      try {
        /** @type {Map<string, { scope: string, scopeKey: string, entries: number, chars: number }>} */
        const byScope = new Map()
        for (const candidate of store.listDecayCandidates(5000)) {
          const hit = store.getByAddr(candidate.addr)
          if (hit === undefined) continue
          if (String(hit.status) !== 'active') continue
          const key = `${hit.scope}\u0000${hit.scopeKey}`
          const row = byScope.get(key) ?? {
            scope: String(hit.scope),
            scopeKey: String(hit.scopeKey),
            entries: 0,
            chars: 0,
          }
          row.entries += 1
          row.chars += String(hit.body ?? '').length
          byScope.set(key, row)
        }
        for (const row of byScope.values()) {
          rows.push({ ...row, injectionBudgetTokens: injectionLimit })
        }
      } catch (error) {
        facade.log('warn', 'dsh-level-memory seam budgets failed', error)
      }
      rows.sort((left, right) => (String(left.scope) < String(right.scope) ? -1 : String(left.scope) > String(right.scope) ? 1 : String(left.scopeKey) < String(right.scopeKey) ? -1 : 1))
      return {
        rows,
        note: 'injectionBudgetTokens is a per-turn prompt budget, not a storage cap: this plugin never rejects a write for being over a storage limit',
      }
    },

    /**
     * 状态快照（与 `memory_stats` 同源）。
     * @returns {Record<string, unknown>}
     */
    stats() {
      return facade.describe()
    },

    /**
     * 订阅变更。
     * @param {(change: Record<string, unknown>) => void} listener
     * @returns {() => void}
     */
    onChange(listener) {
      return facade.onChange(listener)
    },
  }
}

/**
 * 把服务缝注册成 Cordis 服务 `ctx.memory`。
 *
 * ## 为什么用 `ctx.provide()` 而不是 `import { Service }`
 *
 * 生态里的做法通常是 `class X extends Service`，但那需要 import
 * `@deepseek-ai/cordis`。实测发现一个问题：**用 `link:` 安装时 peer 依赖不会
 * 被装进 profile**，于是 `import('@deepseek-ai/cordis')` 解析失败——服务缝
 * 永远注册不上，而失败原因是环境细节，用户很难自己查出来。
 *
 * `ctx.provide(name, value, check)` 是 Cordis Context 的**公开方法**，效果
 * 等价（同一个 fiber 拥有的服务注册 + 释放），但不需要在插件里引用框架包。
 *
 * ## 名字冲突的处置
 *
 * 用 `memory` 这个名字是因为生态里它已经是候选标准（`dsh-memento` 提出过
 * 同一个名字）。如果宿主将来自己提供了 `ctx.memory`，`provide` 会抛
 * "already registered"——我们捕获并如实报 `unavailable`，而不是静默覆盖。
 *
 * @param {any} ctx Cordis 上下文。
 * @param {import('./facade.js').MemoryFacade} facade
 * @param {(level: string, message: string, detail?: unknown) => void} log
 * @returns {Promise<{ provided: boolean, reason?: string }>}
 */
export async function provideSeam(ctx, facade, log) {
  if (typeof ctx?.provide !== 'function') {
    return { provided: false, reason: 'this host does not expose ctx.provide(); the service seam needs a Cordis context' }
  }
  try {
    const seam = createSeam(facade)
    // `provide` 返回 disposer，由 Cordis 的 fiber 托管：插件卸载时服务自动
    // 注销，不需要我们手动收尾（"注册即 effect"）。
    ctx.provide('memory', seam)
    log('info', 'dsh-level-memory provided the ctx.memory service seam')
    return { provided: true }
  } catch (error) {
    return { provided: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
