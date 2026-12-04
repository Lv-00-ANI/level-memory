/**
 * 桥接层 —— 把 `memory-core` 适配成插件现有的接口形状。
 *
 * ## 为什么是"桥"而不是"替换"
 *
 * 设计 §12 的回滚策略明确要求：**P0 完成后先双轨一段时间**
 * （`memory.core: legacy | next` 开关）。
 *
 * 理由很实在：插件的 549 项测试是**行为基线**。直接替换实现会让这批测试
 * 大面积变红，而"红了"和"行为真的坏了"在那一堆失败里分不清——那是重构
 * 最危险的形态。
 *
 * 所以：legacy 路径原样保留（549 项继续绿），next 路径走 core（新增测试验证），
 * 默认仍是 legacy。等 next 路径经过真实使用，再改默认值。
 *
 * ## 这一层做什么
 *
 * 插件的调用点用 `store_memory(entry)` / `recall(query)` 这套接口，
 * 而 core 用 `write(request)` / `recall(request)`。差异集中在三处：
 *
 * | 插件 | core |
 * |---|---|
 * | `addr`（`mem://dsh-plugin/<hex>`）是主键 | `memory_id`（`mem_<26hex>`）是主键，addr 是别名 |
 * | `decision: 'ACCEPT'`（大写） | `action: 'accept'`（小写） |
 * | `StoreResult` 带 `rev` / `digest` / `inverse` | `write()` 返回决定 + id + version |
 *
 * 桥接层把这三处翻译过去，**不改变任何语义**。
 *
 * @module backend/bridge
 */

/**
 * 解析 `memory-core` 模块。
 *
 * ## 为什么是动态解析而不是顶层 import
 *
 * 插件必须在**三种布局**下都能加载：
 *
 * | 布局 | core 在哪 | 怎么找 |
 * |---|---|---|
 * | 开发期（本仓库） | `packages/memory-core` | 相对路径 `../../../memory-core/src/index.js` |
 * | 安装后（npm） | `node_modules/@lv-00-ani/memory-core` | 包名解析 |
 * | 没有 core | 不存在 | 明确降级回 legacy |
 *
 * 顶层 `import '@lv-00-ani/memory-core'` 在第三种布局下会让**整个插件加载失败**
 * ——那正是实测报告里"装上等于没装"的形态（缺陷 42 的教训）。
 * 所以用动态 `import()` 并捕获失败，把"没有 core"变成一个可报告的降级事实。
 *
 * @returns {Promise<{ module: any } | { error: string }>}
 */
export async function resolveCoreModule() {
  /** @type {string[]} */
  const candidates = [
    // 开发期：从 src/backend/ 回到 packages/ 再进 memory-core。
    new URL('../../../memory-core/src/index.js', import.meta.url).href,
    // 安装后：交给 node 的包解析。
    '@lv-00-ani/memory-core',
  ]

  /** @type {string[]} */
  const failures = []
  for (const spec of candidates) {
    try {
      const module = await import(spec)
      if (typeof module.MemoryService === 'function') return { module }
      failures.push(`${spec}: the module has no MemoryService export`)
    } catch (error) {
      failures.push(`${spec}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { error: failures.join('; ') }
}

/**
 * 把 core 的写入决定翻译成插件的四态字符串。
 *
 * @param {string} action
 * @returns {'ACCEPT' | 'MERGE' | 'DEFER' | 'DROP'}
 */
export function decisionOf(action) {
  switch (action) {
    case 'accept':
      return 'ACCEPT'
    case 'merge':
      return 'MERGE'
    case 'defer':
      return 'DEFER'
    case 'drop':
      return 'DROP'
    default:
      // 未知决定不猜：抛错比默默返回一个错的四态安全。
      throw new TypeError(`unknown write action: ${String(action)}`)
  }
}

/**
 * 把 core 的 `memory_id` 翻译成插件风格的地址。
 *
 * 为什么保留 `mem://dsh-plugin/<hex>` 这个形态：外部消费者（审计日志、
 * `ctx.memory` 缝的调用方、本文件的既有测试）已经把 addr 当稳定标识用。
 * 换形态等于让所有历史引用断链。
 *
 * @param {string} memoryId
 * @returns {string}
 */
export function addrOfCoreId(memoryId) {
  const hex = memoryId.startsWith('mem_') ? memoryId.slice(4) : memoryId
  return `mem://dsh-plugin/${hex}`
}

/**
 * 反过来：插件地址 → core 的 memory_id。
 * @param {string} addr
 * @returns {string | undefined}
 */
export function coreIdOfAddr(addr) {
  const match = /^mem:\/\/dsh-plugin\/([0-9a-z]+)$/.exec(addr)
  return match === null ? undefined : `mem_${match[1]}`
}

/**
 * 基于 core 的实现，接口与插件的 `MemoryService` 对齐。
 *
 * 只实现插件调用点真正用到的方法；未实现的显式抛错而不是静默返回空，
 * 因为"静默返回空"会让功能看起来正常、实际什么都没做。
 */
export class CoreBackedService {
  /**
   * @param {object} options
   * @param {string} options.home 数据根。
   * @param {any} options.CoreModule 已解析出来的 core 模块（由 `resolveCoreModule` 提供）。
   * @param {(level: string, message: string, detail?: unknown) => void} [options.log]
   * @param {() => string} [options.now]
   */
  constructor(options) {
    /** @type {any} */
    this.core = new options.CoreModule.MemoryService({
      home: options.home,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.now === undefined ? {} : { now: options.now }),
      // 作用域键别名（P1-6）：false 时退回明文，供排障与迁移使用。
      ...(options.scopeKeyAlias === undefined ? {} : { scopeKeyAlias: options.scopeKeyAlias }),
      // 文档层位置（设计 §2）：工作区优先。给的是 **getter** ——
      // 插件里工作区来自 `session.header.cwd`，在 attach 那一刻可能还没到。
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
      // 后台模型服务与工具面的注入点（规范 §4 / §9）。core 不认识宿主，
      // 所以这几个都由前端注入；缺省时 core 如实报 `unavailable`。
      ...(options.llm === undefined ? {} : { llm: options.llm }),
      ...(options.skillSearchImpl === undefined ? {} : { skillSearchImpl: options.skillSearchImpl }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.serviceGate === undefined ? {} : { serviceGate: options.serviceGate }),
      ...(options.serviceConcurrency === undefined ? {} : { serviceConcurrency: options.serviceConcurrency }),
      ...(options.serviceRoutes === undefined ? {} : { serviceRoutes: options.serviceRoutes }),
      ...(options.docsRoot === undefined ? {} : { docsRoot: options.docsRoot }),
    })
    /** @type {unknown} 最近一次闸门判定（与插件同名字段）。 */
    this.lastGate = null
    /** @type {Record<string, number>} 四态累计（与插件同名，但键用大写）。 */
    this.gateCounts = { ACCEPT: 0, MERGE: 0, DEFER: 0, DROP: 0 }
    /** @type {string | undefined} 本条路径的标识，供 stats 分辨。 */
    this.backend = 'next'
  }

  /**
   * 告知 core"当前工作区变了"。
   *
   * 只在文档层还没定型时生效（见 core 的 `setWorkspace`）——
   * 定型后换工作区不该把文档搬走。
   *
   * @param {string} workspace
   * @returns {{ applied: boolean, root: string, source: string } | undefined}
   */
  setWorkspace(workspace) {
    if (typeof this.core.setWorkspace !== 'function') return undefined
    return this.core.setWorkspace(workspace)
  }

  // ── 技能三层（规范 §6）──────────────────────────────────────

  /** @param {{ layer?: string }} [input] */
  listSkills(input) {
    return typeof this.core.listSkills === 'function' ? this.core.listSkills(input) : { state: 'unavailable', skills: [] }
  }

  /** @param {{ layer: string, name: string }} input */
  readSkill(input) {
    return typeof this.core.readSkill === 'function' ? this.core.readSkill(input) : undefined
  }

  /** @param {{ name: string }} input */
  promoteSkill(input) {
    return this.core.promoteSkill(input)
  }

  /** @param {{ name: string, layer?: string }} input */
  archiveSkill(input) {
    return this.core.archiveSkill(input)
  }

  /** @param {{ query: string }} input */
  searchSkills(input) {
    return this.core.searchSkills(input)
  }

  /** @param {{ url: string, filename: string }} input */
  stageSkillDownload(input) {
    return this.core.stageSkillDownload(input)
  }

  /** @param {{ text: string, grant?: object, context?: object }} input */
  reviewChange(input) {
    return this.core.reviewChange(input)
  }

  refreshAgentIndex() {
    return this.core.refreshAgentIndex()
  }

  /** 打开。 */
  open() {
    this.core.open()
  }

  /** 关闭。 */
  close() {
    this.core.close()
  }

  /**
   * 写一条记忆（插件接口形状）。
   *
   * @param {Record<string, any>} entry
   * @returns {Record<string, unknown>}
   */
  store_memory(entry) {
    const result = this.core.write(
      {
        body: entry.body,
        kind: entry.kind,
        ...(entry.facets === undefined ? {} : { facets: entry.facets }),
        ...(entry.scope === undefined ? {} : { scope: entry.scope }),
        ...(entry.scopeKey === undefined ? {} : { scope_key: entry.scopeKey }),
        ...(entry.confidence === undefined ? {} : { confidence: entry.confidence }),
        ...(entry.bypassGate === undefined ? {} : { bypassGate: entry.bypassGate }),
        ...(entry.turn === undefined ? {} : { created_turn: entry.turn }),
        ...(entry.source === undefined ? {} : { source: entry.source }),
      },
      {
        ...(entry.turn === undefined ? {} : { turn: entry.turn }),
        ...(entry.session === undefined ? {} : { session: entry.session }),
        ...(entry.scopeKey === undefined ? {} : { session: entry.scopeKey }),
      },
    )

    const decision = decisionOf(result.decision.action)
    this.lastGate = { decision, reason: result.decision.reason, code: result.decision.code }
    if (decision in this.gateCounts) this.gateCounts[decision] += 1

    const addr = result.memory_id === undefined
      ? addrOfCoreId(`mem_cand_${result.decision.code}`)
      : addrOfCoreId(result.memory_id)

    return {
      rev: Number(result.version ?? 0),
      addr,
      // digest 在 core 里不是概念；这里给一个确定性摘要，供调用方做幂等判断。
      digest: result.record === undefined ? '' : String(result.record.content_hash ?? ''),
      deduplicated: decision === 'MERGE',
      superseded: [],
      decision,
      reason: result.decision.reason,
      created: decision === 'ACCEPT',
      ...(result.decision.ttlTurns === undefined ? {} : { ttlTurns: result.decision.ttlTurns }),
      inverse: async () => {
        // 反向操作：把这条记忆标成墓碑（**不删数据**，与插件的遗忘语义一致）。
        if (result.memory_id !== undefined) {
          try {
            this.core.index.remove(result.memory_id)
          } catch {
            // 反向操作尽力而为；失败不该让调用方崩。
          }
        }
      },
    }
  }

  /**
   * 召回（插件接口形状）。
   *
   * @param {Record<string, any>} query
   * @returns {Promise<Record<string, unknown>>}
   */
  async recall(query) {
    const result = this.core.recall({
      ...(query.text === undefined && query.query === undefined
        ? {}
        : { query: String(query.query ?? query.text) }),
      ...(query.k === undefined ? {} : { k: query.k }),
      ...(query.scope === undefined || query.scopeKey === undefined
        ? {}
        : { scopes: [{ scope: String(query.scope), scope_key: String(query.scopeKey) }] }),
      ...(query.includeSensitive === undefined ? {} : { includeSensitive: query.includeSensitive }),
    })

    return {
      hits: result.candidates.map((candidate) => ({
        addr: addrOfCoreId(candidate.memory_id),
        kind: candidate.kind,
        body: candidate.body,
        status: candidate.status,
        score: candidate.score,
        channels: candidate.channels,
      })),
      tier: result.channels.includes('vector') ? 'vector' : result.channels.includes('fca') ? 'fca' : 'fts',
      took_ms: result.took_ms,
      strategy_version: result.strategy_version,
    }
  }

  /**
   * 列出文档（只读）。
   *
   * 为什么插件前端只暴露**只读**的文档接口：
   *
   * 插件是**自动运行**的——它按轮次抽取、注入，没有人盯着。
   * 让自动路径拥有"改文档"的能力，等于把"可能改错"的风险放进
   * 一个无人监督的循环里。文档的修改交给显式调用（MCP 工具、
   * 或用户明确要求的整理动作），那里有人或模型在当下做判断。
   *
   * @returns {{ doc_id: string, title: string, version: number, updated_at: string }[]}
   */
  listDocs() {
    return this.core.listDocs()
  }

  /**
   * 读一份文档的正文（只读）。
   *
   * @param {string} docId
   * @returns {{ doc_id: string, title: string, version: number, body: string, passages: number } | undefined}
   */
  readDoc(docId) {
    return this.core.readDoc(docId)
  }

  /**
   * 写工作区指令（`.level-memory/.agent.md`）。
   *
   * 转发而不是让门面直接碰 core：门面只认识"后端"，两种后端（legacy / next）
   * 都该有这个方法。legacy 后端没有 → 门面会拿到 `undefined` 并降级。
   *
   * @param {{ body: string }} input
   * @returns {{ written: boolean, path: string } | undefined}
   */
  writeAgentInstructions(input) {
    if (typeof this.core.writeAgentInstructions !== 'function') return undefined
    return this.core.writeAgentInstructions(input)
  }

  /**
   * 读工作区指令的真身（给 `memory-agent` 段渲染）。
   *
   * @returns {string | undefined}
   */
  readAgentInstructions() {
    if (typeof this.core.readAgentInstructions !== 'function') return undefined
    return this.core.readAgentInstructions()
  }

  /**
   * 文档根（含来源），给门面拼 `.level-memory/.agent.md` 的路径。
   *
   * @returns {{ root: string, source: string, workspace: string }}
   */
  get docsRoot() {
    return this.core.docsRoot
  }

  /**
   * 解析一条记忆的来源位点（只读）。
   *
   * @param {string} addr 插件侧的地址（`kind:hash` 形式）。
   * @returns {Record<string, unknown> | undefined}
   */
  resolveSource(addr) {
    const resolved = this.core.resolveSource(coreIdOfAddr(addr))
    if (resolved === undefined) return undefined
    return resolved
  }

  /**
   * 列出索引某份文档的记忆（只读）。
   *
   * @param {string} docId
   * @returns {Record<string, unknown>[]}
   */
  memoriesForDoc(docId) {
    return this.core.memoriesForDoc(docId)
  }

  /**
   * 读一条（插件接口形状）。
   * @param {string} addr
   * @returns {Record<string, unknown> | undefined}
   */
  get(addr) {
    const memoryId = coreIdOfAddr(addr) ?? addr
    const record = this.core.get(memoryId)
    if (record === undefined) return undefined
    return {
      addr,
      kind: record.kind,
      body: record.body,
      status: record.status,
      rev: record.version,
      facets: record.facets,
    }
  }

  /**
   * 闸门统计（插件接口形状）。
   * @returns {{ counts: Record<string, number>, last: unknown }}
   */
  gateStats() {
    return { counts: { ...this.gateCounts }, last: this.lastGate }
  }

  /**
   * 统计（插件接口形状）。
   * @returns {Record<string, unknown>}
   */
  stats() {
    const stats = this.core.stats()
    return {
      ...stats,
      backend: this.backend,
      storage_dir: this.core.home,
    }
  }
}