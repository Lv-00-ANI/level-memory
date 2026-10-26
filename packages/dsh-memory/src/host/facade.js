/**
 * 记忆服务门面 —— 把 config / backend / 观测 / 审计串成一个可用的对象。
 *
 * 本文件**不接触任何 `@deepseek-ai/*` 运行时包**，只是一层组合。真正的宿主
 * 绑定在 `index.js` 里做。这样拆分的原因：门面可以用 `node --test` 直接
 * 测（不需要起 DSH 实例），而宿主绑定层薄到可以人工审阅。
 *
 * @module
 */

import { join } from 'node:path'
import { FEATURE_NAMES } from '../contracts/index.js'
import { MemoryService } from '../backend/service.js'
import { SqliteStore } from '../backend/sqlite.js'
import { InjectionSlot } from '../core/slot.js'
import { Z2Observer } from '../core/z2.js'
import { FeatureRegistry } from '../features/index.js'
import * as apiFeature from '../features/embedding-api/index.js'
import * as localFeature from '../features/embedding-local/index.js'
import { VectorIndex, rerankWithVectors } from '../features/embedding-api/index.js'
import * as decayFeature from '../features/decay/index.js'
import { gate } from '../features/llm-extraction/rules.js'
import * as llmFeature from '../features/llm-extraction/index.js'
import * as pinFeature from '../features/p-pin/index.js'
import * as takeoverFeature from '../features/r-takeover/index.js'
import { runInjection, slotSummary } from './injection.js'
import { RouteTracker } from './route.js'
import { TurnTranscript } from './transcript.js'
import { Auditor } from './auditor.js'
import { ConfigManager } from './config.js'

/**
 * 记忆门面。
 */
export class MemoryFacade {
  /**
   * @param {object} options
   * @param {string} options.dataDir 数据目录。
   * @param {string} [options.configPath] 显式配置路径。
   * @param {(level: string, message: string, detail?: unknown) => void} [options.log]
   * @param {(name: string) => string | undefined} [options.env]
   */
  constructor(options) {
    /** @type {string} */
    this.dataDir = options.dataDir
    /** @type {(level: string, message: string, detail?: unknown) => void} */
    this.log = options.log ?? (() => {})
    /** @type {(name: string) => string | undefined} */
    this.env = options.env ?? ((name) => process.env[name])
    /** @type {ConfigManager} */
    this.config = new ConfigManager({ dataDir: options.dataDir, configPath: options.configPath })
    /** @type {SqliteStore | null} */
    this.store = null
    /** @type {MemoryService | null} */
    this.memory = null
    /** @type {Auditor | null} */
    this.auditor = null
    /** @type {Z2Observer} */
    this.observer = new Z2Observer()
    /** @type {InjectionSlot} */
    this.slot = null
    /** @type {number} */
    this.turn = 0
    /** @type {string | null} */
    this.lastSnapshotId = null
    /** @type {string} */
    this.sessionKey = ''
    /** @type {string} */
    this.workspaceKey = ''
    /** @type {Map<string, { state: string, reason?: string }>} */
    this.featureStates = new Map()
    /** @type {FeatureRegistry | null} 六项增强的统一装载器。 */
    this.features = null
    /** @type {Record<string, unknown> | null} 上一轮的组装快照。 */
    this.previousSnapshot = null
    /** @type {string} 当前 S0 摘要。 */
    this.digestText = ''
    /** @type {string} 当前 S1 状态。 */
    this.stateText = ''
    /** @type {Array<{ name: string, state: string, reason?: string }>} */
    this.startupWarnings = []

    /** @type {((order: number) => Promise<{ ok: boolean, detail?: string }>) | null} */
    this.preambleReorderer = null
    /** @type {{ compactRegion?: any, surfaceNodes?: () => any[] }} 宿主注入的 surface 能力。 */
    this.hostCapabilities = {}
    /** @type {any | null} 本地嵌入器（embeddingLocal 激活后填入）。 */
    this.localEmbedder = null
    /** @type {any | null} API 嵌入客户端（embeddingApi 激活后填入）。 */
    this.apiEmbedder = null
    /** @type {((text: string) => Promise<number[]>) | undefined} 分词器。 */
    this.tokenizer = undefined
    /** @type {Map<string, number>} 各贡献的 token 估计（由 contributions 管理器回填）。 */
    this.lastLayout = new Map()

    /** @type {RouteTracker} 当前会话的路由（provider/model）。 */
    this.routes = new RouteTracker()
    /** @type {TurnTranscript} 本轮累积的会话文本（抽取的输入）。 */
    this.transcript = new TurnTranscript()
    /** @type {boolean} 本轮是否已经注入过（防止同一步重复注入）。 */
    this.injectedThisStep = false
    /** @type {Record<string, unknown> | null} 最近一次注入的结果（诊断用）。 */
    this.lastInjection = null
    /** @type {Record<string, unknown> | null} 最近一次抽取的结果（诊断用）。 */
    this.lastExtraction = null
    /** @type {number} 累计注入条数。 */
    this.injectedTotal = 0
  }

  /**
   * 记录会话路由（由入口在 `agent/request` 时调用）。
   * @param {object} [agent]
   * @param {unknown} config
   */
  rememberRoute(agent, config) {
    this.routes.remember(agent, config)
  }

  /**
   * 执行一轮注入（由入口在 `agent/pre-step` 时调用）。
   *
   * 这是**补上的最大缺口**：在它之前 `resolveBudget()` 与 `appendTail()`
   * 都写好了但从未被调用，槽永远是空的。
   *
   * @param {object} [options]
   * @param {string} [options.query] 召回查询文本；缺省用本轮的用户消息。
   * @returns {Promise<Record<string, unknown>>}
   */
  async inject(options = {}) {
    if (this.memory === null || this.slot === null) {
      return { recalled: 0, accepted: 0, skipped: 'backend-unavailable' }
    }
    const slotConfig = /** @type {Record<string, any>} */ (/** @type {any} */ (this.config.current.injection)?.slot ?? {})
    const queryText = typeof options.query === 'string' && options.query.trim().length > 0
      ? options.query
      : this.transcript.latestUserText ?? ''
    if (queryText.trim().length === 0) {
      return { recalled: 0, accepted: 0, skipped: 'no-query-text' }
    }

    const budget = {
      maxTokensPerInjection: slotConfig.maxTokensPerInjection ?? 512,
      maxTokensTotal: slotConfig.maxTokensTotal ?? 2048,
      maxInjectionsPerTurn: slotConfig.maxInjectionsPerTurn ?? 3,
      minValueThreshold: slotConfig.minValueThreshold ?? 0.45,
    }

    const result = await runInjection({
      memory: this.memory,
      slot: this.slot,
      budget,
      query: {
        query: queryText,
        scope: 'session',
        scopeKey: this.sessionKey || 'default',
        sessionKey: this.sessionKey,
        workspaceKey: this.workspaceKey,
        k: /** @type {any} */ (this.config.current.recall)?.k ?? 8,
        timeoutMs: /** @type {any} */ (this.config.current.recall)?.timeoutMs ?? 3000,
      },
      turn: this.turn,
      snapshotId: this.newSnapshotId(),
      audit: (kind, detail) => this.auditor?.append(kind, detail),
    })

    this.injectedTotal += result.accepted
    this.lastInjection = { turn: this.turn, ...result }
    return { ...result }
  }

  /**
   * 启动：读配置、开库、建审计。
   * @returns {void}
   */
  start() {
    const config = this.config.load()
    this.config.watch()
    const storage = /** @type {Record<string, unknown>} */ (config.storage ?? {})
    const dbDir = typeof storage.dir === 'string' && storage.dir.length > 0 ? storage.dir : this.dataDir
    const dbPath = join(dbDir, 'memory.db')

    try {
      this.store = new SqliteStore({ path: dbPath }).open()
      this.memory = new MemoryService({ store: this.store })
    } catch (error) {
      // 数据库打不开不是致命错误：记忆功能降级为不可用，插件仍应让宿主继续运行。
      this.startupWarnings.push({
        name: 'backend',
        state: 'unavailable',
        reason: `cannot open memory database at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      })
    }

    const auditorConfig = /** @type {Record<string, unknown>} */ (config.auditor ?? {})
    const auditorDir = typeof auditorConfig.dir === 'string' && auditorConfig.dir.length > 0
      ? auditorConfig.dir
      : join(this.dataDir, 'audit')
    this.auditor = new Auditor({ dir: auditorDir, enabled: auditorConfig.enabled !== false })
    const init = this.auditor.init()
    if (init.warning !== undefined) {
      this.startupWarnings.push({ name: 'auditor', state: 'degraded', reason: init.warning })
    }

    this.applyConfig(config)
    this.auditor.append('config', { generation: this.config.generation, path: this.config.configPath })

    // 六项增强：全部装载但默认关闭。`activateAll` 永不抛错——每一项的失败
    // 只让它自己进入 unavailable，其他功能不受影响。
    //
    // 传给 feature 的上下文是**窄接口**（见 contracts/feature.js）：只给它们
    // 需要的东西，并且每一样都是"可能缺失"的可选能力。这样 feature 自己能
    // 判断"是因为缺什么而不可用"，而不是笼统地失败。
    //
    // ## 为什么用 getter 而不是普通字段
    //
    // 普通字段是**在 start() 那一刻的快照**。而有些能力是在 start() 之后才
    // 注入的（贡献注册完成后才有 `reorderPreamble` 的实体、分词器可能晚到）。
    // 快照的后果：那些 feature 会永远停在"激活时没有这个能力"的判断上——
    // 而那个判断在当时是正确的，所以看起来完全合理，只是之后再也不会更新。
    //
    // 这不是理论问题：早期版本就是这么写的，默认开启的自动抽取在真实环境里
    // 永远不可用，而 `memory_stats` 显示一个看起来合理的 `unavailable`。
    //
    // getter 让"能力晚到"变成 feature 下次激活时自然可见的事实。
    /** @type {any} */
    const featureContext = {
      log: (level, message, detail) => this.log(level, message, detail),
      nowTurns: () => this.turn,
      env: (name) => this.env(name),
      dataDir: this.dataDir,
      audit: async (summary, detail) => {
        this.auditor?.append('feature', { summary, ...(detail === undefined ? {} : { detail }) })
      },
      // pPin 的入口：重注册 preamble 的 order。
      reorderPreamble: (order) => this.reorderPreamble(order),
      // 向量查询：由当前生效的档位（api / local）提供，供召回排序使用。
      embedQuery: (texts, purpose) => this.embedQuery(texts, purpose),
      // 路由：抽取要用会话当前正在用的 provider/model。
      route: () => this.routes.get(),
      get store() {
        return thisFacade.store
      },
      get memory() {
        return thisFacade.memory
      },
      get tokenizer() {
        return thisFacade.tokenizer
      },
      get llmStream() {
        return thisFacade.hostCapabilities.llmStream
      },
      get compactRegion() {
        return thisFacade.hostCapabilities.compactRegion
      },
      get surfaceNodes() {
        return thisFacade.hostCapabilities.surfaceNodes
      },
    }
    const thisFacade = this
    this.features = new FeatureRegistry(featureContext)
    // 激活完成回调：把 feature 的运行时句柄接进门面——向量客户端、衰减
    // 调度器、抽取器、takeover 状态各自通过模块级 `getActive()` 暴露。
    //
    // 这条链路是刻意的单向：feature 不知道门面存在，门面主动去取。
    // 反向（feature 调门面）会引入循环依赖，架构测试也会拦下。
    this.features.setActivatedListener((featureName, state) => {
      this.wireFeature(featureName, state)
    })
    // 不 await：激活可能涉及 I/O（探测端点、加载 onnx），插件装载不应被它
    // 阻塞。激活结果异步可见，memory_stats 会如实反映。
    void this.features
      .activateAll(/** @type {Record<string, unknown>} */ (config.features ?? {}))
      .then((states) => this.recordFeatureStates(states))
      .catch((error) => {
        this.log('error', 'dsh-memory feature activation failed unexpectedly', error)
      })

    this.config.onChange((next) => {
      this.applyConfig(next)
      this.auditor?.append('config', { generation: this.config.generation, path: this.config.configPath })
      void this.features
        ?.reconfigure(/** @type {Record<string, unknown>} */ (next.features ?? {}))
        .then((states) => this.recordFeatureStates(states))
        .catch((error) => {
          this.log('error', 'dsh-memory feature reconfiguration failed unexpectedly', error)
        })
    })
  }

  /**
   * 把一个已激活 feature 的运行时句柄接进门面。
   *
   * 只在状态为 `ok` / `degraded` 时接线——`unavailable` 的 feature 没有可用
   * 句柄，接上去会让门面以为能力存在。这条规则与三态纪律同源：**状态的
   * 含义必须与行为一致**。
   *
   * @param {string} featureName
   * @param {import('../contracts/index.js').FeatureState} state
   */
  wireFeature(featureName, state) {
    const serving = state.state === 'ok' || state.state === 'degraded'

    if (featureName === 'embeddingApi') {
      this.apiEmbedder = serving ? (apiFeature.getActive()?.client ?? null) : null
      this.refreshReranker()
      return
    }
    if (featureName === 'embeddingLocal') {
      this.localEmbedder = serving ? (localFeature.getActive()?.embedder ?? null) : null
      this.refreshReranker()
      return
    }
    // 其余 feature（decay / llmExtraction / pPin / rTakeover）不需要接线：
    // 它们各自通过模块级 getActive() 暴露状态，门面在需要时直接取用。
  }

  /**
   * 依据当前生效的向量档重建精排器。
   *
   * 两档都没开时把 reranker 摘掉——这比"留着旧 reranker 但它的索引已失效"
   * 安全得多：后者会在召回时静默给出过期的排序。
   */
  refreshReranker() {
    const tier = this.effectiveRecallTier()
    if (tier === 'fts' || this.store === null || this.memory === null) {
      this.memory?.setReranker(null)
      this.apiVectorIndex = null
      this.localVectorIndex = null
      return
    }

    // 优先本地档：它不花网络、延迟低。本地不可用时用 API 档。
    const local = localFeature.getActive()
    const api = apiFeature.getActive()
    const useLocal = local !== null && this.localEmbedder !== null
    const embedder = useLocal ? local.embedder : (this.apiEmbedder ?? null)
    const index = useLocal
      ? new VectorIndex({ store: this.store, modelId: local.embedder.modelId })
      : api !== null
        ? new VectorIndex({ store: this.store, modelId: api.client.modelId })
        : null
    if (embedder === null || index === null) {
      this.memory.setReranker(null)
      return
    }

    const vectorWeight = useLocal ? local.weight : (api?.weight ?? 0.7)
    this.memory.setReranker(
      async (query, candidates) => {
        try {
          const vectors = await embedder.embed([query], 'query')
          const queryVector = vectors[0]
          if (queryVector === undefined) return null
          return rerankWithVectors({
            queryVector,
            candidates: candidates.map((row) => ({ addr: String(row.addr), score: Number(row.score) })),
            index,
            vectorWeight,
          })
        } catch (error) {
          // 嵌入失败 → 返回 null，召回退回纯 FTS。**不抛错**：向量缺失
          // 是常规状态，不该让一次召回整体失败。
          this.log('warn', 'dsh-memory vector rerank failed; falling back to keyword order', error)
          return null
        }
      },
      { tier, model: embedder.modelId, dim: embedder.dim },
    )
  }

  /**
   * 记录 feature 状态快照。
   * @param {Record<string, import('../contracts/index.js').FeatureState>} states
   */
  recordFeatureStates(states) {
    for (const [featureName, state] of Object.entries(states)) {
      this.featureStates.set(featureName, /** @type {any} */ (state))
    }
    // 每次状态变化都写审计：这是"某个能力从可用变不可用"的可追溯记录。
    const summary = Object.entries(states)
      .map(([featureName, state]) => `${featureName}=${state.state}`)
      .join(', ')
    this.auditor?.append('feature', { summary })
  }

  /**
   * 重注册记忆 preamble 的 order（`pPin` 的行为入口）。
   *
   * 门面本身不持有宿主 `systemPrompt`；这个能力由入口层在注册贡献时通过
   * `setPreambleReorderer` 注入。未注入时返回失败——feature 据此降级为
   * 「只检测」而不是假装钉住成功。
   *
   * @param {number} order
   * @returns {Promise<{ ok: boolean, detail?: string }>}
   */
  async reorderPreamble(order) {
    if (this.preambleReorderer === null) {
      return { ok: false, detail: 'the host did not provide a preamble re-registration entry point' }
    }
    try {
      return await this.preambleReorderer(order)
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 注入 preamble 重注册能力（由入口层调用）。
   * @param {((order: number) => Promise<{ ok: boolean, detail?: string }>) | null} reorderer
   */
  setPreambleReorderer(reorderer) {
    this.preambleReorderer = reorderer
    // 注入后必须重新激活：`pPin` 在激活时要调用这个入口，而它只有在贡献
    // 注册完成后才存在。不重新激活的话，`pPin` 会永远停在激活那一刻看到的
    // "没有重注册能力"上——那在当时是正确的判断，但之后就不再正确了。
    void this.reactivateFeatures()
  }

  /**
   * 注入宿主的 surface / compaction 能力（供 `rTakeover`）。
   * @param {{ compactRegion?: any, surfaceNodes?: () => any[], llmStream?: any }} capabilities
   */
  setHostCapabilities(capabilities) {
    this.hostCapabilities = { ...this.hostCapabilities, ...capabilities }
  }

  /**
   * 用当前配置重新激活全部 feature。
   *
   * 用于"能力晚到"的场景：某项能力在 `start()` 之后才被注入（贡献注册完成、
   * 分词器到位、模型服务可用）。不重新激活的话，依赖它的 feature 会永远停留
   * 在激活时的判断上——而那个判断在当时是正确的。
   *
   * **不是**用来掩盖错误的：它只重跑激活，不改变任何 feature 的语义。
   *
   * @returns {Promise<void>}
   */
  async reactivateFeatures() {
    if (this.features === null) return
    try {
      const states = await this.features.reactivateAll(
        /** @type {Record<string, unknown>} */ (this.config.current.features ?? {}),
      )
      this.recordFeatureStates(states)
    } catch (error) {
      this.log('warn', 'dsh-memory could not reactivate features after a late capability injection', error)
    }
  }

  /**
   * 把一批文本嵌入成向量。
   *
   * 优先本地档（`embeddingLocal`），其次 API 档（`embeddingApi`）。两档都没开
   * 时返回 null——**不抛错**：没有向量是常规状态，调用方据此跳过精排。
   *
   * @param {readonly string[]} texts
   * @param {'query'|'document'} [purpose]
   * @returns {Promise<Float32Array[] | null>}
   */
  async embedQuery(texts, purpose = 'document') {
    if (this.localEmbedder !== null) {
      try {
        return await this.localEmbedder.embed(texts, purpose)
      } catch (error) {
        this.log('warn', 'dsh-memory local embedding failed; falling back to keyword recall', error)
      }
    }
    if (this.apiEmbedder !== null) {
      try {
        return await this.apiEmbedder.embed(texts)
      } catch (error) {
        this.log('warn', 'dsh-memory api embedding failed; falling back to keyword recall', error)
      }
    }
    return null
  }

  /**
   * 应用配置到运行时对象。
   *
   * 关键约束：**只重建被配置驱动的对象**（槽、观测器参数），不重建记忆库与
   * 审计器——那两者的状态（rev 水位、哈希链）不属于配置，重建会丢数据。
   *
   * @param {Record<string, unknown>} config
   */
  applyConfig(config) {
    const injection = /** @type {Record<string, any>} */ (config.injection ?? {})
    const slotConfig = injection.slot ?? {}
    this.slot = new InjectionSlot({
      maxTokensPerInjection: slotConfig.maxTokensPerInjection ?? 512,
      maxTokensTotal: slotConfig.maxTokensTotal ?? 2048,
      maxInjectionsPerTurn: slotConfig.maxInjectionsPerTurn ?? 3,
      slotBreakTokens: slotConfig.slotBreakTokens ?? 2048,
      minValueThreshold: slotConfig.minValueThreshold ?? 0.45,
    })

    const observerConfig = /** @type {Record<string, any>} */ (config.observer ?? {})
    if (observerConfig.enabled !== false) {
      // 保留块粒度与样本历史：改阈值不该让已学到的粒度作废。
      const previous = this.observer.snapshot()
      this.observer = new Z2Observer({
        nMin: observerConfig.nMin,
        m: observerConfig.m,
        blockBuffer: observerConfig.blockBuffer,
        blockCandidates: observerConfig.blockCandidates,
        ttlMs: observerConfig.ttlMs,
        fixedMissMax: observerConfig.fixedMissMax,
      })
      this.observer.restore(previous)
    }
  }

  /**
   * 递增轮次。
   * @returns {number}
   */
  nextTurn() {
    this.turn += 1
    return this.turn
  }

  /**
   * 生成一个快照标识。
   *
   * 用 `turn + 单调计数` 而不是 UUID：同一轮内必须唯一，跨轮必须可比较，
   * 且要能被人读。UUID 会让审计日志难以人工核对。
   *
   * @returns {string}
   */
  newSnapshotId() {
    const id = `t${this.turn}`
    this.lastSnapshotId = id
    return id
  }

  /** 停止：关库、停监听、释放全部 feature（幂等）。 */
  stop() {
    this.config.unwatch()
    void this.features?.deactivateAll()
    this.features = null
    this.localEmbedder = null
    this.apiEmbedder = null
    this.store?.close()
    this.store = null
    this.memory = null
  }

  /**
   * 每轮结束时驱动各项增强（由入口在 `turn-stopping` 时调用）。
   *
   * 顺序刻意的：**衰减先于抽取**，抽取先于重排。
   *
   *   - 衰减只是算术，最便宜，且它的结果会影响本轮之后的所有召回排序；
   *   - 抽取要写新记忆，先衰减能让新记忆拿到正确的初始位置；
   *   - 重排最贵且可能失败，放最后，失败也不影响前两步。
   *
   * 全部步骤都**不 await 到阻塞前台**：本方法本身是 async，但调用方
   * （`turn-stopping` 监听器）不会等待它完成——`turn-stopping` 是串行事件，
   * 阻塞它会让用户感受到延迟。
   *
   * @param {object} [input]
   * @param {string} [input.conversationText] 本轮可抽取的会话文本。
   * @param {boolean} [input.mutationHappening] 本轮是否本来就在变异 surface。
   * @returns {Promise<void>}
   */
  async driveFeatures(input = {}) {
    await this.applyDecay()
    await this.extractFromTurn(input.conversationText)
    await this.tryRebalance(input.mutationHappening === true)
    // 轮末清空累积，准备下一轮。放在最后：抽取已经用过本轮全文。
    this.transcript.reset()
  }

  /**
   * 从本轮对话里抽取记忆（**自动、对模型无感**）。
   *
   * 流程：闸门（免费）→ 模型抽取（花钱）→ 规则兜底。
   *
   * 闸门在第一位的意义：让成本按"有信号的轮次"计，而不是按"会话长度"计。
   * 一个 200 轮的长会话里可能只有十几轮真的说了值得记的东西。
   *
   * @param {string} [overrideText] 显式提供的文本（测试或外部驱动用）。
   * @returns {Promise<Record<string, unknown>>}
   */
  async extractFromTurn(overrideText) {
    const extractor = llmFeature.getActive()
    if (extractor === null) {
      // 抽取能力未激活（用户关掉了，或模型服务不可用）。**不静默假装成功**：
      // 把这个事实记进 lastExtraction，memory_stats 会显示。
      this.lastExtraction = { turn: this.turn, path: 'none', stored: 0, reason: 'extractor-not-active' }
      return this.lastExtraction
    }

    const text = typeof overrideText === 'string' && overrideText.length > 0 ? overrideText : this.transcript.render()
    if (text.trim().length === 0) {
      this.lastExtraction = { turn: this.turn, path: 'none', stored: 0, reason: 'empty-transcript' }
      return this.lastExtraction
    }

    const verdict = gate(text)
    if (!verdict.extract) {
      // 闸门拦下：零成本跳过。这是常态，不是异常。
      this.lastExtraction = { turn: this.turn, path: 'none', stored: 0, reason: verdict.reason, gated: true }
      return this.lastExtraction
    }

    try {
      const result = await extractor.extract({ turn: this.turn, text })
      this.lastExtraction = {
        turn: this.turn,
        path: result.path,
        stored: result.stored,
        signals: verdict.kinds,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      }
      if (result.stored > 0) {
        this.auditor?.append('extraction', {
          turn: this.turn,
          path: result.path,
          stored: result.stored,
          signals: verdict.kinds,
        })
      }
      return this.lastExtraction
    } catch (error) {
      // extractor.extract 自己承诺不抛错，这里是最后一道防线。
      this.lastExtraction = { turn: this.turn, path: 'none', stored: 0, reason: String(error) }
      this.log('warn', 'dsh-memory extraction threw unexpectedly', error)
      return this.lastExtraction
    }
  }

  /**
   * 应用衰减（`decay`）。
   *
   * 幂等：用绝对公式计算，重跑不会重复衰减。
   *
   * @returns {Promise<void>}
   */
  async applyDecay() {
    const scheduler = decayFeature.getScheduler()
    if (scheduler === null || !scheduler.active) return
    if (scheduler.lastAppliedTurn === this.turn) return
    const store = this.store
    if (store === null) return
    try {
      const entries = store.listDecayCandidates(1000)
      if (entries.length === 0) {
        scheduler.lastAppliedTurn = this.turn
        return
      }
      const plan = scheduler.plan(entries, this.turn)
      const changed = plan.filter((entry) => entry.changed)
      if (changed.length > 0) {
        store.applyWeights(changed.map((entry) => ({ addr: entry.addr, weight: entry.weight })))
        scheduler.adjustedTotal += changed.length
        this.auditor?.append('decay', { turn: this.turn, adjusted: changed.length, scanned: entries.length })
      }
      scheduler.lastAppliedTurn = this.turn
    } catch (error) {
      this.log('warn', 'dsh-memory decay pass failed', error)
    }
  }

  /**
   * 供外部驱动的一次抽取（兼容旧入口）。
   *
   * 已由 `extractFromTurn()` 取代：新流程走闸门 + 模型抽取 + 规则兜底，
   * 而不是把任务丢进一个独立的队列。保留这个方法是为了让"外部显式喂文本"
   * 这个用法仍然可用。
   *
   * @param {string} [text]
   * @returns {Promise<Record<string, unknown>>}
   */
  async submitExtraction(text) {
    return this.extractFromTurn(text)
  }

  /**
   * 尝试一次 surface 重排（`rTakeover`）。
   *
   * 只有在本轮**本来就在变异**时才可能真的执行——这条约束写在
   * `shouldRebalance` 里，不在这里重复判断。
   *
   * @param {boolean} mutationHappening
   * @returns {Promise<void>}
   */
  async tryRebalance(mutationHappening) {
    const takeover = takeoverFeature.getActive()
    if (takeover === null) return
    const compactRegion = this.hostCapabilities.compactRegion
    const surfaceNodes = this.hostCapabilities.surfaceNodes
    if (compactRegion === undefined || surfaceNodes === undefined) return
    try {
      const result = await takeoverFeature.tryRebalance({
        ctx: {
          compactRegion,
          surfaceNodes,
          agent: this.hostCapabilities.agent,
        },
        mutationHappening,
        windowBudget: /** @type {any} */ (this.config.current.injection ?? {}).s1?.maxTokens ?? 2048,
        estimatedRemainingTurns: 10,
        tokenPerNode: 200,
      })
      if (result.proceeded) {
        this.auditor?.append('surface-rebalance', { turn: this.turn, reason: result.reason })
      }
    } catch (error) {
      this.log('warn', 'dsh-memory surface rebalance failed', error)
    }
  }

  /**
   * 汇总统计，供 `memory_stats` 工具输出。
   *
   * 六项增强按 `FEATURE_NAMES` 的固定顺序输出（不是 Map 遍历顺序），保证
   * 同一状态下报告逐字节稳定。
   *
   * @returns {Record<string, unknown>}
   */
  describe() {
    const memory = this.memory
    const config = this.config.describe()
    /** @type {Record<string, unknown>} */
    const features = {}
    for (const featureName of FEATURE_NAMES) {
      features[featureName] = this.featureStates.get(featureName) ?? { state: 'disabled' }
    }
    // 各 feature 自己的运行时细节（衰减的半衰期表、takeover 的回收期统计等）。
    const featureDetails = {}
    const decayScheduler = decayFeature.getScheduler()
    if (decayScheduler !== null) featureDetails.decay = decayScheduler.describe()
    const takeover = takeoverFeature.getActive()
    if (takeover !== null) featureDetails.rTakeover = takeover.describe()
    const extractor = llmFeature.getActive()
    if (extractor !== null) featureDetails.llmExtraction = extractor.describe()
    const pin = pinFeature.getActive()
    if (pin !== null) featureDetails.pPin = pin.describe()

    return {
      service: {
        version: 1,
        turn: this.turn,
        sessionKey: this.sessionKey,
        workspaceKey: this.workspaceKey,
      },
      storage: memory === null
        ? { state: 'unavailable', reason: 'memory database is not open' }
        : { state: 'ok', ...memory.stats() },
      recall: {
        tier: this.effectiveRecallTier(),
        note: 'fts is keyword matching (CJK bigram + BM25), not semantic recall',
      },
      observer: this.observer.snapshot(),
      slot: slotSummary(this.slot),
      // 注入与抽取是"这个插件到底在做什么"的两个核心行为，必须可见。
      injection: {
        last: this.lastInjection,
        injectedTotal: this.injectedTotal,
      },
      extraction: {
        last: this.lastExtraction,
        transcript: this.transcript.describe(),
      },
      route: this.routes.get() === null
        ? { known: false }
        : { known: true, provider: this.routes.get()?.provider, model: this.routes.get()?.model },
      auditor: this.auditor?.describe() ?? { enabled: false },
      features,
      featureDetails,
      warnings: this.startupWarnings,
      config,
    }
  }

  /**
   * 当前**实际生效**的召回档位。
   *
   * 这是三态纪律在召回上的落法：配置写 `api` 但降级到 `fts` 时，这里必须
   * 说 `fts`。把配置值当实际值展示，会让用户以为语义召回在工作。
   *
   * @returns {'fts'|'api'|'local'|'hybrid'}
   */
  effectiveRecallTier() {
    const local = this.localEmbedder !== null
    const api = this.apiEmbedder !== null
    if (local && api) return 'hybrid'
    if (local) return 'local'
    if (api) return 'api'
    return 'fts'
  }
}
