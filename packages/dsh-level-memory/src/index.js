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

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { estimateTokens } from './core/budget.js'
import { memoryGetPayload, renderMemoryGet } from './host/memory-get.js'
import { MemoryFacade } from './host/facade.js'
import { CONTEXT_CONTRIBUTION_NAMES, CONTRIBUTION_NAMES, Render, hashRendering, preambleText } from './host/contributions.js'
import { ContributionManager } from './host/contributions-manager.js'
import { createSkillProvider } from './host/skill-provider.js'
import { prepareToolDefinition } from './host/tool-schema.js'
import { provideSeam } from './host/seam.js'
import { classifySource, toolOutcome, visibleText } from './host/transcript.js'
import { stripOwnSections } from './features/shared/sanitize.js'


/** 插件在 Loader 里的名字。 */
export const name = 'dsh-level-memory'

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
 * 运行期可变的全部配置在 `$DSH_HOME/storages/dsh-level-memory/config.yaml`。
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
 * ## 改名兼容：旧目录存在就继续用它
 *
 * 项目从 `dsh-memory` 改名为 `dsh-level-memory`。已经装过的用户在新目录名下
 * 没有数据，但旧目录里有他们全部的记忆。
 *
 * 三种做法各有代价：
 *
 *   1. 直接用新目录 —— 用户的记忆"消失"（文件还在，但插件读不到）
 *   2. 自动把旧目录搬过去 —— 要写文件系统，而宿主可能正持有旧库句柄
 *      （Windows 上会直接失败，还留下半个迁移状态）
 *   3. **旧目录存在就继续用** —— 零风险，用户可自行改名
 *
 * 选 3。`memory_stats` 会显示实际使用的目录，用户看到后可以自己决定何时把
 * 目录改成新名字（改名后下次启动自然用新目录）。
 *
 * @returns {string}
 */
export function defaultDataDir() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home.length > 0 ? home : join(homedir(), '.dsh')
  const next = join(base, 'storages', 'dsh-level-memory')
  const legacy = join(base, 'storages', 'dsh-memory')
  try {
    if (existsSync(legacy) && !existsSync(next)) return legacy
  } catch {
    // 探测失败时用新目录：不该因为一次探测异常就让插件起不来。
  }
  return next
}

/**
 * 报告一次致命的启动失败 —— 走三条**都不依赖插件自身状态**的通道。
 *
 * ## 为什么需要这个
 *
 * `failOpen: true` 的意图是"记忆坏了不要拖累宿主"，但它的副作用是
 * **失败也告诉不了任何人**：
 *
 *   - `ctx.logger` 在 headless 宿主下没有任何输出
 *   - 工具没注册时 `memory_stats` 也调不到，等于没有出口
 *
 * 实测报告里"装上等于没装"就是这个组合：插件抛了异常、被 catch 吞掉、
 * 一切看起来正常，而数据目录、工具、注入全都没有。
 *
 * ## 三条通道
 *
 * 1. **stderr**（`console.error`）：进程级，任何宿主都一定有；
 * 2. **`last-error.json`**：落到数据目录，用户排查时有东西可看。刻意用
 *    JSON 而不是日志行——它要能被脚本读；
 * 3. **logger**：正常宿主里进日志系统，不额外制造噪音。
 *
 * 通道之间互不依赖：任何一条成功就够用户发现"它没起来"。
 *
 * @param {string} dataDir 数据目录（可能还不存在）。
 * @param {string} phase 失败阶段（如 `facade-start`、`tool-register`）。
 * @param {unknown} error
 * @param {(level: string, message: string, detail?: unknown) => void} log
 */
export function reportStartupFailure(dataDir, phase, error, log) {
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined
  const record = {
    at: new Date().toISOString(),
    plugin: name,
    phase,
    message,
    ...(stack === undefined ? {} : { stack }),
    hint:
      'memory features are disabled for this run. This file exists so the failure stays visible: ' +
      'with failOpen: true the host keeps running, so nothing else would report it.',
  }

  // 通道 1：stderr。不依赖任何宿主 API。
  try {
    console.error(`[${name}] startup failed during ${phase}: ${message}`)
    if (stack !== undefined) console.error(stack)
  } catch {
    // 连 stderr 都写不了就只能放弃这一条。
  }

  // 通道 2：落盘。目录不存在时尝试创建——"第一次启动就失败"正是这种场景。
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'last-error.json'), JSON.stringify(record, null, 2), 'utf8')
  } catch {
    // 盘也写不了：stderr 已经承担了告知义务。
  }

  // 通道 3：宿主日志。
  try {
    log('error', `${name} startup failed during ${phase}; memory features are disabled`, error)
  } catch {
    // ignore
  }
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

  // ── 0. 先收集宿主能力，再启动门面 ──────────────────────────────
  //
  // **顺序是硬要求。** `facade.start()` 会立即激活六项增强，而增强在激活时
  // 就要检查自己依赖的能力是否存在（`llmStream`、`compactRegion`、分词器）。
  // 如果先 start() 再注入能力，`llmExtraction` 会在激活那一刻发现"没有
  // 模型调用能力"并进入 `unavailable`——之后**再也不会重新激活**。
  //
  // 这不是理论风险：早期版本就是这么写的，结果是默认开启的自动抽取在真实
  // 环境里永远不工作，而 `memory_stats` 会显示一个看起来合理的 `unavailable`。
  /** @type {Record<string, unknown>} */
  const capabilities = {}

  const compactionService = ctx.get('compaction')
  if (compactionService !== null && compactionService !== undefined) {
    capabilities.compactRegion = compactionService.compactRegion.bind(compactionService)
    capabilities.surfaceNodes = () => {
      try {
        // 当前会话的 surface 节点；拿不到时返回空数组（feature 会报 degraded）。
        //
        // **必须用 `ctx.get`**：`agent` 不是本插件声明的服务，直接读
        // `ctx.agent` 会被 Cordis 的上下文 Proxy 判为
        // `cannot get property "agent" without inject` 而抛错——实测里这个
        // 异常会让整个 `apply()` 提前返回，插件静默不工作。
        const agent = ctx.get('agent')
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
    }
  }

  // 模型调用：抽取要用**会话当前正在用的** provider/model。
  //
  // `ctx.llm.stream()` 是唯一的模型调用入口。透传给门面后，由
  // `llmExtraction` 在拿到当前路由时使用——不引入第二套凭据，也不读 DSH 的
  // API key。
  // 技能检索：宿主的 `ctx.web` 是**服务**（不是只给模型的工具），可以直接调。
  // 这里只做形状适配（`(query) => results[]`）；白名单校验在 core 里做第二道。
  const webService = ctx.get('web')
  if (webService !== null && webService !== undefined && typeof webService.search === 'function') {
    capabilities.webSearch = async (query) => {
      const result = await webService.search({ query, maxResults: 10 })
      const items = Array.isArray(result) ? result : (result?.results ?? [])
      return items.map((item) => ({
        name: String(item?.title ?? item?.name ?? ""),
        url: String(item?.url ?? ""),
        description: String(item?.snippet ?? item?.description ?? ""),
      }))
    }
  }

  const llmService = ctx.get('llm')
  if (llmService !== null && llmService !== undefined && typeof llmService.stream === 'function') {
    capabilities.llmStream = (options) => llmService.stream(options)
  }

  try {
    facade = new MemoryFacade({
      dataDir: defaultDataDir(),
      ...(resolved.configPath.length > 0 ? { configPath: resolved.configPath } : {}),
      log,
    })
    // 能力必须在 start() 之前注入，理由见上面。
    facade.setHostCapabilities(capabilities)
    // **`ctx.get('tokenizer')`，不是 `ctx.tokenizer`。**
    //
    // `tokenizer` 不是本插件声明的服务，也没有任何插件 provide 它。直接读
    // `ctx.tokenizer` 会被 Cordis 的上下文 Proxy 判为
    // `cannot get property "tokenizer" without inject` 而抛错——而那个异常
    // 会被下面的 catch 接住，插件静默不启动、一个工具都不注册、数据目录也
    // 不建。实测报告里"装上等于没装"就是这个。
    const tokenizer = ctx.get('tokenizer')
    if (typeof tokenizer === 'function') {
      facade.tokenizer = tokenizer
    }

    // ── 接宿主的 token 计量（P1-1）──
    //
    // **同样必须用 `ctx.get('tokenMeter')`**，理由与上面 tokenizer 完全一样：
    // `tokenMeter` 不是本插件声明的服务，直接读 `ctx.tokenMeter` 会被 Cordis
    // 的上下文 Proxy 判为 "cannot get property without inject" 而抛错，
    // 那个异常会被外层 catch 接住 → 插件静默不启动。
    //
    // 这正是"注释承诺了但从未兑现"的那一处：`budget.js` 从第一天就写着
    // "当 ctx.tokenMeter 可用时用实测值"，而从没接过。接上之后 token 估计
    // 从 `ceil(字节/3)` 切到宿主口径——中文场景下的预算利用率从 38% 到接近 100%。
    //
    // 拿不到也不影响启动：`attachTokenMeter(undefined)` 会装一个
    // 与宿主同密度的回落估计器，并在 `memory_stats` 里如实标注档位。
    let tokenMeter
    try {
      tokenMeter = ctx.get('tokenMeter')
    } catch {
      // 某些宿主版本没有这个服务，`ctx.get` 可能抛也可能返回 undefined。
      tokenMeter = undefined
    }
    facade.attachTokenMeter(/** @type {any} */ (tokenMeter))

    facade.start()

    // ── 双轨：按需挂载统一后端 ──
    //
    // `memory.core = 'next'` 时才做，且**不阻塞**插件启动：
    // 动态解析 core 需要 await，而 apply() 必须是同步可返回的
    // （Loader 不等一个插件 apply 完成才继续装配）。
    //
    // 失败时保留 legacy 并记一条降级 —— 用户能接受"用的是旧后端"，
    // 不能接受"记忆功能整个消失且不提示"（实测报告缺陷 42/44 的教训）。
    if (facade.backendPreference === 'next') {
      void import('./backend/bridge.js')
        .then((bridge) => facade.attachCoreBackend(bridge))
        .then((result) => {
          if (result.ok && result.backend === 'next') {
            log('info', 'dsh-level-memory switched to the unified backend (memory-core)')
          } else if (result.reason !== undefined) {
            log('warn', `dsh-level-memory kept the legacy backend: ${result.reason}`)
          }
        })
        .catch((error) => {
          log('warn', 'dsh-level-memory could not attach the unified backend; keeping legacy', error)
        })
    }
  } catch (error) {
    // 门面起不来：不注册任何东西，但也不抛出——宿主继续运行。
    reportStartupFailure(facade?.dataDir ?? defaultDataDir(), 'facade-start', error, log)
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

  // ── 1b. 把 `.level-memory/skill/` 接进原生技能目录 ──────────────
  //
  // 走 `ctx.skills.registerProvider`（`dsh-skill` 是 provider 注册表）：
  // 目录合并、同名裁决、正文加载、目录刷新都由宿主完成，我们只提供来源。
  //
  // 为什么不用自己的注入：技能是**可调用的能力**（模型要看见名字与描述、
  // 按需加载正文、用户要能 `/name` 调），自己注入复刻不出来。
  //
  // 没有 `ctx.skills` 时**跳过并记一条**，不是错误：裁剪过的组合可能没挂
  // 技能注册表（例如纯 MCP 场景）。
  try {
    const skills = /** @type {any} */ (ctx).skills
    if (skills !== undefined && typeof skills.registerProvider === 'function') {
      const provider = createSkillProvider({ log })
      const dispose = skills.registerProvider(() => provider)
      memory.skillProvider = { state: 'ok', provider: provider.name }
      ctx.effect?.(() => () => {
        try {
          dispose?.()
        } finally {
          provider.dispose()
        }
      }, 'dsh-level-memory skill provider')
    } else {
      memory.skillProvider = {
        state: 'unavailable',
        reason: 'this composition has no ctx.skills registry; .level-memory/skill/ is not exposed',
      }
    }
  } catch (error) {
    memory.skillProvider = {
      state: 'degraded',
      reason: error instanceof Error ? error.message : String(error),
    }
    log('warn', 'dsh-level-memory could not register its skill provider', error)
  }

  // ── 2. 监听会话事件，采集缓存观测与会话文本 ────────────────────
  //
  // 一个监听器做三件事：喂 Z2 观测（usage）、喂会话文本累积（抽取输入）、
  // 清空跨轮状态。订阅在 ctx 上注册，随插件卸载自动释放。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        // 先处理事件头（会话标识、compaction 摘要），再采集文本——否则
        // 实时提取可能用到旧的 sessionKey，把记忆写进错误的会话作用域。
        handleSessionEvent(memory, session, event, log)
        // 生命周期：任何事件都算"会话还活着"；`turn/end` 视为转空闲并记录收尾截止时刻。
        try {
          memory.lifecycleGate.note(event)
        } catch (error) {
          log('warn', 'dsh-level-memory could not update the lifecycle state', error)
        }
        collectTranscript(memory, event)
        refreshTodos(memory, ctx, session)
        // 实时提取：用户一说完就抽，不等轮末。
        // 不 await：事件处理是同步通道，阻塞它会拖慢整个 session 写入。
        if (event?.type === 'user/message') {
          void memory.extractNow().catch((error) => {
            log('warn', 'dsh-level-memory real-time extraction failed', error)
          })
        }
      } catch (error) {
        // 单个事件处理失败不影响后续事件。
        log('warn', 'dsh-level-memory failed to process a session event', error)
      }
    })
  } catch (error) {
    log('error', 'dsh-level-memory could not subscribe to session events', error)
    memory.startupWarnings.push({
      name: 'observer',
      state: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    })
  }

  // ── 2a. 记住当前路由（provider/model）──────────────────────────
  //
  // `agent/request` 是 waterfall：`next()` 返回本轮最终的 `LlmCallConfig`。
  // 这是**唯一**能拿到"实际生效路由"的地方——默认模型服务拿到的是默认值，
  // 而会话可能已经覆盖它。
  //
  // 拿到路由有两个用途：抽取调用要用同一个模型；`memory_stats` 要显示它。
  try {
    ctx.on('agent/request', async (payload, next) => {
      // 先让下游算出本轮配置，再记录，最后原样返回——不改变任何行为。
      const config = await next()
      try {
        memory.rememberRoute(payload?.agent, config)
      } catch (error) {
        log('warn', 'dsh-level-memory could not record the session route', error)
      }
      return config
    })
  } catch (error) {
    log('warn', 'dsh-level-memory could not subscribe to agent/request', error)
  }

  // ── 2b. 每步请求之前执行注入 ───────────────────────────────────
  //
  // 这是**补上的最大缺口**：`resolveBudget()` 与 `appendTail()` 早就写好了，
  // 但在接上这条线之前从未被调用，槽永远是空的。
  //
  // 为什么不 await 到阻塞：注入有硬截止（`recall.timeoutMs`，默认 3s），
  // 超过就跳过本轮。宁可这一轮不注入，也不让用户的请求卡住。
  //
  // 注意：`next()` 必须**无论如何都调用**——否则这一步的模型请求永远不会
  // 发出。所以注入放在 try 里，`next()` 放在 finally 之前无条件执行。
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      try {
        // surface 节点：I3 检查（R 批结构）与 Z4 转移（选可压缩区间）都要它。
        if (typeof capabilities.surfaceNodes === 'function') {
          memory.rNodes = capabilities.surfaceNodes()
        }
        memory.hostCapabilities.agent = payload?.agent
        await memory.inject()
      } catch (error) {
        log('warn', 'dsh-level-memory injection failed; continuing without it', error)
      }
      // 原样把决策交给下游——我们不改 messages，只改自己的槽。
      return next()
    })
  } catch (error) {
    log('warn', 'dsh-level-memory could not subscribe to agent/pre-step', error)
  }

  // ── 2c. 每轮结束时抽取记忆（对模型无感）────────────────────────
  //
  // `turn-stopping` 是串行事件，**阻塞它会让用户感受到延迟**。所以这里只
  // 发起而不 await：投递即返回。
  try {
    ctx.on('agent/turn-stopping', () => {
      void memory.driveFeatures({ mutationHappening: false }).catch((error) => {
        log('warn', 'dsh-level-memory feature drive failed', error)
      })
    })
  } catch (error) {
    log('warn', 'dsh-level-memory could not subscribe to turn-stopping', error)
  }

  // ── 2e. 让 feature 看到后注入的能力（可选）────────────────────
  //
  // 绝大多数能力在 start() 之前就注入了（见文件开头）。但有几项只能在
  // 插件挂载后才知道（例如 pPin 需要的重注册入口由 ContributionManager
  // 提供）。这里把它们补进门面，并**重新激活**一次已就绪的 feature——
  // 否则它们会永远停在激活时看到的状态。
  //
  // 同样是 `ctx.get`：见上面 tokenizer 那段注释。
  const lateTokenizer = ctx.get('tokenizer')
  if (typeof lateTokenizer === 'function' && memory.tokenizer === undefined) {
    memory.tokenizer = lateTokenizer
  }
  // ── 3. 注册工具 ────────────────────────────────────────────────
  try {
    registerTools(ctx, memory, log)
  } catch (error) {
    log('error', 'dsh-level-memory could not register tools', error)
    memory.startupWarnings.push({
      name: 'tools',
      state: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    })
  }

  // ── 3b. 提供 ctx.memory 服务缝（可选）─────────────────────────
  //
  // 让**别的插件**能用我们的记忆，而不只是"通过模型调工具"。
  //
  // 动态 import `@deepseek-ai/cordis`：它是 peer 依赖，只在真实宿主里存在。
  // 静态 import 会让"宿主没装 cordis"变成"插件加载失败"——那违反 fail-open。
  // 拿不到 Service 就退化成"没有服务缝"，并在 memory_stats 里说明。
  void provideSeam(ctx, memory, log).then((result) => {
    memory.seamStatus = result
    if (!result.provided) {
      log('warn', 'dsh-level-memory could not provide the ctx.memory service seam', result.reason)
    }
  })

  // ── 4. 卸载时释放资源 ──────────────────────────────────────────
  ctx.on('dispose', () => {
    try {
      contributions.releaseAll()
      memory.stop()
    } catch {
      // 卸载失败不应影响宿主退出。
    }
  })

  log('info', 'dsh-level-memory started', { dataDir: memory.dataDir })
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
 * 把一条会话事件喂进本轮文本累积器。
 *
 * ## 采集范围：宽进，判断交给模型
 *
 * 值得记的内容可能出现在**任何一类发言**里：
 *
 * | 来源 | 可能包含 |
 * |---|---|
 * | 用户发言 | 偏好、指令、决定、约束 |
 * | 代理发言 | 决定的理由、结论、"以后就这样" |
 * | 子代理回复 | 调研结论、独立判断 |
 * | 工具往返 | 读到的文件内容、命令输出、报错与修复 |
 * | 注入型上下文 | AGENTS.md 的项目约定、工作目录、策略 |
 *
 * 所以这里**不预筛"值不值得记"**——那是模型的活。这里只做两件事：
 *
 *   1. **打来源标签**：让模型知道哪句是用户说的、哪句是命令输出。没有标签
 *      它会把文件里写的 "always use X" 记成用户偏好。
 *   2. **剥掉我们自己的输出**：我们自己注入的记忆快照不能喂回去（自反馈）。
 *      这是精确剥离，不是按来源硬筛——同一份快照里别人的内容照常收录。
 *
 * ## 为什么不采思考过程
 *
 * `thinking` 块不是会话事实，且极易裹入自我怀疑与试探性表述。把它当记忆
 * 素材会让库里充满没被采纳的猜想。
 *
 * @param {MemoryFacade} memory
 * @param {any} event
 */
export function collectTranscript(memory, event) {
  const type = event?.type
  if (type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result') return

  const message = event.data?.message ?? event.data
  const source = message?.source ?? {}
  const kind = classifySource(
    typeof source.kind === 'string' ? source.kind : undefined,
    typeof source.form === 'string' ? source.form : undefined,
  )
  // `null` = 不作为抽取输入（目前只有 compaction 检查点，它是 S0 的输入）。
  if (kind === null) return

  if (type === 'tool/result') {
    const outcome = toolOutcome(message)
    memory.transcript.addTool(outcome.toolName, outcome.output, outcome.isError)
    return
  }

  if (type === 'assistant/message') {
    // 助手的可见文本：决定与理由常在这里陈述。工具调用块不在这里处理——
    // 它们的结果会以 tool/result 事件单独到达。
    memory.transcript.addAssistant(visibleText(message))
    return
  }

  // ── user/message：按来源分类 ──────────────────────────────────
  //
  // 这一类最容易被误处理：DSH 有二十多种 source kind，其中只有一部分是
  // 真人输入，其余是框架注入的上下文。按 kind 分流，并给每类打上正确的标签。
  if (kind === 'user') {
    memory.transcript.addUser(visibleText(message))
    return
  }
  if (kind === 'subagent') {
    memory.transcript.addSubagent(visibleText(message), typeof source.senderSessionId === 'string' ? 'relay' : undefined)
    return
  }
  if (kind === 'agent') {
    memory.transcript.addAssistant(visibleText(message))
    return
  }

  // `context`：注入型内容。
  //
  // **必须剥掉我们自己的段**：这份快照里就有我们刚注入的记忆，喂回去就是
  // 自反馈。但不能整条丢弃——同一个快照里还有别的插件注入的项目约定。
  const snapshotText = visibleText(message)
  if (snapshotText.length === 0) return
  const { text, stripped } = stripOwnSections(
    source.sections,
    CONTEXT_CONTRIBUTION_NAMES,
    snapshotText,
  )
  if (stripped.length > 0) {
    memory.transcript.ownSnapshotStripped += 1
  }
  if (text.length === 0) return
  const detail = typeof source.kind === 'string' ? source.kind : undefined
  memory.transcript.addContext(text, detail)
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

  // ── 会话标识：每会话隔离要靠它 ────────────────────────────────
  //
  // 在每条事件上刷新（而不是只在启动时读一次）：会话可能在插件装载之后
  // 才建立，或者一个进程里有多个会话。
  try {
    const sessionId = session?.header?.sessionId ?? session?.id ?? session?.header?.id
    if (typeof sessionId === 'string' && sessionId.length > 0 && memory.sessionKey !== sessionId) {
      memory.sessionKey = sessionId
    }
    const workspace =
      session?.header?.workspaceKey ??
      session?.header?.cwd ??
      session?.workspaceKey
    if (typeof workspace === 'string' && workspace.length > 0) {
      // 走门面而不是直接赋字段：门面还要把工作区转发给 core，
      // 文档层据此决定 `.level-memory` 落在哪（设计 §2）。
      //
      // 早先是 `memory.workspaceKey = workspace` —— 那样 core 永远不知道
      // 工作区存在，文档只能落在 `<home>/docs` 回退目录里。
      const result = memory.setWorkspace(workspace)
      if (result.docs?.applied === true && result.docs.source === 'workspace') {
        log('info', `document layer moved to ${result.docs.root}`)
      }
    }
  } catch {
    // 会话头部形状不符不影响后续处理。
  }

  // ── compaction 摘要 → S0 的免费来源 ────────────────────────────
  //
  // `compaction-basic` 压缩上下文后会写一条 `user/message`，`source.kind`
  // 是 `compact-checkpoint`，正文包在 `<compacted-summary>` 里。那份摘要
  // 已经概括了被压掉的历史——正好是 S0 想要的东西，零额外调用。
  if (event?.type === 'user/message') {
    try {
      memory.ingestCompactionSummary(event.data?.message ?? event.data)
    } catch (error) {
      log('warn', 'dsh-level-memory could not ingest a compaction summary', error)
    }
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

  // Z4 需要"本轮 prompt 有多大"来估算 R 窗口。
  memory.lastPromptTokens = promptTokens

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
 * 从会话投影里读待办，喂给 S1。
 *
 * `ctx.sessionProjections.snapshot(session)` 返回 `{ asOfSeq, values }`，
 * `values.todos` 是 `dsh-tool-todo` 注册的单元。
 *
 * **全程可选**：没有这个服务、没有 todo 单元、或者形状不对，都只是让 S1
 * 少一块内容，不影响其他任何东西。
 *
 * @param {MemoryFacade} memory
 * @param {any} ctx
 * @param {any} session
 */
export function refreshTodos(memory, ctx, session) {
  try {
    const projections = ctx.get?.('sessionProjections')
    if (projections === null || projections === undefined) return
    if (typeof projections.snapshot !== 'function') return
    const snapshot = projections.snapshot(session)
    const todos = snapshot?.values?.todos
    const items = Array.isArray(todos) ? todos : Array.isArray(todos?.items) ? todos.items : null
    if (items === null) return
    /** @type {{ content: string, status: string }[]} */
    const normalized = []
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const content = typeof item.content === 'string' ? item.content : typeof item.text === 'string' ? item.text : ''
      if (content.trim().length === 0) continue
      normalized.push({
        content,
        status: typeof item.status === 'string' ? item.status : 'pending',
      })
    }
    memory.todos = normalized
  } catch {
    // 投影读取失败只是少了待办这一块内容。
  }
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
  /**
   * 注册一个工具，**schema 不合格就跳过它**。
   *
   * ## 为什么必须在这里兜住
   *
   * 工具 schema 写错的代价不是"这个工具不可用"，而是**该会话的每一次模型
   * 请求都被宿主拒绝**（`INVALID_REQUEST`）——连普通对话都发不出去。实测
   * 报告里的第三道阻断就是这个。
   *
   * 所以注册前先本地编译 + 校验（`prepareToolDefinition`），不合格就跳过并
   * 记一条 startupWarning（`memory_stats` 里可见）。宁可少一个工具，也不能
   * 让整个会话失联。
   *
   * @param {object} definition
   * @returns {boolean} 是否注册成功。
   */
  const register = (definition) => {
    const name = typeof definition.name === 'string' ? definition.name : '(unnamed)'
    try {
      ctx.tools.register(prepareToolDefinition(definition))
      return true
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log('error', `dsh-level-memory skipped tool "${name}": ${reason}`, error)
      memory.startupWarnings.push({
        name: `tool:${name}`,
        state: 'unavailable',
        reason: `its schema is not accepted by this host, so the tool was not registered: ${reason}`,
      })
      return false
    }
  }

  register({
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
        // 召回作用域跟随隔离策略：默认只查本会话。
        ...memory.recallScope(),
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
            : result.tier === 'llm'
              ? 'candidates come from keyword matching first, then the session model re-ranked them by meaning'
              : `results were re-ranked with ${result.tier} embeddings, but candidates still come from keyword matching first`,
      }
    },
  })

  register({
    name: 'memory_get',
    description:
      'Read one memory by its `mem://` address (returned by memory_search). ' +
      'The body is capped at max_bytes (default 4096) so one long memory cannot eat the context; ' +
      'when that happens the result says so and gives the next offset to continue from.',
    parameters: {
      addr: { type: 'string', required: true, description: 'A memory address such as mem://dsh-plugin/0123456789abcdef.' },
      offset: { type: 'number', description: 'Byte offset to start from (default 0). Use the next_offset from a truncated result.' },
      max_bytes: { type: 'number', description: 'Maximum bytes of body to return (default 4096, max 65536).' },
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
          // 体积上限的如实报告（P1-4）。**不能让模型以为看到的就是全部的。**
          truncated: { type: 'boolean' },
          body_bytes: { type: 'number' },
          offset: { type: 'number' },
          next_offset: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderMemoryGet(value) }],
    },
    execute(args) {
      const service = memory.memory
      if (service === null) throw new Error('memory database is unavailable')
      const hit = service.get(String(args.addr ?? ''))
      if (hit === undefined) return { found: false }
      return memoryGetPayload(hit, args)
    },
  })

  register({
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
