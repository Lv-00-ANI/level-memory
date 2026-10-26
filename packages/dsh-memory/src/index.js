/**
 * 插件入口 —— 把记忆门面绑定到 DSH 的真实扩展点。
 *
 * ## 这一层的职责：只做绑定，不做决策
 *
 * 所有决策逻辑（Z2 状态机、价值模型、预算冲突、槽管理）都在 `core/` 里，
 * 且是纯函数或纯状态机。本文件只做三件事：
 *   1. 向 `ctx.systemPrompt` 注册四个贡献；
 *   2. 监听 `session/event` 读取 usage；
 *   3. 向 `ctx.tools` 注册三个工具。
 *
 * 这样拆分的好处：宿主 API 变动时只改这一个文件；而核心逻辑的测试完全
 * 不需要启动 DSH。
 *
 * ## fail-open 纪律
 *
 * 本插件的任何内部错误都**不得阻断宿主**。具体做法：
 *   - `apply()` 内所有可能抛错的部分都包在 try/catch 里；
 *   - 失败时把错误记录到 `facade.startupWarnings`，让 `memory_stats` 可见；
 *   - 贡献的 `text()` 出错时返回空串（等价于"没有注入"），而不是让 prompt
 *     组装整体失败。
 *
 * 这个选择来自一个判断：**记忆是增强，不是本体**。让一个增强功能的故障
 * 阻断用户与模型的主对话，代价远高于它带来的收益。
 *
 * @module
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { estimateTokens } from './core/budget.js'
import { MemoryFacade } from './host/facade.js'
import { CONTRIBUTION_NAMES, Render, hashRendering, preambleText } from './host/contributions.js'
import { ContributionManager } from './host/contributions-manager.js'

/** 插件在 Loader 里的名字。 */
export const name = 'dsh-memory'

/**
 * 插件声明的服务依赖。
 *
 * 只声明**必须**的：`systemPrompt`（注册贡献）与 `tools`（注册工具）。
 * `session` 通过事件订阅访问，不需要声明为 inject——事件总线在 ctx 上。
 */
export const inject = ['systemPrompt', 'tools']

/**
 * Cordis 插件 Config schema —— **只保留启动期参数**。
 *
 * 运行期可变的全部配置在 `$DSH_HOME/storages/dsh-memory/config.yaml`。
 * 理由见 `host/config.js` 的文件头注释。
 *
 * 这里手工写一个最小的 schema 校验器而不是引入 schemastery：默认档要求零
 * 依赖，而本 schema 只有两个字段。
 *
 * @param {Record<string, unknown>} value
 * @returns {{ configPath: string, failOpen: boolean }}
 */
export function resolveConfig(value) {
  const input = value !== null && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : {}
  const configPath = typeof input.configPath === 'string' ? input.configPath.trim() : ''
  const failOpen = typeof input.failOpen === 'boolean' ? input.failOpen : true
  return { configPath, failOpen }
}

/**
 * 计算默认数据目录。
 *
 * 优先用 `$DSH_HOME`，其次 `~/.dsh`。用 `$DSH_HOME` 而不是硬编码路径，是因为
 * DSH 允许改变 home 位置（测试、多 profile 场景）。
 *
 * @returns {string}
 */
export function defaultDataDir() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home.length > 0 ? home : join(homedir(), '.dsh')
  return join(base, 'storages', 'dsh-memory')
}

/**
 * 插件主体。
 *
 * @param {any} ctx Cordis 上下文。
 * @param {Record<string, unknown>} config Loader 传入的配置。
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  /** @type {MemoryFacade | null} */
  let facade = null

  /**
   * 结构化日志：走 Cordis 的 logger（若可用），否则静默。
   * @param {string} level
   * @param {string} message
   * @param {unknown} [detail]
   */
  const log = (level, message, detail) => {
    try {
      const logger = ctx.logger?.(name)
      const target = logger?.[level] ?? logger?.info
      if (typeof target === 'function') target.call(logger, message, detail)
    } catch {
      // 日志失败不参与任何决策。
    }
  }

  try {
    facade = new MemoryFacade({
      dataDir: defaultDataDir(),
      ...(resolved.configPath.length > 0 ? { configPath: resolved.configPath } : {}),
      log,
    })
    facade.start()
  } catch (error) {
    // 门面起不来：不注册任何东西，但也不抛出——宿主继续运行。
    log('error', 'dsh-memory failed to start; memory features are disabled', error)
    if (resolved.failOpen === false) throw error
    return
  }

  const memory = facade

  // ── 1. 注册 prompt 贡献 ────────────────────────────────────────
  //
  // 走 ContributionManager 而不是直接调 `ctx.systemPrompt.*`，因为 `pPin`
  // 需要"改 order 后重注册"的能力，而 manager 提供那条路径（含失败回滚）。
  const contributions = new ContributionManager({ systemPrompt: ctx.systemPrompt, memory, log })
  const registered = contributions.registerAll()
  if (registered.failed.length > 0) {
    memory.startupWarnings.push({
      name: 'systemPrompt',
      state: registered.ok.length > 0 ? 'degraded' : 'unavailable',
      reason: `could not register: ${registered.failed.map((entry) => `${entry.name} (${entry.reason})`).join(', ')}`,
    })
  }
  // 把重注册能力交给门面，`pPin` 通过它改 preamble 的 order。
  memory.setPreambleReorderer((order) => contributions.reorderPreamble(order))
  // 槽渲染时回填分段信息（Z2 反推缓存点需要 |P| 与 |Z3|）。
  memory.onSlotRendered = (rendered) => recordAssembly(memory, rendered)

  // ── 2. 监听会话事件，采集缓存观测 ──────────────────────────────
  //
  // 只关心 `assistant/message`（带 usage）。订阅在 ctx 上注册，随插件卸载
  // 自动释放（Cordis 的 ctx.effect 语义），无需手动 dispose。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        handleSessionEvent(memory, session, event, log)
      } catch (error) {
        // 单个事件处理失败不影响后续事件。
        log('warn', 'dsh-memory failed to process a session event', error)
      }
    })
  } catch (error) {
    log('error', 'dsh-memory could not subscribe to session events', error)
    memory.startupWarnings.push({
      name: 'observer',
      state: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    })
  }

  // ── 2b. 每轮结束时驱动增强（衰减 / 抽取 / 重排）────────────────
  //
  // `turn-stopping` 是串行事件，**阻塞它会让用户感受到延迟**。所以这里只
  // 发起 `driveFeatures()` 而不 await：投递即返回，队列在后台跑。
  try {
    ctx.on('agent/turn-stopping', () => {
      void memory.driveFeatures({ mutationHappening: false }).catch((error) => {
        log('warn', 'dsh-memory feature drive failed', error)
      })
    })
  } catch (error) {
    log('warn', 'dsh-memory could not subscribe to turn-stopping', error)
  }

  // ── 2c. 注入宿主能力（surface / compaction / 分词器）───────────
  //
  // 这些能力**可能不存在**（composition 不同）。用可选探测而不是硬依赖：
  // 缺失时对应的 feature 会如实报 unavailable 并说明缺什么。
  const compactionService = ctx.get('compaction')
  if (compactionService !== null && compactionService !== undefined) {
    memory.setHostCapabilities({
      compactRegion: compactionService.compactRegion.bind(compactionService),
      surfaceNodes: () => {
        try {
          // 当前会话的 surface 节点；`ctx.agent` 在事件上下文里可用，
          // 拿不到时返回空数组（feature 会报 degraded）。
          const agent = typeof ctx.agent === 'function' ? ctx.agent() : undefined
          const session = agent?.session ?? agent
          const nodes = session?.surface?.nodes
          if (!Array.isArray(nodes)) return []
          return nodes.map((seq) => {
            const event = session.eventAt?.(seq)
            const calls = event?.data?.message?.content?.filter?.((block) => block.type === 'tool-call')?.length
            return { seq, type: event?.type ?? 'unknown', toolCalls: typeof calls === 'number' ? calls : 0 }
          })
        } catch {
          return []
        }
      },
    })
  }
  if (typeof ctx.tokenizer === 'function') {
    memory.tokenizer = ctx.tokenizer
  }

  // ── 3. 注册工具 ────────────────────────────────────────────────
  try {
    registerTools(ctx, memory, log)
  } catch (error) {
    log('error', 'dsh-memory could not register tools', error)
    memory.startupWarnings.push({
      name: 'tools',
      state: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    })
  }

  // ── 4. 卸载时释放资源 ──────────────────────────────────────────
  ctx.on('dispose', () => {
    try {
      contributions.releaseAll()
      memory.stop()
    } catch {
      // 卸载失败不应影响宿主退出。
    }
  })

  log('info', 'dsh-memory started', { dataDir: memory.dataDir })
}

/**
 * 记录一次 prompt 组装的分段信息。
 *
 * 这是 Z2 反推缓存点的输入：没有 `|P|` 与 `|Z3|`，就不知道命中的是哪一段。
 *
 * 在 slot 渲染时调用——因为那是本轮组装的**最后一步**，此时其余各段的文本
 * 都已确定（section 与前面两个 context 的 text() 已在同一轮组装里求值过）。
 *
 * 注意这里**不读时钟、不写 prompt 字节**：只是把估计值记进内存，供下一轮
 * 的观测使用。
 *
 * @param {MemoryFacade} memory
 * @param {string} slotRendered 槽的最终渲染结果。
 */
export function recordAssembly(memory, slotRendered) {
  const preamble = preambleText()
  const digest = Render.digest(memory.digestText)
  const state = Render.state(memory.stateText)

  /** @type {Record<string, number>} */
  const tokens = {
    [CONTRIBUTION_NAMES.PREAMBLE]: estimateTokens(preamble),
    [CONTRIBUTION_NAMES.DIGEST]: estimateTokens(digest),
    [CONTRIBUTION_NAMES.STATE]: estimateTokens(state),
    [CONTRIBUTION_NAMES.SLOT]: estimateTokens(slotRendered),
  }

  memory.previousSnapshot = {
    turn: memory.turn,
    tokens,
    // P 段字节哈希：只含我们自己的前言。严格地说 P 段还包含其他插件的
    // section，但我们看不到它们；用我们自己的部分做基线，仍能检测**我们**
    // 是否发生了漂移。别人的漂移只能通过命中率异常间接发现。
    pByteHash: hashRendering(preamble),
    // 工具集哈希在装配层拿不到（需要 PromptAssembly），留空表示"未知"，
    // 观测器会跳过工具集变化检测而不是误报。
    toolsHash: '',
  }
}

/**
 * 处理一个会话事件。
 *
 * 目前只处理 `assistant/message` 的 usage：那是唯一能拿到缓存命中信息的
 * 地方（`TokenUsage.cacheReadTokens`）。
 *
 * @param {MemoryFacade} memory
 * @param {any} session
 * @param {any} event
 * @param {(level: string, message: string, detail?: unknown) => void} log
 */
export function handleSessionEvent(memory, session, event, log) {
  if (event?.type === 'turn/start') {
    memory.nextTurn()
    return
  }
  if (event?.type !== 'assistant/message') return

  const usage = event.data?.usage
  if (usage === null || typeof usage !== 'object') return

  // ── 口径修正：`inputTokens` 与 `cacheReadTokens` 是并列的两部分，不是总量与部分 ──
  //
  // 这是实测发现的坑。DSH 的 pi-ai 适配器把 usage 映射为：
  //     inputTokens     = usage.input       （未命中缓存的输入 token）
  //     cacheReadTokens = usage.cacheRead   （命中缓存的部分）
  // 而 `totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`。
  //
  // 一开始想当然地把 `inputTokens` 当成「prompt 总量」，于是算出
  // `cached > prompt` 这种物理上不可能的情形，状态机每次都正确地报 ANOMALY
  // ——错误不在状态机，在喂给它的数字。
  //
  // 正确的 prompt 总量是两者之和。
  const freshInput = Number(usage.inputTokens ?? 0)
  const cachedTokens = Number(usage.cacheReadTokens ?? 0)
  const cacheWriteTokens = Number(usage.cacheWriteTokens ?? 0)
  const promptTokens = freshInput + cachedTokens + cacheWriteTokens
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return
  if (!Number.isFinite(cachedTokens) || cachedTokens < 0) return

  // 观测器需要 P 段与 Z3 的长度来反推缓存点。这里用上一轮记录的快照；
  // 没有快照时（第一轮）用 0，观测器会把它当作"无法分段"处理并走保守路径。
  const snapshot = /** @type {any} */ (memory.previousSnapshot)
  const segP = snapshot?.tokens?.[CONTRIBUTION_NAMES.PREAMBLE] ?? 0
  const segZ3 = Object.entries(snapshot?.tokens ?? {})
    .filter(([key]) => key !== CONTRIBUTION_NAMES.PREAMBLE)
    .reduce((sum, [, value]) => sum + Number(value ?? 0), 0)

  const estimate = memory.observer.observe({
    promptTokens,
    cachedRaw: cachedTokens,
    observedAtMs: Date.now(),
    segP,
    segZ3,
    pByteHash: snapshot?.pByteHash ?? '',
    toolsHash: snapshot?.toolsHash ?? '',
    routeKey: String(session?.header?.agentPreset ?? 'default'),
  })

  memory.auditor?.append('z2-transition', {
    state: estimate.state,
    reason: estimate.reason,
    lower: estimate.lower,
    upper: estimate.upper,
    bMod: estimate.bMod,
    blockSize: estimate.blockSize,
    blockKnown: estimate.blockKnown,
    promptTokens,
    cachedTokens,
    // 13.1.4 规则 1：两个口径必须同时记录。
    recomputeRequest: promptTokens - cachedTokens,
    recomputeMarginal: promptTokens - cachedTokens,
  })
}

/**
 * 注册三个模型可见工具。
 *
 * 工具定义用 `defineTool` 的**等价最小结构**：因为默认档零依赖，这里不 import
 * `@deepseek-ai/dsh-tools`，而是直接给 `ctx.tools.register` 传一个符合其
 * 契约的对象。若宿主版本的契约变化，只需改本函数。
 *
 * @param {any} ctx
 * @param {MemoryFacade} memory
 * @param {(level: string, message: string, detail?: unknown) => void} log
 */
function registerTools(ctx, memory, log) {
  const agent = () => (typeof ctx.agent === 'function' ? ctx.agent : undefined)

  ctx.tools.register({
    name: 'memory_search',
    description:
      'Search previously stored memories for this workspace or session. Use it when you need a decision, fact, preference, or pitfall that may have been recorded earlier but is not currently in context.',
    parameters: {
      query: { type: 'string', required: true, description: 'What to look for, in natural language.' },
      k: { type: 'integer', description: 'Maximum number of results (1-20, default 5).' },
      kind: {
        type: 'string',
        enum: ['fact', 'preference', 'decision', 'pitfall', 'task_state'],
        description: 'Restrict results to one memory kind.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hits: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                addr: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                body: { type: 'string', required: true },
                status: { type: 'string', required: true },
              },
            },
          },
          tier: { type: 'string', required: true },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.hits.length === 0) {
          return [{ type: 'text', text: `No memories matched (recall tier: ${value.tier}).` }]
        }
        const lines = value.hits.map((hit) => `- [${hit.kind}] ${hit.body}\n  addr: ${hit.addr}`)
        return [{ type: 'text', text: `${lines.join('\n')}\n\n(recall tier: ${value.tier})` }]
      },
    },
    async execute(args) {
      const service = memory.memory
      if (service === null) throw new Error('memory database is unavailable')
      const k = Math.min(20, Math.max(1, Number(args.k ?? 5) || 5))
      const result = await service.recall({
        query: String(args.query ?? ''),
        scope: 'workspace',
        scopeKey: memory.workspaceKey,
        sessionKey: memory.sessionKey,
        workspaceKey: memory.workspaceKey,
        k,
      })
      const hits = result.hits
        .filter((hit) => (args.kind === undefined ? true : hit.kind === args.kind))
        .map((hit) => ({ addr: hit.addr, kind: hit.kind, body: hit.body, status: hit.status }))
      return {
        hits,
        tier: result.tier,
        note:
          result.tier === 'fts'
            ? 'fts is keyword matching (CJK bigram + BM25), not semantic recall; results are not ranked by meaning'
            : `results were re-ranked with ${result.tier} embeddings, but candidates still come from keyword matching first`,
      }
    },
  })

  ctx.tools.register({
    name: 'memory_get',
    description: 'Read one memory verbatim by its `mem://` address (returned by memory_search).',
    parameters: {
      addr: { type: 'string', required: true, description: 'A memory address such as mem://dsh-plugin/0123456789abcdef.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          kind: { type: 'string' },
          body: { type: 'string' },
          status: { type: 'string' },
        },
      },
      render: (_args, value) =>
        value.found
          ? [{ type: 'text', text: `[${value.kind}] ${value.body}\n\n(status: ${value.status})` }]
          : [{ type: 'text', text: 'No memory exists at that address.' }],
    },
    execute(args) {
      const service = memory.memory
      if (service === null) throw new Error('memory database is unavailable')
      const hit = service.get(String(args.addr ?? ''))
      if (hit === undefined) return { found: false }
      return { found: true, kind: String(hit.kind), body: String(hit.body), status: String(hit.status) }
    },
  })

  ctx.tools.register({
    name: 'memory_stats',
    description:
      'Report the cache health of this memory plugin: prompt-cache hit estimation, injection slot usage, recall tier, audit chain state, and whether each optional feature is actually working. Use it to diagnose why memory injection may not be helping.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute() {
      return memory.describe()
    },
  })
}
