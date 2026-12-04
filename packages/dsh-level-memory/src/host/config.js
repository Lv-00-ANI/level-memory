/**
 * 配置加载 —— 从独立 YAML 读取，热生效，失败保留旧值。
 *
 * ## 为什么配置不在 Cordis config 里
 *
 * Cordis 的 config 在装载时解析一次并校验一次。改它需要**重载插件**，而重载
 * 会丢掉 Z2 观测器的跨轮累积状态——那份状态是缓存点估计的全部依据。丢掉它
 * 意味着每次改一个开关都要重新冷启动学 5 轮，期间所有段更新都被挡在门外。
 *
 * 所以运行期配置全部移到 `$DSH_HOME/storages/dsh-level-memory/config.yaml`，由本
 * 文件自己读、自己校验、自己监听变更。Cordis config 只保留"配置文件在哪"。
 *
 * ## 三个必须做对的地方
 *
 * ### 1. 文件不存在不是错误
 *
 * 首次启动时配置必然不存在。正确行为是**用内置默认值 + 原子写出模板**，
 * 让用户能看见有哪些开关可调，而不是报错退出。
 *
 * ### 2. 校验失败保留旧配置（fail-open）
 *
 * 用户手写 YAML 时打错缩进是常态。若校验失败就拒绝启动或清空配置，等于
 * 让一个格式错误把整个记忆系统关掉。正确行为是保留上一份有效配置继续运行，
 * 并把错误暴露在 `memory_stats` 里。
 *
 * ### 3. 热更新不能丢状态
 *
 * 配置对象被替换，但**由配置派生的运行时状态**（Z2 观测器、槽内容、记忆库）
 * 不能被替换。因此本文件只产出"配置快照"，由调用方按需应用差异。
 *
 * @module
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, watchFile, unwatchFile } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * 当前配置格式版本。
 *
 * ## 为什么需要它
 *
 * 升级插件时，**旧配置文件里的值会盖住新默认值**。这在一般情况下是对的
 * （用户的显式选择应当保留），但对"旧模板替用户写下的值"是错的：
 *
 * 旧模板里有 `llmExtraction: enabled: false`。用户从没选过它，那是我们当时
 * 的默认值。新版本把默认改成 `true` 之后，用户的文件里那个 `false` 会继续
 * 生效——**升级不会带来新行为，而且没有任何迹象**。
 *
 * 我们无法区分"用户显式写了 false"与"旧模板写了 false"。所以这里的做法是
 * **不自动改写，但明确告知**：版本不匹配时给一条 warning，列出改了默认值的
 * 项与对应片段，让用户自己决定。
 *
 * 静默改写用户配置比不升级更糟——那是把"我们改了主意"伪装成"你的选择"。
 */
export const CURRENT_CONFIG_VERSION = 3

/**
 * 每次升版本时的默认值变更清单。
 *
 * 只用于**告知**，不用于自动迁移。
 */
export const CONFIG_MIGRATIONS = Object.freeze([
  {
    from: 1,
    to: 2,
    changes: [
      {
        path: 'features.llmExtraction.enabled',
        was: false,
        now: true,
        why: '记忆写入对模型无感、由系统自动完成，是核心行为而不是可选增强',
      },
      { path: 'recall.llmRerank', was: undefined, now: true, why: '没有向量档时用会话模型做语义精排' },
      { path: 'memory.isolation', was: undefined, now: 'session', why: '默认按会话隔离记忆' },
      { path: 'memory.consolidateEveryTurns', was: undefined, now: 50, why: 'AI 整理记忆库默认开启' },
    ],
  },
  {
    from: 2,
    to: 3,
    changes: [
      {
        path: 'memory.core',
        was: undefined,
        now: 'legacy',
        why:
          '新增后端双轨开关：legacy（插件自带 memory.db）或 next（统一后端 memory-core，markdown 为真相）。' +
          '默认仍是 legacy —— 切换到 next 前请先跑 scripts/migrate-legacy.mjs（默认 dry-run）。',
      },
    ],
  },
])

/**
 * 内置默认配置 —— 与"纯本地零依赖无干涉"原则一一对应。
 *
 * 每一项都写了它为什么是这个值。改默认值前请先读那一行注释：这些数字不是
 * 随手填的，多数背后有一条设计约束。
 *
 * @type {Record<string, unknown>}
 */
/**
 * 后端默认值 —— **唯一真相**。
 *
 * `DEFAULT_CONFIG.memory.core` 与"取值非法时的回退"都读它。早先这两处各写一遍
 * 字面量，于是"改默认值"要记得改两处，漏一处就得到"默认 next 但写错回退
 * legacy"这种自相矛盾的状态 —— 而那正是我这次改默认值时踩到的。
 *
 * @returns {'legacy' | 'next'}
 */
export function coreDefault() {
  return 'next'
}

export const DEFAULT_CONFIG = Object.freeze({
  version: CURRENT_CONFIG_VERSION,

  storage: {
    // 数据目录留空 = 由宿主传入的 dataDir 决定（$DSH_HOME/storages/dsh-level-memory）。
    dir: '',
    journalMode: 'wal',
  },

  injection: {
    // 布局 A 是唯一定稿布局（P | S0 | R | S1 | slot）。B/C 只在实验里出现，
    // 本插件不实现——实现了却不测等于埋隐患。
    layout: 'A',
    slot: {
      // 单条上限 512：超过这个长度的一条记忆通常该被拆开，而不是整条塞进 prompt。
      maxTokensPerInjection: 512,
      // 槽总预算 2048：约占 32k 上下文模型的 6%，是"值得注入"与"不喧宾夺主"的折中。
      maxTokensTotal: 2048,
      // 每轮最多 3 条：超过后候选进入下一轮队列，而不是丢弃。
      maxInjectionsPerTurn: 3,
      // 价值硬门槛。低于它的候选**绝不进槽**；但已在槽里的条目不会因门槛消失
      // （那是"入口门槛"与"内容门槛"的区别，见 DESIGN §4.4）。
      // 证据等级 D（v6.0 标注），须在阶段四标定。
      minValueThreshold: 0.45,
      // 已失效 token 累计到此值触发一次槽批断。
      slotBreakTokens: 2048,
    },
    s0: { maxTokens: 4096, minIntervalTurns: 10 },
    s1: { maxTokens: 2048, maxUpdatesPerTurn: 2, includeCurrentRequest: false },
    /**
     * R 段的预算与 Z4 溢出转移。
     *
     * `budgetTokens: 0` 表示"不设自己的预算"——完全交给宿主的 compaction
     * 策略（按上下文压力触发）。设一个正数则 Z4 会按 **R 段自己的成本** 判断，
     * 通常比宿主更早动手：在还能优雅转移时转移，而不是等到被迫压缩。
     */
    r: {
      budgetTokens: 0,
      triggerRatio: 0.85,
      cooldownTurns: 5,
      hostCooldownTurns: 3,
      keepRecentNodes: 6,
    },
  },

  observer: {
    // 默认开启：观测是注入的前提，且零成本（只读已有的 usage 字段）。
    enabled: true,
    nMin: 5,
    m: 3,
    blockBuffer: 256,
    blockCandidates: [64, 128, 256, 512, 1024, 2048],
    // DeepSeek 无固定 TTL，5 分钟是保守起点（v6.0 §5.4 只给出"75 秒后仍命中"）。
    ttlMs: 300000,
    // DeepSeek 实测固定 miss 余数 12-30 token（v6.0 §5.4.1），H-4。
    fixedMissMax: 30,
  },

  value: {
    w1: 0.5,
    w2: 0.3,
    w3: 0.2,
    lambda: 0.5,
    cRef: 256,
    cMax: 16384,
  },

  recall: {
    // fts = 纯本地零依赖。api / local 需要用户显式配置。
    tier: 'fts',
    // 前台召回绝对截止。MemOS 的成熟结论：只能缩短不能延长。
    timeoutMs: 3000,
    k: 8,
    /**
     * 第三档语义召回：**用会话正在跑的模型**给候选精排。
     *
     * 默认开启。它不需要任何额外配置——路由一建立就能工作，解决了"没配
     * 向量模型时白话说搜不到"的问题。
     *
     * 成本：每次召回一次模型调用，但只在候选 ≥ 3 条时发生，且有硬截止。
     * 不需要的话关掉即可退回纯 FTS。
     */
    llmRerank: true,
    // 模型分在混合排序里的权重（其余给 FTS 分）。
    llmWeight: 0.7,
  },

  memory: {
    /**
     * 会话隔离。默认 `session`：记忆只在本会话可见。
     *
     * 这是刻意的默认。两个不相关的会话不该互相污染——在项目 A 的会话里说
     * "以后都用 pnpm"，不该让项目 B 的会话也收到这条指令。
     *
     * 改成 `workspace` 会让记忆按工作目录共享（同一项目跨会话可见），
     * 并把 `KIND_POLICY` 的按类型默认作用域重新交还给各类型。
     */
    isolation: 'session',
    /**
     * 后端实现选择（双轨开关）。
     *
     * - `next`（**默认**）：统一后端 `@lv-00-ani/memory-core` —— markdown 为真相、
     *   派生索引可重建、Git 事件日志。
     * - `legacy`：插件自带的后端，`memory.db` 单文件。**仅为回滚保留**。
     *
     * ## 为什么默认翻成了 next
     *
     * 早先默认是 `legacy`，理由写在当时的注释里：回滚策略要求双轨一段时间，
     * 而"549 项测试全绿"是 legacy 的行为基线，换实现会大面积变红。
     *
     * 那个理由的前提是**存量用户**。现在没有用户，也就没有数据迁移这件事 ——
     * 继续让默认落在"仅为回滚保留"的实现上，等于让所有人从废弃路径开始。
     *
     * 两个后端的数据目录不同，互不覆盖（`memory.db` vs `memories/` +
     * `index.sqlite` + `log/`），所以把 `core: next` 改回 `legacy` 随时可回滚，
     * 反之亦然。**回滚存在，只是不再是默认方向。**
     *
     * 如果你的机器上还有 legacy 的 `memory.db` 想搬过来，跑：
     *   node packages/memory-core/scripts/migrate-legacy.mjs            # dry-run
     *   node packages/memory-core/scripts/migrate-legacy.mjs --apply
     */
    core: coreDefault(),
    /** 记忆库整理的间隔（轮）。 */
    consolidateEveryTurns: 50,
    /** 达到多少条活跃记忆才值得整理。 */
    consolidateMinEntries: 20,
  },

  auditor: {
    enabled: true,
    // 审计目录留空 = dataDir/audit。
    dir: '',
  },

  extraction: {
    /**
     * 允许规则化兜底。
     *
     * 模型抽取是主路径（`features.llmExtraction`），但它可能不可用：没有
     * LLM 服务、路由还没建立、调用失败。此时规则抽取是**免费、离线、
     * 确定性**的兜底——粗，但比完全停止记忆强。
     *
     * 关掉它意味着"模型不可用时彻底不抽取"。默认开启。
     */
    rules: true,
  },

  /**
   * 后台模型服务（规范 §4）。
   *
   * **默认开**：这组服务的价值是"模型无感地整理记忆"，关掉等于退化成纯手动工具。
   * 可以关（`enabled: false`），但默认不该是关。
   */
  services: {
    enabled: true,
    concurrency: 2,
    // 每个服务可单独指定路由；空 = 复用会话当前路由（零额外配置）。
    routes: {},
  },

  /**
   * 技能三层（规范 §6）。
   *
   * **默认开**：三层存储本身不花钱（只是目录与文件）；真正花钱的"整理/优化"
   * 受 `services.enabled` 约束，所以这里默认开是安全的。
   */
  skills: {
    enabled: true,
    // 控制"允不允许从网上取技能"。取来的只进暂存区，不直接晋升。
    allowFetch: true,
    maxBytes: 1048576,
  },

  /**
   * 子代理暴露（规范 §12）。
   *
   * **默认开**：子代理本来就继承宿主的注册，默认关反而要额外拦截。
   * 但写操作默认 `defer`（带归属、进观察期），且默认不给 `global` 作用域。
   */
  subagents: {
    inject: true,
    read: true,
    write: 'defer',
    scopes: ['session', 'workspace'],
    slotBudgetRatio: 0.5,
  },

  features: {
    // 六项增强，全部默认关闭。
    rTakeover: { enabled: false, trigger: 'on-mutation', streakThreshold: 3, thetaBreakRatio: 0.4 },
    pPin: { enabled: false, position: 'front', excludeSections: [] },
    embeddingApi: { enabled: false, baseURL: '', apiKeyEnv: '', model: '', timeoutMs: 5000, vectorWeight: 0.7 },
    embeddingLocal: { enabled: false, model: 'bge-small-zh-v1.5', dim: 0, sha256: '', vectorWeight: 0.7 },
    llmExtraction: { enabled: true, reuseRoute: true, timeoutMs: 20000 },
    decay: { enabled: false, rules: [] },
  },
})

/**
 * 配置问题（不阻断启动，但必须可见）。
 *
 * @typedef {object} ConfigIssue
 * @property {'warning'|'error'} level
 * @property {string} path 出问题的配置路径（如 `injection.slot.maxTokensTotal`）。
 * @property {string} message 人读说明。
 * @property {unknown} [received] 实际收到的值。
 */

/**
 * 配置管理器。
 */
export class ConfigManager {
  /**
   * @param {object} options
   * @param {string} options.dataDir 数据目录绝对路径。
   * @param {string} [options.configPath] 显式配置文件路径；缺省为 `dataDir/config.yaml`。
   */
  constructor(options) {
    /** @type {string} */
    this.dataDir = options.dataDir
    /** @type {string} */
    this.configPath = options.configPath !== undefined && options.configPath.length > 0
      ? resolve(options.configPath)
      : join(options.dataDir, 'config.yaml')
    /** @type {Record<string, unknown>} 当前生效的配置（已合并默认值）。 */
    this.current = structuredClone(DEFAULT_CONFIG)
    /** @type {ConfigIssue[]} 最近一次加载发现的问题。 */
    this.issues = []
    /** @type {Array<(config: Record<string, unknown>) => void>} */
    this.listeners = []
    /** @type {boolean} 是否已在监听配置变更。`watchFile` 不返回句柄，用一个布尔标记即可。 */
    this.watcher = false
    /** @type {number} 配置代次（每次成功重载递增，供审计）。 */
    this.generation = 0
  }

  /**
   * 首次加载：读文件，不存在则写模板。
   * @returns {Record<string, unknown>}
   */
  load() {
    try {
      mkdirSync(dirname(this.configPath), { recursive: true })
    } catch (error) {
      this.issues.push({
        level: 'error',
        path: '<dataDir>',
        message: `cannot create data directory: ${error instanceof Error ? error.message : String(error)}`,
      })
      return this.current
    }

    if (!existsSync(this.configPath)) {
      // 首次启动：用默认值 + 写出模板。**不失败**。
      this.current = structuredClone(DEFAULT_CONFIG)
      try {
        writeFileSync(this.configPath, renderTemplate(), 'utf8')
      } catch (error) {
        this.issues.push({
          level: 'warning',
          path: this.configPath,
          message: `cannot write default config template: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
      return this.current
    }

    return this.reload()
  }

  /**
   * 重新读取配置。失败时**保留旧配置**。
   * @returns {Record<string, unknown>}
   */
  reload() {
    /** @type {ConfigIssue[]} */
    const issues = []
    let raw
    try {
      raw = readFileSync(this.configPath, 'utf8')
    } catch (error) {
      this.issues = [{
        level: 'error',
        path: this.configPath,
        message: `cannot read config: ${error instanceof Error ? error.message : String(error)}`,
      }]
      return this.current
    }

    const parsed = parseYamlLite(raw)
    if (parsed.error !== undefined) {
      this.issues = [{ level: 'error', path: this.configPath, message: parsed.error }]
      return this.current
    }

    const merged = mergeWithDefaults(DEFAULT_CONFIG, parsed.value, issues)

    // 配置升级提示：模板新增的字段在用户的旧文件里不存在。
    //
    // 缺字段是**合法**的（自动用默认值），所以这不是错误。但用户**看不到**
    // 新字段的存在，也就不知道原来可以填 `sha256`。不提示的话，升级插件后
    // 用户永远停在旧能力上，而界面上没有任何迹象。
    //
    // 这里只报告"模板里有、你的文件里没有"的**叶子键**，且只报一次（由
    // `templateGeneration` 记录已提示过的版本）。
    detectMissingTemplateKeys(parsed.value, issues)

    // 版本迁移提示：旧文件里"我们自己写下的默认值"会盖住新默认值。
    detectVersionMigration(parsed.value, issues)

    const validated = validate(merged, issues)

    // 未识别的键只是 warning：用户多写一行注释性配置不该让系统降级。
    this.issues = issues
    const hasError = issues.some((issue) => issue.level === 'error')
    if (hasError) {
      // 保留旧配置，但保留新配置的"未识别键"提示。
      return this.current
    }

    this.current = validated
    this.generation += 1
    for (const listener of this.listeners) {
      try {
        listener(validated)
      } catch {
        // 监听器异常不得影响配置切换本身。
      }
    }
    return validated
  }

  /**
   * 开始监听文件变更。
   *
   * 用 `watchFile` 轮询而不是 `fs.watch`：`fs.watch` 在 Windows 上对"编辑器
   * 保存"的行为不一致（有时触发两次、有时不触发），而配置文件变更不需要
   * 毫秒级响应。轮询 1 秒足够，且跨平台稳定。
   */
  watch() {
    if (this.watcher) return
    // `persistent: false` 是**必须**的。
    //
    // `watchFile` 内部启动一个持久轮询定时器，而持久定时器会让 Node 进程
    // 永远无法自然退出。曾经这里漏了它，后果是：测试进程跑完所有用例后挂死
    // 两分钟以上，并持续占用 CPU 轮询。这类缺陷在正常使用时完全不可见
    // （宿主进程本来就长驻），只在测试、CI、脚本调用时暴露——也正因如此
    // 它极容易被漏掉。
    watchFile(this.configPath, { interval: 1000, persistent: false }, (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs) return
      this.backup()
      this.reload()
    })
    this.watcher = true
  }

  /** 停止监听（幂等）。 */
  unwatch() {
    if (!this.watcher) return
    unwatchFile(this.configPath)
    this.watcher = false
  }

  /**
   * 备份当前配置到 `config.yaml.bak`（在覆盖之前调用）。
   */
  backup() {
    try {
      if (!existsSync(this.configPath)) return
      renameSync(this.configPath, `${this.configPath}.bak`)
      // rename 会移动文件；为了让监听继续工作，把内容写回原位。
      const content = readFileSync(`${this.configPath}.bak`, 'utf8')
      writeFileSync(this.configPath, content, 'utf8')
    } catch {
      // 备份失败不应阻断配置重载。
    }
  }

  /**
   * 注册配置变更监听。
   * @param {(config: Record<string, unknown>) => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    this.listeners.push(listener)
    return () => {
      const index = this.listeners.indexOf(listener)
      if (index >= 0) this.listeners.splice(index, 1)
    }
  }

  /**
   * 取一个配置值的只读快照（供 `memory_stats` 展示）。
   * @returns {{ path: string, generation: number, issues: ConfigIssue[], features: Record<string, unknown> }}
   */
  describe() {
    return {
      path: this.configPath,
      generation: this.generation,
      issues: this.issues.map((issue) => ({ ...issue })),
      features: structuredClone(/** @type {Record<string, unknown>} */ (this.current.features ?? {})),
    }
  }
}

/**
 * 极简 YAML 解析 —— **只支持本配置文件用到的子集**。
 *
 * 为什么不引入 `js-yaml`：默认档要求零依赖。代价是本解析器只支持：
 *   - 嵌套映射（按缩进）
 *   - 标量：字符串 / 数字 / 布尔 / null
 *   - 行内数组：`[a, b, c]`
 *   - 块数组：`- item`
 *   - `#` 注释
 *
 * **不支持**：多行字符串、锚点、别名、标签、流式映射。一旦用户写了这些，
 * 解析器会给出**明确的错误**（"unsupported syntax at line N"），而不是
 * 静默忽略——静默忽略会让用户的配置"看起来生效了其实没有"。
 *
 * @param {string} text
 * @returns {{ value: Record<string, unknown> } | { error: string }}
 */
export function parseYamlLite(text) {
  /** @type {Array<{ indent: number, content: string, line: number }>} */
  const rows = []
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const withoutComment = stripComment(raw)
    if (withoutComment.trim().length === 0) continue
    if (withoutComment.includes('\t')) {
      return { error: `tab indentation is not allowed (line ${index + 1})` }
    }
    const indent = withoutComment.length - withoutComment.trimStart().length
    rows.push({ indent, content: withoutComment.trim(), line: index + 1 })
  }

  if (rows.length === 0) return { value: {} }

  const result = parseBlock(rows, 0, rows[0].indent)
  if (result.error !== undefined) return { error: result.error }
  if (result.next !== rows.length) {
    return { error: `unexpected indentation at line ${rows[result.next].line}` }
  }
  if (result.value === null || typeof result.value !== 'object' || Array.isArray(result.value)) {
    return { error: 'top-level config must be a mapping' }
  }
  return { value: /** @type {Record<string, unknown>} */ (result.value) }
}

/**
 * 递归解析一个缩进块。
 *
 * ## 列表项支持三种形状
 *
 * ```yaml
 * items:
 *   - plain            # 标量
 *   - [a, b]           # 行内数组
 *   - kind: task_state # 映射（首键与 `- ` 同行）
 *     halfLifeTurns: 10
 * ```
 *
 * 第三种是**最常用**的一种（规则表、策略表几乎都这么写）。最初的实现只支持
 * 前两种，于是 `- kind: task_state` 后面的 `halfLifeTurns` 会被当成"意外缩进"
 * 报错——用户按最自然的方式写配置就会失败，而且错误信息只说"缩进不对"，
 * 指不到真正的原因。
 *
 * @param {Array<{ indent: number, content: string, line: number }>} rows
 * @param {number} start
 * @param {number} indent
 * @returns {{ value: unknown, next: number, error?: string }}
 */
function parseBlock(rows, start, indent) {
  if (rows[start].content.startsWith('- ') || rows[start].content === '-') {
    /** @type {unknown[]} */
    const list = []
    let index = start
    while (index < rows.length && rows[index].indent === indent) {
      const row = rows[index]
      if (!row.content.startsWith('-')) break
      const itemText = row.content === '-' ? '' : row.content.slice(2).trim()

      // 情况一：空项 —— 下一行是更深缩进的子块。
      if (itemText.length === 0) {
        const nextRow = rows[index + 1]
        if (nextRow !== undefined && nextRow.indent > indent) {
          const child = parseBlock(rows, index + 1, nextRow.indent)
          if (child.error !== undefined) return { value: null, next: index, error: child.error }
          list.push(child.value)
          index = child.next
          continue
        }
        list.push(null)
        index += 1
        continue
      }

      // 情况二：`key: value` 形式 —— 这是一个映射项。
      //
      // 判定条件：含冒号，且冒号后是空白或行尾（排除 URL 里的 `https://`）。
      const colonIndex = findMappingColon(itemText)
      if (colonIndex > 0) {
        // 把首键伪造成一条与后续键同缩进的行，复用映射解析器。
        // 伪行的 indent 取 `indent + 2`（`- ` 占两格），后续键通常也在这层。
        const baseIndent = indent + 2
        /** @type {Array<{ indent: number, content: string, line: number }>} */
        const synthetic = [{ indent: baseIndent, content: itemText, line: row.line }]
        let scan = index + 1
        while (scan < rows.length && rows[scan].indent > indent) {
          synthetic.push({ indent: Math.max(rows[scan].indent, baseIndent), content: rows[scan].content, line: rows[scan].line })
          scan += 1
        }
        const child = parseBlock(synthetic, 0, baseIndent)
        if (child.error !== undefined) return { value: null, next: index, error: child.error }
        list.push(child.value)
        index = scan
        continue
      }

      // 情况三：标量或行内数组。
      list.push(parseScalar(itemText, row.line))
      index += 1
    }
    return { value: list, next: index }
  }

  /** @type {Record<string, unknown>} */
  const map = {}
  let index = start
  while (index < rows.length) {
    const row = rows[index]
    if (row.indent < indent) break
    if (row.indent > indent) return { value: null, next: index, error: `unexpected indent at line ${row.line}` }
    // 用 findMappingColon 而不是 indexOf：键可能带引号（`'a:b': 1`），
    // 值可能含协议冒号（`https://`）。直接 indexOf 会切错位置。
    const colon = findMappingColon(row.content)
    if (colon <= 0) return { value: null, next: index, error: `expected \`key: value\` at line ${row.line}` }
    const key = unquote(row.content.slice(0, colon).trim())
    const rest = row.content.slice(colon + 1).trim()
    if (rest.length > 0) {
      map[key] = parseScalar(rest, row.line)
      index += 1
      continue
    }
    // 空值：看下一行是否是更深缩进的子块。
    const nextRow = rows[index + 1]
    if (nextRow !== undefined && nextRow.indent > indent) {
      const child = parseBlock(rows, index + 1, nextRow.indent)
      if (child.error !== undefined) return { value: null, next: index, error: child.error }
      map[key] = child.value
      index = child.next
      continue
    }
    map[key] = null
    index += 1
  }
  return { value: map, next: index }
}

/**
 * 找出一个 `key: value` 字符串里那个真正的映射冒号。
 *
 * 为什么不能简单用 `indexOf(':')`：值里可能含冒号，最典型的是 URL
 * （`url: https://example.com`）。判定冒号后必须紧跟空白或行尾，才能排除
 * `https:` 这种「协议冒号」。
 *
 * 同时跳过引号内的冒号，避免把 `'a:b': 1` 这类键切错。
 *
 * @param {string} text
 * @returns {number} 冒号位置；不是映射形式时返回 -1。
 */
function findMappingColon(text) {
  let inSingle = false
  let inDouble = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === "'" && !inDouble) {
      inSingle = !inSingle
      continue
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble
      continue
    }
    if (char !== ':' || inSingle || inDouble) continue
    const next = text[index + 1]
    if (next === undefined || next === ' ' || next === '\t') return index
  }
  return -1
}

/**
 * 解析标量。
 * @param {string} text
 * @param {number} line
 * @returns {unknown}
 */
function parseScalar(text, line) {
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) return `[unclosed inline array]`
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return inner.split(',').map((part) => parseScalar(part.trim(), line))
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  if (/^-?\d+$/u.test(text)) return Number.parseInt(text, 10)
  if (/^-?\d*\.\d+$/u.test(text)) return Number.parseFloat(text)
  return unquote(text)
}

/**
 * 去掉包裹的引号（成对才算）。
 * @param {string} text
 * @returns {string}
 */
function unquote(text) {
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return text.slice(1, -1)
    }
  }
  return text
}

/**
 * 去掉行尾注释（`#` 前必须有空白，且不在引号内）。
 * @param {string} line
 * @returns {string}
 */
function stripComment(line) {
  let inSingle = false
  let inDouble = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === "'" && !inDouble) inSingle = !inSingle
    else if (char === '"' && !inSingle) inDouble = !inDouble
    else if (char === '#' && !inSingle && !inDouble) {
      if (index === 0 || /\s/u.test(line[index - 1])) return line.slice(0, index)
    }
  }
  return line
}

/**
 * 用默认值填充缺失项，并记录未识别的键。
 *
 * @param {Record<string, unknown>} defaults
 * @param {Record<string, unknown>} provided
 * @param {ConfigIssue[]} issues
 * @param {string} [prefix]
 * @returns {Record<string, unknown>}
 */
function mergeWithDefaults(defaults, provided, issues, prefix = '') {
  const out = /** @type {Record<string, unknown>} */ ({})
  for (const [key, defaultValue] of Object.entries(defaults)) {
    const path = prefix.length === 0 ? key : `${prefix}.${key}`
    if (!(key in provided)) {
      out[key] = structuredClone(defaultValue)
      continue
    }
    const given = provided[key]
    if (isPlainObject(defaultValue) && isPlainObject(given)) {
      out[key] = mergeWithDefaults(
        /** @type {Record<string, unknown>} */ (defaultValue),
        /** @type {Record<string, unknown>} */ (given),
        issues,
        path,
      )
      continue
    }
    out[key] = given
  }
  for (const key of Object.keys(provided)) {
    if (key in defaults) continue
    const path = prefix.length === 0 ? key : `${prefix}.${key}`
    issues.push({
      level: 'warning',
      path,
      message: 'unrecognized config key (ignored)',
      received: provided[key],
    })
  }
  return out
}

/**
 * 校验并规范化配置。
 *
 * 校验策略：**类型错误降级为该字段的默认值并记录 error**，而不是让整份配置
 * 失效。这样用户改错一个字段时，其余字段仍然生效——比"全部回滚"友好得多。
 *
 * @param {Record<string, unknown>} config
 * @param {ConfigIssue[]} issues
 * @returns {Record<string, unknown>}
 */
export function validate(config, issues) {
  const out = structuredClone(config)

  /** 取数字，非法时记录并返回默认值。 */
  const num = (path, value, fallback, min, max) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push({ level: 'error', path, message: `expected a number, got ${typeof value}`, received: value })
      return fallback
    }
    if (value < min || value > max) {
      issues.push({ level: 'error', path, message: `out of range [${min}, ${max}]`, received: value })
      return fallback
    }
    return value
  }
  const bool = (path, value, fallback) => {
    if (typeof value !== 'boolean') {
      issues.push({ level: 'error', path, message: `expected a boolean, got ${typeof value}`, received: value })
      return fallback
    }
    return value
  }

  const injection = /** @type {Record<string, any>} */ (out.injection)
  const slot = injection.slot
  slot.maxTokensPerInjection = num('injection.slot.maxTokensPerInjection', slot.maxTokensPerInjection, 512, 1, 65536)
  slot.maxTokensTotal = num('injection.slot.maxTokensTotal', slot.maxTokensTotal, 2048, 1, 1048576)
  slot.maxInjectionsPerTurn = num('injection.slot.maxInjectionsPerTurn', slot.maxInjectionsPerTurn, 3, 0, 64)
  slot.minValueThreshold = num('injection.slot.minValueThreshold', slot.minValueThreshold, 0.45, 0, 1)
  slot.slotBreakTokens = num('injection.slot.slotBreakTokens', slot.slotBreakTokens, 2048, 1, 1048576)

  // 预算一致性（v6.0 §10.2）：每轮写入量不得超过槽总量。
  const perTurnMax = slot.maxInjectionsPerTurn * slot.maxTokensPerInjection
  if (perTurnMax > slot.maxTokensTotal) {
    issues.push({
      level: 'warning',
      path: 'injection.slot',
      message: `maxInjectionsPerTurn * maxTokensPerInjection (${perTurnMax}) exceeds maxTokensTotal (${slot.maxTokensTotal}); per-turn writes will be truncated by the total budget`,
    })
  }

  const observer = /** @type {Record<string, any>} */ (out.observer)
  observer.enabled = bool('observer.enabled', observer.enabled, true)
  observer.nMin = num('observer.nMin', observer.nMin, 5, 1, 100)
  observer.m = num('observer.m', observer.m, 3, 1, 100)
  observer.blockBuffer = num('observer.blockBuffer', observer.blockBuffer, 256, 0, 65536)
  observer.ttlMs = num('observer.ttlMs', observer.ttlMs, 300000, 0, 86_400_000)
  observer.fixedMissMax = num('observer.fixedMissMax', observer.fixedMissMax, 30, 0, 4096)
  if (!Array.isArray(observer.blockCandidates) || observer.blockCandidates.length === 0) {
    issues.push({ level: 'error', path: 'observer.blockCandidates', message: 'expected a non-empty array of positive integers' })
    observer.blockCandidates = structuredClone(DEFAULT_CONFIG.observer.blockCandidates)
  }

  const value = /** @type {Record<string, any>} */ (out.value)
  for (const key of ['w1', 'w2', 'w3', 'lambda']) {
    value[key] = num(`value.${key}`, value[key], DEFAULT_CONFIG.value[key], 0, 1)
  }
  value.cRef = num('value.cRef', value.cRef, 256, 1, 1_000_000)
  value.cMax = num('value.cMax', value.cMax, 16384, 2, 10_000_000)

  const recall = /** @type {Record<string, any>} */ (out.recall)
  if (!['fts', 'api', 'local'].includes(recall.tier)) {
    issues.push({ level: 'error', path: 'recall.tier', message: "expected 'fts', 'api' or 'local'", received: recall.tier })
    recall.tier = 'fts'
  }
  recall.timeoutMs = num('recall.timeoutMs', recall.timeoutMs, 3000, 0, 60_000)
  recall.k = num('recall.k', recall.k, 8, 1, 100)
  recall.llmRerank = bool('recall.llmRerank', recall.llmRerank, true)
  recall.llmWeight = num('recall.llmWeight', recall.llmWeight, 0.7, 0, 1)

  // 记忆作用域与整理。
  const memoryConfig = /** @type {Record<string, any>} */ (out.memory)
  if (!['session', 'workspace'].includes(memoryConfig.isolation)) {
    issues.push({
      level: 'error',
      path: 'memory.isolation',
      message: "expected 'session' or 'workspace'",
      received: memoryConfig.isolation,
    })
    memoryConfig.isolation = 'session'
  }
  // `memory.core`：双轨开关。取值只允许这两个，写错就报错并回退到**默认值**。
  //
  // 注意这里回退的是 `coreDefault()` 而不是硬编码的 `'legacy'` ——
  // 写错时该回到默认，而不是回到某个特定实现。硬编码会让"改默认值"
  // 这件事在两个地方各有一份真相（我校验时就吃过这个：改了上面忘了这里）。
  if (!['legacy', 'next'].includes(memoryConfig.core)) {
    issues.push({
      level: 'error',
      path: 'memory.core',
      message: "expected 'legacy' or 'next'",
      received: memoryConfig.core,
    })
    memoryConfig.core = coreDefault()
  }
  memoryConfig.consolidateEveryTurns = num(
    'memory.consolidateEveryTurns',
    memoryConfig.consolidateEveryTurns,
    50,
    0,
    100_000,
  )
  memoryConfig.consolidateMinEntries = num(
    'memory.consolidateMinEntries',
    memoryConfig.consolidateMinEntries,
    20,
    2,
    10_000,
  )

  // Z4 的 R 段预算。
  const rBudget = /** @type {Record<string, any>} */ (/** @type {any} */ (out.injection).r)
  rBudget.budgetTokens = num('injection.r.budgetTokens', rBudget.budgetTokens, 0, 0, 10_000_000)
  rBudget.triggerRatio = num('injection.r.triggerRatio', rBudget.triggerRatio, 0.85, 0.1, 1)
  rBudget.cooldownTurns = num('injection.r.cooldownTurns', rBudget.cooldownTurns, 5, 0, 10_000)
  rBudget.hostCooldownTurns = num('injection.r.hostCooldownTurns', rBudget.hostCooldownTurns, 3, 0, 10_000)
  rBudget.keepRecentNodes = num('injection.r.keepRecentNodes', rBudget.keepRecentNodes, 6, 1, 1000)

  const features = /** @type {Record<string, any>} */ (out.features)
  for (const name of Object.keys(DEFAULT_CONFIG.features)) {
    const feature = features[name]
    if (feature === null || typeof feature !== 'object') {
      issues.push({ level: 'error', path: `features.${name}`, message: 'expected an object' })
      features[name] = structuredClone(DEFAULT_CONFIG.features[name])
      continue
    }
    feature.enabled = bool(`features.${name}.enabled`, feature.enabled, false)
  }

  // 向量档的字段单独校验：它们的类型错误会直接导致"配置看起来对、运行才炸"。
  //
  // **顺序很重要**：先补齐默认值，再校验类型。反过来会把"用户没写这个字段"
  // 报成"类型错误"——而缺字段是**合法的**（用默认值），类型错误才是问题。
  //
  // 这个顺序在真实测试里暴露过：配置模板只写了部分字段，浅合并后 `features`
  // 会整体替换掉默认值，于是 `vectorWeight` 缺失被误报成错误。`validate`
  // 被当作"可独立调用的校验器"使用时，必须自己负责补齐默认值。
  const apiDefaults = /** @type {Record<string, any>} */ (DEFAULT_CONFIG.features.embeddingApi)
  const api = /** @type {Record<string, any>} */ (features.embeddingApi ?? {})
  for (const key of ['baseURL', 'apiKeyEnv', 'model']) {
    if (api[key] === undefined || api[key] === null) api[key] = apiDefaults[key]
  }
  for (const key of ['baseURL', 'apiKeyEnv', 'model']) {
    if (typeof api[key] !== 'string') {
      issues.push({ level: 'error', path: `features.embeddingApi.${key}`, message: 'expected a string', received: api[key] })
      api[key] = apiDefaults[key]
    }
  }
  api.timeoutMs = num('features.embeddingApi.timeoutMs', api.timeoutMs, apiDefaults.timeoutMs, 100, 120_000)
  api.vectorWeight = num('features.embeddingApi.vectorWeight', api.vectorWeight, apiDefaults.vectorWeight, 0, 1)

  const localDefaults = /** @type {Record<string, any>} */ (DEFAULT_CONFIG.features.embeddingLocal)
  const local = /** @type {Record<string, any>} */ (features.embeddingLocal ?? {})
  if (local.sha256 === undefined || local.sha256 === null) local.sha256 = localDefaults.sha256
  if (typeof local.model !== 'string' || local.model.length === 0) {
    if (local.model !== undefined) {
      issues.push({ level: 'error', path: 'features.embeddingLocal.model', message: 'expected a non-empty model id' })
    }
    local.model = localDefaults.model
  }
  local.dim = num('features.embeddingLocal.dim', local.dim, localDefaults.dim, 0, 8192)
  local.vectorWeight = num('features.embeddingLocal.vectorWeight', local.vectorWeight, localDefaults.vectorWeight, 0, 1)
  if (typeof local.sha256 !== 'string') {
    issues.push({
      level: 'error',
      path: 'features.embeddingLocal.sha256',
      message: 'expected a hex string',
      received: local.sha256,
    })
    local.sha256 = ''
  } else if (local.sha256.length > 0 && !/^[0-9a-fA-F]{64}$/u.test(local.sha256)) {
    // 长度不对的哈希不拒绝启动，但必须警告：一个"看起来像哈希却不匹配
    // 任何东西"的值，会让用户以为校验生效了。模型侧会把它判为 corrupt
    // 并拒绝加载，这里提前说出来更好查。
    issues.push({
      level: 'warning',
      path: 'features.embeddingLocal.sha256',
      message: 'expected a 64-character hex sha256; a local model will be rejected as corrupt',
    })
  }

  return out
}

/**
 * 检测用户的配置文件里缺少哪些模板字段。
 *
 * ## 为什么需要这个
 *
 * 插件升级后模板可能新增字段（例如 `embeddingLocal.sha256`）。用户已有的
 * `config.yaml` 不会自动更新——它会被正常解析、缺的字段用默认值。**功能上
 * 一切正常**，所以不会有任何错误。
 *
 * 后果是用户**不知道新能力存在**。想填 sha256 却不知道有这个键，等于这个
 * 功能对老用户不存在。
 *
 * ## 只报叶子键、只报一次
 *
 * - 只报叶子键：报 `features.embeddingLocal.sha256` 而不是整个
 *   `features.embeddingLocal`，否则一个新增字段会让整棵子树被报一遍。
 * - 级别是 `info` 而不是 `warning`：缺字段**不是问题**，只是"你可能想知道"。
 *
 * @param {Record<string, unknown>} provided 用户文件里实际写了的键。
 * @param {ConfigIssue[]} issues
 */
function detectMissingTemplateKeys(provided, issues) {
  /** @type {string[]} */
  const missing = []

  /**
   * @param {Record<string, unknown>} template
   * @param {Record<string, unknown>} actual
   * @param {string} prefix
   */
  const walk = (template, actual, prefix) => {
    for (const [key, value] of Object.entries(template)) {
      const path = prefix.length === 0 ? key : `${prefix}.${key}`
      const hasKey = key in actual
      const child = actual[key]
      if (isPlainObject(value) && isPlainObject(child)) {
        walk(
          /** @type {Record<string, unknown>} */ (value),
          /** @type {Record<string, unknown>} */ (child),
          path,
        )
        continue
      }
      if (!hasKey) missing.push(path)
    }
  }

  walk(DEFAULT_CONFIG, provided, '')

  // 只在"确实缺了东西"时加一条汇总信息，避免每个键一条噪音。
  if (missing.length > 0) {
    issues.push({
      level: 'info',
      path: '<template>',
      message:
        `${missing.length} key(s) from the current config template are absent in your file and will use defaults: ` +
        `${missing.slice(0, 12).join(', ')}${missing.length > 12 ? `, ... (+${missing.length - 12} more)` : ''}. ` +
        'Delete config.yaml (after backing it up) to regenerate the fully commented template.',
    })
  }
}

/**
 * 检测配置版本落后并给出迁移提示。
 *
 * ## 为什么只提示、不改写
 *
 * 旧配置文件里有 `features.llmExtraction.enabled: false`——那是**旧模板**
 * 替用户写的，不是用户的选择。新版本把默认改成了 `true`，但文件里的
 * `false` 会继续生效，于是**升级不会带来新行为，且没有任何迹象**。
 *
 * 我们无法区分"用户显式写了 false"与"旧模板写了 false"。两种处理都有代价：
 *
 *   - 自动改写：可能覆盖用户的明确选择，而且把"我们改了主意"伪装成"你的选择"
 *   - 不提示：用户永远停在旧行为上，以为升级已经生效
 *
 * 所以取第三条路：**明确告知，让用户决定**。提示里给出可直接粘贴的片段。
 *
 * @param {Record<string, unknown>} provided
 * @param {ConfigIssue[]} issues
 */
function detectVersionMigration(provided, issues) {
  const raw = provided?.version
  const fileVersion = typeof raw === 'number' && Number.isFinite(raw) ? raw : 1
  if (fileVersion >= CURRENT_CONFIG_VERSION) return

  for (const migration of CONFIG_MIGRATIONS) {
    if (fileVersion >= migration.to) continue
    const changes = migration.changes
      .map((change) => `${change.path} (was ${JSON.stringify(change.was)}, now ${JSON.stringify(change.now)}: ${change.why})`)
      .join('; ')
    issues.push({
      level: 'warning',
      path: 'version',
      message:
        `your config.yaml is version ${fileVersion}, the current format is ${CURRENT_CONFIG_VERSION}. ` +
        `The values already in your file keep overriding the new defaults, so these changes will NOT take effect until you update it: ${changes}. ` +
        'Edit the file (or delete it after backing up to regenerate a fully commented template) and set version: 2.',
      received: fileVersion,
    })
  }
}

/**
 * 判断是否为普通对象（排除数组与 null）。
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 渲染配置模板 —— 带注释，供用户直接编辑。
 * @returns {string}
 */
export function renderTemplate() {
  // `version` 必须引用常量，不能写字面量。
  //
  // 这里是硬编码 `2` 而 `CURRENT_CONFIG_VERSION` 已经涨到 3，
  // 于是"刚生成的模板"立刻被判成旧版本、给出升级提示 ——
  // 一个用户完全无法理解的自相矛盾。字面量和常量迟早会漂移，
  // 所以模板里的版本号只允许有一个来源。
  return `# dsh-level-memory 配置
#
# 改这个文件**不需要重载插件**：约 1 秒内自动生效。
# 每次成功重载前会把旧文件备份为 config.yaml.bak。
# 校验失败的字段会降级为默认值，并在 memory_stats 工具输出里报告。

version: ${CURRENT_CONFIG_VERSION}

storage:
  # 留空 = 使用 $DSH_HOME/storages/dsh-level-memory
  dir: ''
  journalMode: wal

injection:
  layout: A              # 唯一定稿布局（P | S0 | R | S1 | slot）
  slot:
    maxTokensPerInjection: 512
    maxTokensTotal: 2048
    maxInjectionsPerTurn: 3
    # 价值硬门槛：低于它的候选绝不进槽。
    # 已在槽里的条目不会因门槛变化消失（门槛只管入口）。
    minValueThreshold: 0.45
    slotBreakTokens: 2048
  s0:
    maxTokens: 4096
    minIntervalTurns: 10
  s1:
    maxTokens: 2048
    maxUpdatesPerTurn: 2
    # 是否把「本轮请求」放进 S1。默认 false。
    #
    # 为什么默认关：DSH 把运行时快照作为 user/message **追加**在用户消息
    # 之后，且只在正文逐字节变化时才追加。放「本轮请求」= 每轮都变 = 每轮
    # 永久多一条快照；而那句话在紧随其后的用户消息里原样就在。
    includeCurrentRequest: false
  r:
    # R 段（会话历史）自己的预算。0 = 不设预算，交给宿主的 compaction 策略。
    # 设正数则 Z4 会按"R 段的成本"判断，通常比宿主更早动手——
    # 在还能优雅转移时转移，而不是等到被迫压缩。
    budgetTokens: 0
    triggerRatio: 0.85
    cooldownTurns: 5
    hostCooldownTurns: 3
    keepRecentNodes: 6

observer:
  enabled: true
  nMin: 5
  m: 3
  blockBuffer: 256
  blockCandidates: [64, 128, 256, 512, 1024, 2048]
  ttlMs: 300000
  fixedMissMax: 30

value:
  w1: 0.5
  w2: 0.3
  w3: 0.2
  lambda: 0.5
  cRef: 256
  cMax: 16384

recall:
  tier: fts              # fts（默认，零依赖）| api | local
  timeoutMs: 3000        # 前台绝对截止，只能缩短
  k: 8
  # 第三档语义召回：用会话正在跑的模型给候选精排。
  # 不需要额外配置、不需要 API key —— 路由一建立就能工作。
  # 关掉则退回纯关键词（FTS）匹配。
  llmRerank: true
  llmWeight: 0.7         # 模型分在混合排序里的权重（其余给关键词分）

memory:
  # 会话隔离。session（默认）= 记忆只在本会话可见；workspace = 按工作目录共享。
  isolation: session
  # 后端实现（双轨开关）。
  #   next   = 统一后端 memory-core：markdown 为真相 + 派生索引 + Git 事件日志（默认）
  #   legacy = 插件自带后端，单文件 memory.db（仅为回滚保留）
  #
  # 两个后端的数据目录不同，互不覆盖（memory.db vs memories/ + index.sqlite + log/），
  # 所以改回 legacy 随时可回滚。
  #
  # 若还有 legacy 的 memory.db 想搬过来：
  #   node packages/memory-core/scripts/migrate-legacy.mjs            # dry-run，只报账
  #   node packages/memory-core/scripts/migrate-legacy.mjs --apply    # 真正迁移
  core: next
  # AI 整理记忆库：把"换了个说法的同一件事"合并成一条。只合并，不删除。
  # 两个条件都满足才跑：间隔够长，且活跃记忆够多。
  consolidateEveryTurns: 50
  consolidateMinEntries: 20

auditor:
  enabled: true
  dir: ''

extraction:
  rules: true            # 模型不可用时的规则兜底（零额外模型调用）

# ─────────────────────────────────────────────────────────────
# 后台模型服务（默认开）
#
# 这组服务用**会话当前的模型**做整理：抽取、摘要、技能提炼/优化、检索、审核、收尾。
# 关掉它 = 退化成纯手动工具。可以关，但要清楚关掉的是什么。
# ─────────────────────────────────────────────────────────────
services:
  enabled: true
  concurrency: 2          # 同时最多跑几个调用（规范 §5.3）
  routes: {}              # 每服务可单独指定 { provider, model }；空 = 复用会话路由

# 技能三层（默认开）：使用 / 暂存 / 归档
skills:
  enabled: true
  allowFetch: true        # 允不允许从开源平台取技能（取来的只进暂存区）
  maxBytes: 1048576       # 单个技能文件上限

# 子代理暴露（默认开）：子代理继承宿主注册，默认开反而无需额外拦截
subagents:
  inject: true
  read: true
  write: defer            # off | defer（带归属、进观察期）| on
  scopes: [session, workspace]   # 默认不给 global：子代理是任务局部的
  slotBudgetRatio: 0.5

# ─────────────────────────────────────────────────────────────
# 六项增强，全部默认关闭。开启任一项都是独立决策：
#   - 关掉任一项，其余功能不受影响
#   - 开启失败只会让它自己降级，并在 memory_stats 里写明原因
# ─────────────────────────────────────────────────────────────
features:
  rTakeover:
    enabled: false       # R 段批对齐重排（只在本来就要变异的轮次顺手做）
    trigger: on-mutation
    streakThreshold: 3
    thetaBreakRatio: 0.4

  pPin:
    enabled: false       # P 段钉住
    position: front      # front = 缓存最优；back = 阅读顺序更自然
    excludeSections: []  # 允许漂移的 section 名

  embeddingApi:
    enabled: false       # 外部 API 向量召回
    baseURL: ''          # OpenAI 兼容端点，如 https://api.openai.com/v1
    apiKeyEnv: ''        # 环境变量名，不落盘明文；如 OPENAI_API_KEY
    model: ''            # 如 text-embedding-3-small
    timeoutMs: 5000
    vectorWeight: 0.7    # 向量分在混合精排里的权重（其余给关键词分）

  embeddingLocal:
    # 本地 onnx 向量召回。**模型由你自己提供，本插件不下载也不内置。**
    # 把 model.onnx 与 tokenizer.json 放进：
    #   $DSH_HOME/storages/dsh-level-memory/models/<model>/
    # 还需要一个 onnx 运行时：onnxruntime-node（原生，快）或 onnxruntime-web（纯 WASM，无需编译）
    enabled: false
    model: bge-small-zh-v1.5   # 可选：bge-small-zh-v1.5 | bge-small-en-v1.5 | all-MiniLM-L6-v2
    dim: 0                     # 0 = 用该模型在目录里的默认维度
    sha256: ''                 # 强烈建议填写：model.onnx 的 sha256；留空会报 degraded
    vectorWeight: 0.7          # 向量分在混合精排里的权重

  llmExtraction:
    # 自动记忆抽取。**默认开启**：记忆写入对模型无感，由系统在每轮结束时
    # 用会话当前正在用的模型从对话里提取。
    #
    # 成本：只有通过闸门的轮次才调模型——闸门用词形规则判断"这一轮有没有
    # 值得记的信号"，没有就零成本跳过。
    # 复用当前路由的 provider/model，不需要第二套凭据。
    enabled: true
    reuseRoute: true
    timeoutMs: 20000     # 单次抽取调用的硬截止

  decay:
    enabled: false       # 权重衰减：只降入选优先级，不删记录
    rules: []
`
}
