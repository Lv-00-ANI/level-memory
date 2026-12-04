/**
 * 服务层 —— 唯一编排点。
 *
 * ## 为什么要有这一层
 *
 * 六个模块各自只做一件事，但"写一条记忆"要跨五个模块：
 * 闸门 → 内容 → 日志 → 索引 → 审计。这些顺序与失败语义是**业务决策**，
 * 不能散落在两个前端里各写一遍（设计 C5：前端零业务逻辑）。
 *
 * 所以：前端只调 `service.write()` / `service.recall()` / `service.compile()`，
 * 拿到的要么是结果，要么是带稳定错误码的失败。
 *
 * ## 写入顺序与失败语义
 *
 * ```
 * ① 闸门 evaluateWrite          失败 → 返回决定，不落盘
 * ② 分配 id / version / hash
 * ③ 写 markdown（原子）         失败 → 整体失败（这是真相，必须成功）
 * ④ 写索引                     失败 → 降级（索引可重建，不算失败）
 * ⑤ 写 Git 事件                失败 → 降级（历史缺失，不算失败）
 * ⑥ 写审计                     失败 → 降级
 * ```
 *
 * **只有 ③ 是硬失败**。理由：内容层是唯一真相（K1），它成功了记忆就存在了；
 * 索引与日志都是可再生的派生层，它们坏了应当降级而不是让用户丢记忆。
 *
 * 这条顺序是刻意的：先落真相，再落派生。
 *
 * @module service
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'

import { byteLength } from './contract/bytes.js'
import { ERR, EXTRACTION_CODES, GATE_CODES, MemoryError } from './contract/errors.js'
import { normalizeScopeKey } from './contract/types.js'
import { createScopeAlias } from './service/scope-alias.js'
import { normalizeFacets, normalizeIsoDate, normalizeWriteRequest } from './contract/types.js'
import { MemoryStore } from './content/store.js'
import { evaluateWrite, gateAuditRecord } from './gate/write.js'
import { sanitizeForWrite } from './contract/sanitize.js'
import { hashSegment } from './inject/compiler.js'
import { compileInjectionPlan } from './inject/compiler.js'
import { collectPassages, selectPassages } from './inject/passages.js'
import { ClassificationEngine } from './classify/engine.js'
import { MemoryIndex, candidateIdFor } from './index/sqlite.js'
import { SessionLogManager } from './log/git-log.js'
import { HashEmbedder, rankWith } from './retrieve/vector.js'
import { classifyShape } from './shape/classify.js'
import { conceptIdOf } from './classify/context.js'
import { DEFAULT_ALIASES, parseAtom, partitionFacets } from './classify/atoms.js'
import { ALIAS_FACET, aliasesFromRecords, mergeAliases, toPhraseIndex } from './classify/aliases.js'
import { DocStore } from './docs/store.js'
import { createMarkerStore } from './docs/marker.js'
import { createSkillStore } from './docs/skills.js'
import { replaceDocIndexSection, renderDocIndex } from './docs/agent-index.js'
import { createServiceRunner } from './services/runner.js'
import { summarizeTurn } from './services/summary.js'
import { curateFromSession, optimizeSkill } from './services/skill-curator.js'
import { reviewSubmission } from './services/review.js'
import { isAllowedUrl, searchSkills, stageDownload } from './tools/skill-fetch.js'
import { prepareDocsWorkspace, resolveDocsRoot } from './docs/workspace.js'
import { readAgentSource, writeAgentSource } from './docs/agent.js'
import { hashPassage } from './docs/anchor.js'
import { DIGEST_FACET, TIMELINE_TITLE, renderTimelineEntry, summarizeTurn as summarizeTurnImpl } from './digest/summary.js'
import { reviseForWrite } from './shape/revise.js'

/**
 * 检索策略版本。改了路由/融合规则就升版本，便于对比不同算法的读数。
 */
export const STRATEGY_VERSION = '1.2.0'

/**
 * 通道权重 —— 融合时各通道的分量。
 *
 * ## 为什么要权重而不是"命中通道越多越好"
 *
 * 早期实现里每个通道等权，于是"两个通道都命中"（2/4 = 0.5）
 * 总是压过"一个通道命中"（1/4 = 0.25）——即使前者是弱命中、后者是精确命中。
 *
 * 实测后果：查"装依赖用哪个包管理器"时，一条关于**零依赖原则**的记忆
 * 通过别名"依赖"命中 `domain:deps`，与真正讲 pnpm 的那条同分，
 * 只靠 id 排序偶然胜出，top1 从 87.5% 掉到 79.2%。
 *
 * 所以给 lexical 更高权重：**词面证据比概念路由更精确**。
 * 别名表是受控映射，能召回但不够准；词面命中虽然窄，但一旦命中就很可靠。
 *
 * 这组数字来自 `eval/cli.mjs` 的实测（24 题语料），改之前请重跑评测。
 */
export const CHANNEL_WEIGHTS = Object.freeze({
  lexical: 1.0,
  fca: 0.45,
  exact: 1.0,
  vector: 0.7,
})

/**
 * RRF 常数。
 *
 * `k` 越小，名次差异越被放大。默认 60 是"弱化头部"的通用选择，
 * 但我们的候选集很小（k*4 ≈ 32 条），60 会让第 1 名和第 5 名的分差
 * 只有 1.6%——名次信号几乎被抹平，于是通道权重成了唯一决定因素。
 *
 * 取 10：第 1 名 1/11、第 5 名 1/15，差 24%，名次重新有意义。
 */
export const RRF_K = 10

/**
 * 应用服务。
 *
 * 这是两个前端唯一的入口。构造时不做 IO，`open()` 才真正连库。
 */
export class MemoryService {
  /**
   * @param {object} options
   * @param {string} options.home 数据根（`$MEMORY_HOME`）。
   * @param {MemoryStore} [options.store] 注入自定义内容层（测试用）。
   * @param {MemoryIndex} [options.index] 注入自定义索引（测试用）。
   * @param {SessionLogManager} [options.logs] 注入自定义日志（测试用）。
   * @param {(level: string, message: string, detail?: unknown) => void} [options.log]
   * @param {() => string} [options.now] 时钟（测试可注入固定时间）。
   */
  constructor(options) {
    /** @type {string} */
    this.home = options.home
    /**
     * 时钟。
     *
     * **必须在任何用到它的构造之前赋值**。早先它排在几个 `new X(...)` 之后，
     * 于是 `DocStore` 拿到的是 `undefined` → 自己兜底成真实时钟。
     * 后果：文档层的 `created_at` / `updated_at` 忽略注入时钟，测试里
     * "把时间钉死"这件事对文档层静默失效。
     *
     * 这类 bug 的特征是**不报错、只是不生效**，所以只能靠顺序保证。
     * @type {() => string}
     */
    this.now = options.now ?? (() => new Date().toISOString())
    /**
     * 修改中标记的纯文本处理器（规范 §8）。
     *
     * 只处理文本、不读盘；真正的落盘由写者负责。store 也复用它来**剥掉**
     * 标记后再切片段（规范 §2.1）。
     */
    this.marker = options.marker ?? createMarkerStore({ now: this.now })
    /**
     * 工作区来源（字符串或 getter）。
     *
     * 插件里工作区是**后到**的：`attachCoreBackend()` 在启动时跑，而
     * `session.header.cwd` 要到第一条事件才有。所以这里存"来源"而不是"值"，
     * 真正取用推迟到第一次写文档（见 `#ensureDocsWorkspace`）。
     * @type {string | (() => string) | undefined}
     * @private
     */
    this.workspaceSource = options.workspace
    /** @type {string | undefined} 显式指定的文档根（优先于工作区）。 @private */
    this.explicitDocsRoot = options.docsRoot
    /**
     * 文档根的决定结果（含来源，进 `memory_stats`）。
     *
     * 优先级：显式 `docsRoot` > `<workspace>/.level-memory` > `<home>/docs`。
     * 回退是必须的 —— MCP 前端可能没有工作区，那时不能让文档层整个不可用。
     * @type {{ root: string, source: string, workspace: string }}
     */
    this.docsRoot = resolveDocsRoot({
      explicitRoot: this.explicitDocsRoot,
      workspace: this.workspaceSource,
      home: options.home,
    })
    /**
     * 文档工作区的初始化结果（惰性，第一次写文档时才算）。
     *
     * `undefined` = 还没初始化过。这个"未初始化"必须与"初始化失败"区分开 ——
     * 前者是正常状态（还没写过文档），后者要进 `degradations`。
     * @type {{ root: string, created: boolean, readmeWritten: boolean, ignore: { state: string, foundIn?: string } } | undefined}
     */
    this.docsWorkspace = undefined
    /** @type {boolean} 文档根是否已定型（见 #freezeDocsRoot）。 @private */
    this.docsRootFrozen = false
    /** @type {MemoryStore} */
    this.store = options.store ?? new MemoryStore({ root: `${options.home}/memories` })
    /** @type {MemoryIndex} */
    this.index = options.index ?? new MemoryIndex({ path: `${options.home}/index.sqlite` })
    /** @type {SessionLogManager} */
    this.logs = options.logs ?? new SessionLogManager({ root: `${options.home}/log/sessions` })
    /**
     * 文档层存储。
     *
     * 记忆是文档的索引卡片：正文写在文档里，记忆指向其中一段。
     * 没有文档来源的独立记忆仍然是合法状态。
     *
     * 根目录由 `resolveDocsRoot` 决定（工作区优先，回退到 home）。
     * @type {DocStore}
     */
    this.docs =
      options.docs ??
      new DocStore({
        root: this.docsRoot.root,
        now: this.now,
        // 标记不得进入片段（规范 §2.1）：剥标记的实现只有一份，在 docs/marker.js。
        stripMarker: (value) => this.marker.strip(value),
        /**
         * ## 为什么必须在这里传 `degrade`（I6：不静默降级）
         *
         * 文档写入是"文件成功即成功，git 提交失败只降级"。若不给这个回调，
         * git 失败就只活在 `docs.gitStatus().lastDegrade` 里 —— 而那个字段
         * 没有任何地方汇总进 `memory_stats.degradations`，于是用户看到的是一个
         * **正常**的 stats，实际上他的文档历史已经停止推进了。
         *
         * ## 顺序问题（值得写下来）
         *
         * `this.degradations` 在本行**之后**才初始化（见下面 `[]`）。这里安全，
         * 因为回调只在**运行期写入**时触发，而那时构造早已完成。
         * 同样的推理也适用于紧随其后的 `scopeAlias`。
         */
        degrade: (kind, error) => this.#degrade(kind, error),
        /**
         * 项目根：给 `move` 解析"项目根相对"的引用用（设计 §5.1）。
         *
         * ## 为什么要把 workspace 传下去
         *
         * 文档根是 `<项目根>/.level-memory`（或被显式指定、或回退到 `<home>/docs`）。
         * 引用写的是**从项目根算起**的路径，所以 `move` 要判断"这条 target 是不是
         * 指向我要移动的那份文档"，必须知道项目根 —— 它**无法**从文档根推出。
         *
         * 没有工作区（回退到 `<home>/docs`）时**不传**：那时没有"项目根"可言，
         * `move` 会明确拒绝而不是猜一个。
         */
        ...(this.docsRoot.workspace.length > 0 ? { projectRoot: this.docsRoot.workspace } : {}),
      })
    /** @type {(level: string, message: string, detail?: unknown) => void} */
    this.log = options.log ?? (() => {})

    // ── 模型服务与技能的注入点（规范 §4 / §9）──────────────────────
    //
    // 这几个都由**前端**注入：core 不认识 `ctx.llm`，也不该认识 —— 那是宿主的东西。
    // 没注入时对应能力报 `unavailable`，不装作能用。
    /** @type {{ stream?: Function } | undefined} 宿主的 LLM 服务（`ctx.llm`）。 */
    this.llm = options.llm
    /** @type {((query: string) => Promise<any[]>) | undefined} 技能检索后端（通常是 `ctx.web.search` 的适配）。 */
    this.skillSearchImpl = options.skillSearchImpl
    /** @type {((url: string) => Promise<any>) | undefined} 下载后端（通常是全局 fetch 的适配）。 */
    this.fetchImpl = options.fetchImpl
    /** @type {number} 并发上限（规范 §5.3 默认 2）。 */
    this.serviceConcurrency = options.serviceConcurrency ?? 2
    /** @type {Record<string, { provider: string, model: string }>} 每服务路由（规范 §4.3）。 */
    this.serviceRoutes = options.serviceRoutes ?? {}
    /**
     * 运行闸口（规范 §5.1 由**前端**提供）。
     *
     * core 不认识"会话是否活跃"——那是插件的生命周期模块的职责。所以由一个函数
     * 在调用前问一句：现在允许跑这个服务吗？
     *
     * 不注入时视为"总是允许"（core 单独使用时没有会话概念）。
     * @type {((input: { service: string }) => boolean) | undefined}
     */
    this.serviceGate = options.serviceGate
    /** @type {any} 技能三层存储（惰性，见 `#skillsStore`）。 */
    this.skills = undefined
    /** @type {any} 服务运行器（惰性，见 `services()`）。 */
    this.serviceRunner = undefined

    /** @type {boolean} 是否已打开。 */
    this.opened = false
    /**
     * 作用域别名器（P1-6）。`null` 表示未启用（配置为明文模式）。
     *
     * `undefined` = 还没初始化（惰性，因为要读/写密钥文件）。
     * @type {{ alias: (scope: string, normalizedKey: string) => string } | null | undefined}
     */
    /**
     * 作用域键别名器 —— 密钥文件、替换、读数三件事在一处（`service/scope-alias.js`）。
     *
     * 切出去的动因：原来这三样是 `service.js` 里的一个 61 行私有方法加两个
     * 状态字段（`scopeAliaser` / `scopeKeyState`），读者要跳三个地方才拼得出全貌；
     * 而它们共享同一份状态，本就不该分开。
     */
    this.scopeAlias = createScopeAlias({
      home: this.home,
      enabled: options.scopeKeyAlias !== false,
      scan: () => this.store.scan(),
      degrade: (kind, error) => this.#degrade(kind, error),
    })
    /** @type {string[]} 降级说明（索引/日志不可用时会积累）。 */
    this.degradations = []
    /**
     * 被丢弃的**非法 facet**（最近 32 条）。
     *
     * 与 `degradations` 分开记：降级说的是"某个能力没了"，这个是
     * "某个输入被拒了一部分"。混在一起会让 `degradations` 被高频的
     * facet 拼写错误淹没，真正的能力降级反而看不见。
     * @type {{ turn: number, atom: string, reason: string }[]}
     */
    this.invalidFacets = []
    /**
     * 累计被清理掉的过期观察期候选数（U-CAP-04）。
     *
     * 这是个**只增不减**的计数器：它回答"观察期一共烂掉过多少内容"，
     * 而 `candidateStats().total` 只回答"现在还有几条在观察"。
     * 两个数一起看才知道观察期是不是形同虚设。
     */
    this.deferExpired = 0
    /** @type {{ action: string, code: string }[]} 闸门四态计数。 */
    this.gateCounts = { accept: 0, merge: 0, defer: 0, drop: 0 }
    /** @type {Record<string, unknown> | undefined} 最近一次抽取结果。 */
    this.lastExtraction = undefined
    /** @type {number} 连续多少轮没有落库。 */
    this.turnsSinceWrite = 0
    /**
     * 分类引擎（惰性构建）。
     *
     * `undefined` = 还没建；`null` = 构建失败（已降级）。
     * 写入新记忆后要置回 `undefined`，否则新加的 facets 不会进格。
     * @type {ClassificationEngine | null | undefined}
     */
    this.classifier = undefined
    /**
     * 特征哈希的维度。
     *
     * 256 是折中：再小碰撞变多、噪声变大；再大收益递减（稀疏向量本身
     * 已经足够区分短文本）。
     * @type {number}
     */
    this.vectorDim = 256
    /**
     * 外部注入的 embedder（U-CAP-02）。
     *
     * ## 契约只有一个方法
     *
     * ```js
     * { embed(text) { return new Map([[维度下标, 权重], ...]) } }
     * ```
     *
     * 打分与排序由 `rankWith` 统一负责，所以换模型只换"文本怎么变向量"，
     * 不换"向量怎么比较" —— 后者换一次就会让所有阈值失去标定意义。
     *
     * ## 为什么默认是特征哈希
     *
     * `HashEmbedder` 不是语义模型，它只测词元分布。在 `eval/recall-zh-24-v0`
     * 上开启它反而让 top1 从 91.7% 掉到 87.5%（噪声多于信号）。所以默认
     * **通道关闭**，注入真模型时才值得打开。
     *
     * 注入之后还要显式 `recall({ vectorEnabled: true })` —— 这个开关与
     * embedder 是两件事：前者决定"用不用"，后者决定"怎么算"。
     * @type {{ embed: (text: string) => Map<number, number> } | undefined}
     */
    this.embedder = options.embedder
    /**
     * 概念路由的余弦死区。
     *
     * 比文档相似度的死区（0.25）高：概念的内涵只有几个原子，
     * 与查询的余弦天然偏高，用同样的死区会让几乎每个概念都被选中。
     * 这个值由 eval/ 实测确定（见设计文档）。
     * @type {number}
     */
    this.conceptRouterFloor = 0.5
    /**
     * 别名索引缓存（含签名，用于判断何时失效）。
     * @type {{ signature: string, table: Record<string, string[]> } | undefined}
     */
    this.aliasCache = undefined
  }

  /**
   * 打开存储（幂等）。
   * @returns {this}
   */
  open() {
    if (this.opened) return this
    this.index.open()
    this.opened = true
    return this
  }

  /** 关闭。 */
  close() {
    this.index.close()
    this.opened = false
  }

  /**
   * 写一条记忆（**异步版，含 LLM 修正**）。
   *
   * ## 与 `write()` 的关系
   *
   * `write()` 是同步的、不含模型调用；这个方法是它的异步包装：
   *
   * ```
   * reviseForWrite(正文)  ← 模型在这里复核档位、精炼正文、建议 facets
   *        ↓
   * this.write(修正后的请求)  ← 闸门四态在这里判定
   * ```
   *
   * ## 顺序是刻意的：**先修正，后闸门**
   *
   * 用户的要求是"写入上下文的时候必须被 LLM 修正"。但要注意：
   *
   * - 闸门（写不写）在**修正之后**执行——这样修正减少的噪声（去掉寒暄、
   *   补上真正的内容）能影响判定，符合"更合理化"的意图；
   * - 同时闸门**仍然是最终裁决**：模型不能因为"我修正了"就让一条
   *   本该被丢弃的内容通过。`drop` 依然是 `drop`。
   *
   * 为什么不能反过来（先闸门后修正）：一条"呃，我想说的是构建其实用 pnpm"
   * 在闸门眼里是"含有效内容"，但粗；先修正成"构建用 pnpm"再判定，
   * 既更准也更省 token。而一条"好的"无论怎么修正都不该入库——
   * 那种情况闸门照样会丢。
   *
   * ## 没有模型时
   *
   * `revise.complete` 缺省时行为与 `write()` **完全一致**（确定性初判），
   * 只是多一个 await 的开销。这让上层不必写两套调用路径。
   *
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {object} [context]
   * @param {number} [context.turn]
   * @param {string} [context.session]
   * @param {(prompt: string, options: { timeoutMs: number }) => Promise<string>} [context.complete]
   *   模型调用函数。缺省 = 不做 LLM 修正。
   * @param {number} [context.reviseTimeoutMs]
   * @returns {Promise<ReturnType<MemoryService['write']>>}
   */
  async writeAsync(request, context = {}) {
    this.open()

    const revision = await reviseForWrite({
      body: String(request.body ?? ''),
      kind: String(request.kind ?? 'fact'),
      facets: Array.isArray(request.facets) ? request.facets.map(String) : [],
      ...(context.complete === undefined ? {} : { complete: context.complete }),
      ...(context.reviseTimeoutMs === undefined ? {} : { timeoutMs: context.reviseTimeoutMs }),
    })

    // 修正的降级要留痕（I6：不静默降级）。
    if (revision.degraded !== undefined) {
      this.#degrade('write-revise', new Error(revision.degraded))
    }

    const result = this.write(
      {
        ...request,
        body: revision.body,
        facets: revision.facets,
        length_tier: revision.shape.length,
        structure_tier: revision.shape.structure,
        body_tokens: revision.shape.tokens,
      },
      context,
    )

    // 把"这一条被模型修正过吗"带回给调用方（审计与统计用）。
    return { ...result, revised: revision.revised, ...(revision.degraded === undefined ? {} : { reviseDegraded: revision.degraded }) }
  }

  /**
   * 写一条记忆。
   *
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {object} [context]
   * @param {number} [context.turn] 当前轮次。
   * @param {string} [context.session] 会话 id（`scope_key` 缺省时用）。
   * @returns {{ decision: import('./contract/types.js').WriteDecision, memory_id: string | undefined, version: number | undefined, record: Record<string, unknown> | undefined }}
   */
  write(request, context = {}) {
    this.open()

    // ── ⓪ 凭据脱敏（**在任何判定之前**）──
    //
    // 放在最前面而不是放进闸门，有两个理由：
    //
    // 1. **它必须无条件执行**。闸门会因 `bypassGate` 被跳过，而脱敏不能——
    //    一条带 key 的记忆无论从哪条路径进来都不该落盘。
    // 2. 后面的判重、内容哈希、闸门判定都应当基于**脱敏后**的文本。
    //    否则同一个 key 换个说法就能绕过 MERGE 判重。
    //
    // 这条曾经是真实的安全缺口：脱敏只存在于插件前端，走 MCP 或直连
    // 后端时原文落盘（外部安全测试实测「我的密钥是 sk-xxxx」走 MCP
    // 原样入库，走插件才被过滤）。现在收归 core，唯一入口。
    const sanitized = sanitizeForWrite(String(request.body ?? ''))
    if (sanitized.dropped) {
      const decision = {
        action: /** @type {any} */ ('drop'),
        reason: `the body contained nothing but credentials (${sanitized.hits.join(', ')})`,
        code: GATE_CODES.DROPPED_CREDENTIAL,
      }
      this.gateCounts[decision.action] = (this.gateCounts[decision.action] ?? 0) + 1
      this.#audit(
        gateAuditRecord(decision, { turn: context.turn ?? 0, ...(context.session === undefined ? {} : { session: context.session }) }),
      )
      return { decision, memory_id: undefined, version: undefined, record: undefined }
    }
    if (sanitized.hits.length > 0) {
      // 有替换但仍有内容：继续，并在审计里记下过滤过什么。
      this.#audit({
        type: 'write.redacted',
        turn: context.turn ?? 0,
        session: context.session ?? '',
        hits: sanitized.hits,
      })
    }

    // ── ① 形状校验 ──
    const normalized = normalizeWriteRequest({
      ...request,
      body: sanitized.body,
      scope: request.scope ?? 'session',
      scope_key: request.scope_key ?? context.session ?? '',
    })
    // 作用域键别名化（P1-6）：必须在规范化**之后** —— 别名要建立在规范化结果上，
    // 否则同一路径的不同写法会得到不同别名，记忆就分裂成多个作用域了。
    normalized.scope_key = this.#aliasScopeKey(normalized.scope, normalized.scope_key)

    // ── ①b facet 语法校验（U-ERR-01 的落点）──
    //
    // 早先 `normalizeFacets` 只做 trim / 去重 / 排序，**不校验语法**。于是
    // `facets: ['build']`（缺冒号）会被原样接收：分类器把它当不透明字符串，
    // 一切看起来正常，但它永远匹配不上按 namespace 的查询 —— 那条 facet 是死的。
    //
    // 这里**丢弃**坏 facet 而不是抛错：抛错会让整条记忆丢失（模型总结的一段话
    // 因为一个拼错的 facet 没了），而丢一个 facet 只损失一点可检索性。
    // 丢弃的条数与原因进 `stats().invalidFacets`，是可观测的。
    //
    // 入口（MCP 工具）另有严格校验，让模型能当场看到 `E_INVALID_ATOM`。
    if (normalized.facets.length > 0) {
      const { valid, invalid } = partitionFacets(normalized.facets)
      if (invalid.length > 0) {
        this.invalidFacets.push(...invalid.map((entry) => ({ turn: context.turn ?? 0, ...entry })))
        // 只留最近 32 条：这是一个"最近发生了什么"的排障读数，不是审计日志。
        if (this.invalidFacets.length > 32) this.invalidFacets.splice(0, this.invalidFacets.length - 32)
        for (const entry of invalid) this.#degrade('facet-dropped', new Error(`${entry.atom}: ${entry.reason}`))
      }
      normalized.facets = valid
    }

    // ── ② 判重（供闸门决定 MERGE）与观察期查询 ──
    const contentHash = hashContent(normalized)

    // ── ②b 显式更新：调用方指定了 id，就走"同一 id 的新版本" ──
    //
    // 内容寻址让"同样内容"自然落到同一行；但**更新**会改变内容，
    // 按内容派生会得到新 id，于是"改一条记忆"变成"多一条记忆"。
    // 显式指定 id 时绕开派生，版本 +1，旧版本文件保留。
    if (typeof request.memory_id === 'string' && request.memory_id.length > 0) {
      const target = this.#findById(request.memory_id)
      if (target === undefined) {
        throw new MemoryError(ERR.NOT_FOUND, `no memory with id ${request.memory_id}`, { memory_id: request.memory_id })
      }
      const next = this.#nextVersion(target, normalized, contentHash, context.turn ?? 0)
      this.#persist(next, {
        turn: context.turn ?? 0,
        session: context.session,
        eventType: 'memory.update',
      })
      this.classifier = undefined
      return {
        decision: { action: 'accept', reason: 'explicit update of an existing memory', code: GATE_CODES.ACCEPTED },
        memory_id: String(next.memory_id),
        version: Number(next.version),
        record: next,
      }
    }

    const existing = this.#findByContentHash(contentHash, normalized)
    // 观察期查询用的 id 必须与 `upsertCandidate` 内部**同一个派生函数**，
    // 否则 DEFER 永远查不到、永远转不了正（观察期变成只进不出的漏斗）。
    const candidateId = candidateIdFor(normalized.body, normalized.kind)
    const candidate = this.index.getCandidate(candidateId)

    // ── ③ 闸门 ──
    const decision = evaluateWrite({
      body: normalized.body,
      kind: normalized.kind,
      confidence: normalized.confidence,
      exists: existing !== undefined,
      sightings: candidate === undefined ? undefined : Number(candidate.sightings),
      bypassGate: request.bypassGate,
    })
    this.gateCounts[decision.action] = (this.gateCounts[decision.action] ?? 0) + 1

    const turn = context.turn ?? 0

    // 顺手清理过期的观察期候选（U-CAP-04）。
    //
    // 为什么放在写入路径而不是定时器：核心库不能假设有调度器（MCP 服务、
    // 插件、测试里都可能没有）。写入是唯一必然发生的时机，而且清理一条
    // SQLite DELETE 的代价可以忽略。
    //
    // 清理**之前先把每一条的下场写进审计**：直接 DELETE 会让候选无声消失，
    // 事后没人能回答"那条为什么没转正"。
    this.#sweepCandidates(turn)

    // ── ④ 按决定分流 ──
    if (decision.action === 'drop') {
      this.#audit(gateAuditRecord(decision, { kind: normalized.kind, turn }))
      this.turnsSinceWrite += 1
      return { decision, memory_id: undefined, version: undefined, record: undefined }
    }

    if (decision.action === 'defer') {
      // 进观察期：不落 markdown，只记候选。复现时闸门会转正。
      const deferred = this.index.upsertCandidate({
        body: normalized.body,
        kind: normalized.kind,
        confidence: normalized.confidence ?? 0,
        turn,
        ttlTurns: decision.ttlTurns ?? 30,
      })
      this.#audit(gateAuditRecord({ ...decision, code: decision.code }, { kind: normalized.kind, turn }))
      this.turnsSinceWrite += 1
      return { decision: { ...decision, mergeInto: deferred.memory_id }, memory_id: undefined, version: undefined, record: undefined }
    }

    if (decision.action === 'merge' && existing !== undefined) {
      // 强化既有行：reinforce_count +1、权重回升。**不新建版本**——
      // 内容没变，只是被重复确认。
      const updated = {
        ...existing,
        reinforce_count: Number(existing.reinforce_count ?? 0) + 1,
        weight: Math.min(1, Number(existing.weight ?? 1) + 0.1),
        updated_at: this.now(),
      }
      this.#persist(updated, { turn, session: context.session, eventType: 'memory.update' })
      this.#audit(gateAuditRecord({ ...decision, mergeInto: String(updated.memory_id) }, { memoryId: String(updated.memory_id), kind: normalized.kind, turn }))
      this.turnsSinceWrite = 0
      return {
        decision: { ...decision, mergeInto: String(updated.memory_id) },
        memory_id: String(updated.memory_id),
        version: Number(updated.version),
        record: updated,
      }
    }

    // accept：建新行（或对既有内容升版本）
    const record = existing === undefined
      ? this.#newRecord(normalized, contentHash, turn)
      : this.#nextVersion(existing, normalized, contentHash, turn)

    this.#persist(record, {
      turn,
      session: context.session,
      eventType: existing === undefined ? 'memory.write' : 'memory.update',
      ...(existing === undefined ? {} : { supersedeId: String(existing.memory_id) }),
    })
    // 分类器缓存失效：新写入的记忆可能带着新的 facets，不失效就永远进不了
    // 概念格，于是 fca 通道对新内容视而不见 —— 而且**不会报错**，
    // 只是检索悄悄变差。这类"缓存没失效"是最典型的静默错误。
    this.classifier = undefined
    this.#audit(gateAuditRecord(decision, { memoryId: String(record.memory_id), kind: normalized.kind, turn }))

    // 转正的候选要清掉，避免同一个观察项反复被转正。
    //
    // **只删这一条**（U-CAP-04 的修复）。早先调的是
    // `purgeExpiredCandidates(Number.MAX_SAFE_INTEGER)`，那会删掉**全部**
    // 候选 —— 转正 A 的同时把还在观察期的 B、C、D 一起抹了，
    // 而它们要重新观察两轮才能再进候选，用户完全不知道。
    if (candidate !== undefined) {
      try {
        this.index.removeCandidate(candidateId)
      } catch {
        // 清理失败不影响写入结果：候选还在，最多重复转正一次（幂等）。
      }
    }

    if (record.stored === false) this.turnsSinceWrite += 1
    else this.turnsSinceWrite = 0

    return {
      decision,
      memory_id: String(record.memory_id),
      version: Number(record.version),
      record,
    }
  }

  /**
   * 召回（四通道骨架；P0 只实现 exact / lexical / fca，vector 留接口）。
   *
   * ## fca 通道怎么工作
   *
   * 1. 用分类引擎把**查询文本**路由到概念（`matchText`）；
   * 2. 取这些概念**连同全部后代**（"这类东西"比"这一个东西"更有用）；
   * 3. 用概念 id 查索引，得到命中的记忆。
   *
   * 这一步的意义：题面里没出现 "pnpm" 三个字，但提到"装依赖的包管理器"时，
   * `domain:build` 这个概念的外延能把它找出来——那是纯词面检索做不到的。
   *
   * @param {object} request
   * @param {string} [request.query]
   * @param {string[]} [request.conceptIds] 显式指定概念（优先于自动路由）。
   * @param {number} [request.k] 
   * @param {{ scope: string, scope_key: string }[]} [request.scopes]
   * @param {boolean} [request.includeSensitive]
   * @returns {import('./contract/types.js').SearchResult}
   */
  recall(request = {}) {
    this.open()
    const started = Date.now()
    const k = Math.max(1, Math.min(50, request.k ?? 8))
    const includeSensitive = request.includeSensitive === true
    /**
     * **查询侧的 scope_key 也必须规范化。**
     *
     * 写路径经过 `normalizeWriteRequest` → `normalizeScopeKey`，会把
     * `C:\\Work\\Project` 变成 `c:/work/project`；而这里原来是原样透传。
     * 于是同一份工作区在 Windows 上写进去是一个键、查出来是另一个键——
     * **记忆静默不可见**，而两边都没有报错。
     *
     * 这是本项目最怕的失效形态：不崩、不报警、只是查不到。
     * 修法是在唯一入口处规范化，而不是在四个 SQL 参数构造点各修一次。
     */
    const scopes =
      request.scopes === undefined
        ? undefined
        : request.scopes.map((entry) => ({
            scope: entry.scope,
            scope_key: this.#aliasScopeKey(entry.scope, normalizeScopeKey(entry.scope, entry.scope_key)),
          }))

    /** @type {Map<string, { memory_id: string, ranks: Record<string, number> }>} */
    const hits = new Map()

    /** 记一次命中。 */
    const record = (memoryId, channel, rank) => {
      const existing = hits.get(memoryId) ?? { memory_id: memoryId, ranks: {} }
      existing.ranks[channel] = rank
      hits.set(memoryId, existing)
    }

    // 时间过滤参数先规范化（U-CAP-05）。
    //
    // 为什么在入口校验而不是让 SQL 直接吃字符串：日期比较是**字典序**的，
    // `2026/01/01` 这种写法会让 `<=` 静默给出错误结果 —— 不报错、只是
    // 少返回或多返回。宁可当场抛。
    if (request.asOf !== undefined) request.asOf = normalizeIsoDate(request.asOf, 'recall.asOf')
    if (request.believedBy !== undefined) request.believedBy = normalizeIsoDate(request.believedBy, 'recall.believedBy')

    /** @type {string[]} */
    const channels = []

    if (typeof request.query === 'string' && request.query.trim().length > 0) {
      const lexical = this.index.searchLexical(request.query, {
        limit: k * 4,
        ...(scopes === undefined ? {} : { scopes }),
        includeSensitive,
        // 时间过滤**下推到 SQL**（U-CAP-05）：后置过滤会让 top-k 欠返回。
        ...(request.asOf === undefined ? {} : { asOf: request.asOf }),
        ...(request.believedBy === undefined ? {} : { believedBy: request.believedBy }),
      })
      if (lexical.length > 0) channels.push('lexical')
      for (const hit of lexical) record(hit.memory_id, 'lexical', hit.rank)
    }

    // ── fca 通道 ──
    //
    // 概念来源有两种：调用方显式给的，以及从查询文本自动路由的。
    // 显式给的优先——那是调用方明确的意图。
    const conceptIds = this.#resolveConcepts(request)
    if (conceptIds.length > 0) {
      const fca = this.index.searchConcepts(conceptIds, {
        limit: k * 4,
        ...(scopes === undefined ? {} : { scopes }),
        includeSensitive,
        ...(request.asOf === undefined ? {} : { asOf: request.asOf }),
        ...(request.believedBy === undefined ? {} : { believedBy: request.believedBy }),
      })
      if (fca.length > 0) channels.push('fca')
      for (const hit of fca) record(hit.memory_id, 'fca', hit.rank)
    }

    // ── vector 通道（**默认关闭**，见下方实测证据）──
    //
    // 特征哈希的余弦相似度。它**不是**语义模型（见 `retrieve/vector.js`），
    // 提供的是与 lexical / fca 都不同的第三个口径：词元分布的相似程度。
    //
    // ## 为什么默认关闭
    //
    // 在 `eval/recall-zh-24-v0` 上实测：
    //
    // | 配置 | top1 |
    // |---|---|
    // | 关闭 vector（默认） | **91.7%（22/24）** |
    // | 开启 vector（死区 0.25） | 87.5%（21/24） |
    //
    // 开启后通道命中 11 题，但 top1 **下降 4.2 个百分点**——它引入的噪声
    // 多于信号。根本原因在标定数据里写得很清楚：正确文档的余弦中位数
    // （0.229）只比无关文档的 p99（0.215）高 0.014，两条分布几乎重叠。
    //
    // 所以这个通道**实现保留、默认不启用**：
    // - 保留是因为插槽已经通了：`new MemoryService({ embedder })` 就能换模型
    // - 不启用是因为一个会让读数变差的通道没有资格默认打开。
    //
    // 想自己验证：`recall({ vectorEnabled: true })`。
    //
    // ## 为什么整段包在 try/catch 里
    //
    // `embedder` 是可以**外部注入**的（U-CAP-02），而外部模型会失败：离线、
    // 限流、返回 NaN。早先这里是裸调用 —— 一次 `model offline` 会让整个
    // `recall` 抛错，于是"记不记得住"的能力被一个**增强通道**拖垮。
    //
    // 那是违 I6 的：可降级的部件失败必须降级，不能连带主线。所以这里包一层，
    // 失败就记 `degradations` 并当作该通道没有命中。
    if (request.vectorEnabled === true && typeof request.query === 'string' && request.query.trim().length > 0) {
      try {
        const documents = this.#vectorCandidates(scopes, includeSensitive)
        if (documents.length > 0) {
          const ranked = this.#embedder().rank(request.query, documents)
          if (ranked.length > 0) channels.push('vector')
          // 只把前 k*4 喂进融合：特征哈希的长尾噪声大。
          for (const hit of ranked.slice(0, k * 4)) record(hit.memory_id, 'vector', hit.rank)
        }
      } catch (error) {
        this.#degrade('vector-channel', error)
      }
    }

    // 融合：RRF 口径（名次可比，分数不可比）。
    const candidates = [...hits.values()]
      .map((hit) => {
        const row = this.index.get(hit.memory_id)
        const score = fuse(hit.ranks)
        return {
          memory_id: hit.memory_id,
          version: Number(row?.version ?? 1),
          body: this.store.read(hit.memory_id)?.body ?? '',
          kind: String(row?.kind ?? 'fact'),
          status: String(row?.status ?? 'active'),
          score,
          channels: Object.keys(hit.ranks),
          ranks: hit.ranks,
          tokens: Number(row?.tokens ?? 0),
          pin: row?.pin === true,
        }
      })
      .filter((candidate) => candidate.body.length > 0)
      .sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : a.memory_id < b.memory_id ? -1 : 1))
      .slice(0, k)

    return {
      candidates,
      strategy_version: STRATEGY_VERSION,
      channels,
      classified: channels.includes('fca'),
      concept_ids: conceptIds,
      took_ms: Date.now() - started,
      // 资格诊断（U-P2-09）：只有显式要才跑，见 `lexicalEligibility` 的注释。
      //
      // 它回答的是排障时最常撞上的困惑：「我明明记过，为什么搜不到」——
      // 是排名太靠后，还是资格把它挡在外面了？两者该查的地方完全不同。
      ...(request.diagnostics === true ? { eligibility: this.#eligibilityReport(request, candidates, scopes) } : {}),
    }
  }

  /**
   * 组装资格诊断（U-P2-09）。
   *
   * ## 它给出什么
   *
   * | 字段 | 含义 |
   * |---|---|
   * | `matched` | 词面命中的**总**条数（不看资格） |
   * | `eligible` | 其中资格通过的条数 |
   * | `out_of_scope` / `sensitive` | 各自被挡掉多少条 |
   * | `returned` | 这次实际返回几条 |
   * | `excluded` | `matched - eligible` |
   *
   * `matched > returned` 时，看后三项就知道差额去哪了；三项都是 0 而差额
   * 仍在，说明是**排序与 k 的限制**（该调 `k`，而不是查资格）。
   *
   * 这三类**可以重叠**（一条记忆可能既超范围又敏感），所以它们之和会大于
   * `excluded`。这不是 bug，是"同一条被多个理由挡住"—— 硬凑成不重叠的
   * 分解反而会误导。
   *
   * @param {{ query?: string, conceptIds?: string[] }} request
   * @param {{ memory_id: string }[]} candidates 实际返回的候选。
   * @param {{ scope: string, scope_key: string }[] | undefined} scopes
   * @returns {Record<string, unknown>}
   * @private
   */
  #eligibilityReport(request, candidates, scopes) {
    try {
      const base =
        typeof request.query === 'string' && request.query.trim().length > 0
          ? this.index.lexicalEligibility(request.query, scopes === undefined ? {} : { scopes })
          : { matched: 0, eligible: 0, out_of_scope: 0, sensitive: 0 }
      return { ...base, returned: candidates.length, excluded: base.matched - base.eligible }
    } catch (error) {
      // 诊断是只读的附加信息：它失败不该让召回失败，但必须说出来 ——
      // 否则"诊断接口坏了"会表现成"一切正常，读数全是 0"。
      this.#degrade('eligibility-diagnostics', error)
      return { unavailable: true, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 解析本次查询要用哪些概念。
   *
   * @param {{ query?: string, conceptIds?: string[] }} request
   * @returns {string[]}
   * @private
   */
  /**
   * 把作用域键换成不可逆别名（P1-6）。
   *
   * 实现切到了 `service/scope-alias.js`：密钥文件管理、替换、给 `memory_stats`
   * 的读数三件事共享同一份状态，本就不该散在三个地方。
   *
   * @param {string} scope
   * @param {string} normalizedKey
   * @returns {string}
   * @private
   */
  #aliasScopeKey(scope, normalizedKey) {
    return this.scopeAlias.alias(scope, normalizedKey)
  }
  #resolveConcepts(request) {
    // 显式指定：直接用（调用方知道自己在找什么）。
    if (Array.isArray(request.conceptIds) && request.conceptIds.length > 0) {
      return [...new Set(request.conceptIds)]
    }
    if (typeof request.query !== 'string' || request.query.trim().length === 0) return []
    const classifier = this.#classifier()
    if (classifier === null) return []

    // ── 概念来源两条腿 ──
    //
    // 1. **词表路由**（`matchText`）：查询里出现词表原子 → 概念。精确，但
    //    查询词不在词表里就完全失效（这是 FCA 的结构性缺陷）。
    // 2. **向量路由**（`matchByVector`）：把查询与每个概念的内涵描述比相似度。
    //    不要求出现词表原词，能补上第 1 条的缺口。
    //
    // 两者**并集**：词表命中优先（精确），向量补充（宽松）。
    // `conceptRouting` 可关掉第 2 条，供评测做"有没有它"的对照。
    //
    // 为什么不展开向量的后代：向量已经是宽松匹配了，再展开后代会让
    // 外延过大、fca 通道失去区分度。词表命中的概念才展开后代
    // （那是精确的"这一类"语义）。
    // 词表路由用**合并后的别名表**：代码内默认 + 记忆库里的运行期别名。
    //
    // 这是"别名由 LLM 维护"的落点：LLM 把用户的实际说法写成别名记忆
    // （`facets: ['ns:alias']`），这里读出来参与路由。于是新说法不需要
    // 改代码就能生效，而且享受闸门/版本/审计/重建的全部保障。
    const wordMatches = classifier.matchText(request.query, this.#aliasIndex())

    /** @type {Set<string>} */
    const expanded = new Set()
    for (const match of wordMatches.slice(0, 3)) {
      for (const id of classifier.subtree(match.conceptId)) expanded.add(id)
    }

    if (request.conceptRouting !== 'lexical-only') {
      const vectorMatches = classifier.matchByVector(request.query, this.#embedder(), {
        limit: 3,
        // 概念的描述很短（几个原子），与查询的余弦天然偏高；
        // 用一个**比文档相似度更高**的死区，避免几乎每个概念都被选上。
        floor: this.conceptRouterFloor,
      })
      for (const match of vectorMatches) expanded.add(match.conceptId)
    }

    return [...expanded].sort()
  }

  /**
   * 取合并后的别名索引（说法 → 目标值列表）。
   *
   * 来源两处：
   * - **代码内默认**（`DEFAULT_ALIASES`）：常见说法，装了就能用；
   * - **记忆库里的别名**（`facets: ['ns:alias']`）：LLM 按用户实际说法维护。
   *
   * 结果按 `records` 的版本缓存：只有别名记忆变了才重建。
   * 缓存的失效条件是"别名记录集合的哈希变化"，而不是时间——
   * 时间失效会让同一轮里的两次检索得到不同结果，破坏可复跑。
   *
   * @returns {Record<string, string[]>}
   */
  #aliasIndex() {
    /** @type {Record<string, string[]>} */
    let index
    let signature
    try {
      const aliasRecords = this.store
        .scan()
        .records
        .filter((record) => Array.isArray(record.facets) && record.facets.map(String).includes(ALIAS_FACET))
      // 缓存键：别名记录的 id+version 排序拼接。内容变了才会变。
      signature = aliasRecords
        .map((record) => `${String(record.memory_id)}@${String(record.version ?? 1)}`)
        .sort()
        .join('|')
      if (this.aliasCache !== undefined && this.aliasCache.signature === signature) {
        return this.aliasCache.index
      }
      // **缓存的是最终形状**（说法 → 目标值列表），不是中间态。
      //
      // 这里踩过一个真实的坑：早先缓存了 `mergeAliases` 的产物
      // （目标 → 说法），而只有未命中缓存的路径才做 `toPhraseIndex`。
      // 于是**第一次**调用返回正确形状、**之后每次**都返回反向的，
      // 表现为"检索突然失灵"——那种只在第二次之后出现的 bug。
      index = toPhraseIndex(mergeAliases(DEFAULT_ALIASES, aliasesFromRecords(aliasRecords)))
    } catch (error) {
      // 读不出来就用代码内默认，不影响检索主流程。
      this.#degrade('alias-index', error)
      return DEFAULT_ALIASES
    }
    this.aliasCache = { signature, index }
    return index
  }
  /**
   * 取（并缓存）特征哈希 embedder。
   *
   * @returns {HashEmbedder}
   */
  #embedder() {
    // 注入的 embedder 优先（U-CAP-02）。注意它只保证有 embed()，没有
    // rank() —— 排序统一走 rankWith，所以这里补一层适配：调用方拿到的
    // 对象总是同时具备两者。
    if (this.embedder !== undefined) {
      if (typeof this.embedder.rank !== 'function') {
        const injected = this.embedder
        this.embedder = {
          embed: (text) => injected.embed(text),
          rank: (query, documents) => rankWith(injected, query, documents, 0.25),
          tier: typeof injected.tier === 'string' ? injected.tier : 'injected',
        }
      }
      return this.embedder
    }
    this.embedder = new HashEmbedder({ dim: this.vectorDim })
    return this.embedder
  }

  /**
   * 取出向量通道的候选文档。
   *
   * 为什么不复用索引里的行：特征哈希需要**正文**，而索引只存 token 计数与
   * 派生字段。正文必须回 markdown 读——这也符合 K1（正文在文件里）。
   *
   * 规模提示：候选集是"作用域内全部 active 记忆"。万级以上时这里会变慢，
   * 那时应当把向量持久化进索引。当前规模（数千条以内）够用。
   *
   * @param {{ scope: string, scope_key: string }[] | undefined} scopes
   * @param {boolean} includeSensitive
   * @returns {{ memory_id: string, text: string }[]}
   */
  #vectorCandidates(scopes, includeSensitive) {
    /** @type {{ memory_id: string, text: string }[]} */
    const documents = []
    try {
      for (const record of this.store.scan().records) {
        if (String(record.status ?? 'active') !== 'active') continue
        if (includeSensitive !== true && record.sensitive === true) continue
        if (scopes !== undefined && scopes.length > 0) {
          const scope = String(record.scope ?? 'session')
          const key = String(record.scope_key ?? '')
          if (!scopes.some((entry) => entry.scope === scope && entry.scope_key === key)) continue
        }
        const text = String(record.body ?? '')
        if (text.length === 0) continue
        documents.push({ memory_id: String(record.memory_id), text })
      }
    } catch (error) {
      // 读不出来只是少一个通道，不影响其他通道。
      this.#degrade('vector-candidates', error)
    }
    return documents
  }

  /**
   * 公开的分类引擎入口（`memory_lattice` 工具与 doctor 需要）。
   *
   * 为什么要是公开的：概念格是**用户可见的能力**（"有哪些概念、某概念下
   * 有哪些记忆"）。把它藏在私有方法里，前端就只能自己重建一遍格，
   * 那是同一语义的第二个实现——迟早分叉。
   *
   * @returns {import('./classify/engine.js').ClassificationEngine | null}
   */
  classifierEngine() {
    this.open()
    return this.#classifier()
  }

  // ══════════════════════════════════════════════════════════════════
  // 文档层
  // ══════════════════════════════════════════════════════════════════

  /**
   * 从**历史**里真删除一段内容，并完成记忆侧级联（`U-DOC-04`）。
   *
   * ## 为什么编排在这一层
   *
   * 文档层（`DocStore`）看不到记忆库；记忆层不认识文档。真删除必须**同时**
   * 处理两边，否则会留下"文档里没了、记忆还指着它"的悬空引用 —— 而那种
   * 悬空不会报错，只会在某天有人顺着锚点找不到东西时才发现。
   *
   * 但级联的**方向**是单向的：service 认识两者，所以只有它能做。这不是
   * 把文档层的活抢过来，而是"唯一能看到全局的地方负责收口"。
   *
   * ## 审计 required（写不下去就拒绝执行）
   *
   * 默认把审计写到 `<home>/audit/purge.jsonl`，一行一条 JSON。写不进去
   * （目录只读、磁盘满）就抛错，**一个字节都不改** —— 真删除不可逆，
   * 事后唯一能回答"谁在什么时候删了什么"的就是这条记录。
   *
   * @param {object} input
   * @param {string} input.doc_id
   * @param {{ path?: string[], hash?: string }} input.target
   * @param {string} [input.reason]
   * @param {string} [input.actor]
   * @param {(record: Record<string, unknown>) => void} [input.audit] 覆盖默认审计写入器（测试与排障用）。
   * @returns {{
   *   doc_id: string, purged: boolean, rewrittenCommits: number,
   *   changedShas: { from: string, to: string }[], rehashedAnchors: number,
   *   updatedMemories: number, remappedMemoryIds: 0, recoverable: false, warned?: string
   * }}
   */
  purgeDoc(input) {
    this.open()
    this.#ensureDocsWorkspace()

    const audit =
      typeof input.audit === 'function'
        ? input.audit
        : typeof this.purgeAudit === 'function'
          ? this.purgeAudit
          : this.#defaultPurgeAudit()

    const result = this.docs.purge({
      doc_id: input.doc_id,
      target: input.target,
      reason: input.reason,
      actor: input.actor,
      lockTimeoutMs: input.lockTimeoutMs,
      audit,
    })

    // ── 级联 #2：记忆的 `source_anchor` ──
    //
    // 把 hash 换成 `purged` 而不是把整条锚点删空：
    //   删空 ⇒ 与"这条记忆本来就没有来源"无法区分；
    //   换 purged ⇒ 解析出来是 `missing`，语义准确："它指向的东西被真删除了"。
    const purgedHash = String(result.hash ?? '')
    let updatedMemories = 0
    if (purgedHash.length > 0) {
      let scanned
      try {
        scanned = this.store.scan()
      } catch (error) {
        this.#degrade('purge-memory-cascade', error)
        scanned = { records: [] }
      }

      for (const record of scanned.records) {
        const anchor = record.source_anchor
        if (typeof anchor !== 'string' || !anchor.includes(purgedHash)) continue

        const parsed = parseAnchor(anchor)
        const next = { ...record, source_anchor: formatAnchor({ ...parsed, hash: 'purged' }), updated_at: this.now() }
        try {
          this.store.write(next)
        } catch (error) {
          this.#degrade('purge-memory-cascade', error)
          continue
        }
        try {
          this.index.upsert(next)
        } catch (error) {
          // 索引可重建，失败只降级 —— 与写入路径的语义一致。
          this.#degrade('index', error)
        }
        updatedMemories += 1
      }
    }

    this.#audit({
      type: 'doc.purge.result',
      doc_id: result.doc_id,
      rewrittenCommits: result.rewrittenCommits,
      rehashedAnchors: result.rehashedAnchors,
      updatedMemories,
      turn: 0,
    })

    return {
      doc_id: result.doc_id,
      purged: true,
      rewrittenCommits: result.rewrittenCommits,
      changedShas: result.changedShas,
      rehashedAnchors: result.rehashedAnchors,
      updatedMemories,
      // 恒为 0 且**字段必须存在**：让"没有重算 id"这件事在读数里可见，
      // 而不是靠读者相信文档。
      remappedMemoryIds: /** @type {const} */ (0),
      // 恒 false：调用方不可能把它误解成"还能恢复"。
      recoverable: /** @type {const} */ (false),
      ...(result.warned === undefined ? {} : { warned: result.warned }),
    }
  }

  /**
   * 默认的 purge 审计写入器：`<home>/audit/purge.jsonl`，一行一条 JSON。
   *
   * 为什么用追加文件而不是内存缓冲：`#audit` 的缓冲在进程退出时消失，
   * 而"真删除"的记录必须在**跨进程**之后仍然存在。这里要的是耐久，
   * 不是可观测。
   *
   * @returns {(record: Record<string, unknown>) => void}
   * @private
   */
  #defaultPurgeAudit() {
    return (record) => {
      const dir = `${this.home}/audit`
      mkdirSync(dir, { recursive: true })
      appendFileSync(`${dir}/purge.jsonl`, `${JSON.stringify(record)}\n`, 'utf8')
    }
  }

  /**
   * 创建一份文档。
   *
   * @param {object} input
   * @param {string} input.title
   * @param {string} [input.body]
   * @returns {{ doc_id: string, title: string, version: number }}
   */
  createDoc(input) {
    this.open()
    this.#ensureDocsWorkspace()
    const created = this.docs.create(input)
    this.#audit({ type: 'doc.create', doc_id: created.doc_id, title: created.title, turn: 0 })
    return created
  }

  /**
   * 惰性初始化文档工作区（建目录、写 README、写 `info/exclude`）。
   *
   * ## 为什么不在 `open()` 里做
   *
   * `open()` 在每次读写记忆时都会走（哪怕是懒调用）。若在那里建目录，
   * 用户在**从没写过文档**的工作区里也会突然多出一个 `.level-memory/` ——
   * 那是没被要求的副作用。
   *
   * 放在第一次写文档之前：那时确实需要它，而且此刻已经没有任何文档，
   * 用户先跑 `git add -A` 也不会泄漏。
   *
   * ## 为什么失败不抛错
   *
   * 三件事里只有 `mkdir` 是必需的。`README` 与 `exclude` 都是加分项；
   * 后者尤其重要（防泄漏），但它失败（只读文件系统、异常 git 布局）时
   * 让"写文档"整个失败是过度反应。所以降级并如实报告。
   *
   * @private
   */
  #ensureDocsWorkspace() {
    if (this.docsWorkspace !== undefined) return this.docsWorkspace

    // **定型**：到这里才取工作区的当前值，并据此最终决定文档根。
    //
    // 为什么不在构造时定死：插件的工作区来自 `session.header.cwd`，
    // 在 `attachCoreBackend()` 那一刻还可能是空串。若那时就定型，
    // 文档会永久落在 `<home>/docs` 回退目录里 —— 而用户以为它在项目里。
    this.#freezeDocsRoot()

    try {
      this.docsWorkspace = prepareDocsWorkspace({
        root: this.docsRoot.root,
        workspace: this.docsRoot.workspace,
        now: this.now,
      })
    } catch (error) {
      this.docsWorkspace = { root: this.docsRoot.root, created: false, readmeWritten: false, ignore: { state: 'no-git-repo' } }
      this.#degrade('docs-workspace', error)
    }
    // 忽略规则**不由我们写**（插件对用户仓库零写入）。所以这里不报降级 ——
    // "用户还没加"不是故障，是一个待办事项，它的落点是 `memory_stats` 的
    // `docsRoot.ignore` 与工作区的 README。
    return this.docsWorkspace
  }

  /**
   * 按工作区的**当前**值最终决定文档根，并把它落到 `DocStore` 上。
   *
   * 幂等：已定型就不再动。`DocStore` 每次读写都读 `this.root`，
   * 所以在它被第一次使用之前改 `root` 是安全的。
   *
   * @private
   */
  #freezeDocsRoot() {
    if (this.docsRootFrozen === true) return
    const resolved = resolveDocsRoot({
      explicitRoot: this.explicitDocsRoot,
      workspace: this.workspaceSource,
      home: this.home,
    })
    // 显式根永不因为工作区变化而改 —— 那是人的明确选择。
    this.docsRoot = resolved
    this.docs.root = resolved.root
    // 项目根同步给 `move`（它要解析项目根相对的引用）。
    // 定型之后再换工作区不会走到这里（`docsRootFrozen` 已置位），
    // 所以这里赋值不会让一个已经移动过的文档根产生第二次搬家。
    this.docs.projectRoot = resolved.workspace.length > 0 ? resolved.workspace : undefined
    this.docsRootFrozen = true
  }

  /**
   * 告知服务"当前工作区变了"（会话切换、或第一条事件带来了 cwd）。
   *
   * 只在文档层**还没定型**时生效。定型之后换工作区不会把文档搬走 ——
   * 文档属于它被写下的那个工作区，搬家是 `move` 操作的事，不是副作用。
   *
   * @param {string} workspace 工作区绝对路径。
   * @returns {{ applied: boolean, root: string, source: string }}
   */
  setWorkspace(workspace) {
    const frozen = this.docsRootFrozen === true
    this.workspaceSource = workspace
    if (!frozen) {
      this.#freezeDocsRoot()
    }
    return { applied: !frozen, root: this.docsRoot.root, source: this.docsRoot.source }
  }

  /**
   * 技能三层存储（规范 §6）。**惰性**：技能根依赖文档根，而文档根要到第一次写文档才定型。
   *
   * 返回 `undefined` 表示"还没定型"——调用方据此报 `not-initialised`，不要当空库。
   *
   * @returns {import("./docs/skills.js").createSkillStore extends (...args: any) => infer R ? R : never | undefined}
   */
  #skillsStore() {
    if (this.docsWorkspace === undefined && this.docsRootFrozen !== true) return undefined
    if (this.skills === undefined) {
      this.skills = createSkillStore({
        root: join(this.docsRoot.root, 'skill'),
        now: this.now,
        git: this.docs?.repo,
      })
    }
    return this.skills
  }

  /**
   * 模型服务运行器（规范 §4）。
   *
   * 没有注入 `llm` 时**不创建**运行器，并把状态如实报为 `unavailable` ——
   * 装作"有但跑不动"比报"没有"更难查。
   *
   * @returns {ReturnType<typeof createServiceRunner> | undefined}
   */
  services() {
    if (this.serviceRunner !== undefined) return this.serviceRunner
    if (typeof this.llm?.stream !== 'function') return undefined
    this.serviceRunner = createServiceRunner({
      llm: this.llm,
      now: this.now,
      concurrency: this.serviceConcurrency,
      routes: this.serviceRoutes,
      log: this.log,
    })
    return this.serviceRunner
  }

  /**
   * 闸口判定的统一入口。
   *
   * 返回 `{ ok: false, reason, retryOn }` 时调用方**必须**原样返回，**不得**继续执行 ——
   * 否则"会话已停 5 分钟"这件事形同不存在。
   *
   * `retryOn: 'next-session-run'` 是有意的：被闸口挡下不是失败，是"等下次会话"。
   *
   * @param {string} service
   * @returns {{ ok: false, reason: string, retryOn: string } | undefined}
   */
  #gate(service) {
    if (typeof this.serviceGate !== 'function') return undefined
    let allowed = false
    try {
      allowed = this.serviceGate({ service }) === true
    } catch (error) {
      this.#degrade('service-gate', error)
      return undefined
    }
    if (allowed === true) return undefined
    return { ok: false, reason: `the lifecycle window does not allow the ${service} service right now`, retryOn: 'next-session-run' }
  }

  // ── 技能：列表 / 读 / 晋升 / 归档 ──────────────────────────────

  /** 列出技能（`layer` 省略时列三层）。 @param {{ layer?: string }} [input] */
  listSkills(input = {}) {
    const store = this.#skillsStore()
    if (store === undefined) return { state: 'not-initialised', skills: [] }
    return { state: 'ok', skills: store.list(input) }
  }

  /** 读一份技能。 @param {{ layer: string, name: string }} input */
  readSkill(input) {
    const store = this.#skillsStore()
    if (store === undefined) return undefined
    return store.read(input)
  }

  /** 暂存 → 使用（旧版必归档）。 @param {{ name: string }} input */
  promoteSkill(input) {
    const store = this.#skillsStore()
    if (store === undefined) throw new MemoryError(ERR.INVALID_REQUEST, 'document workspace is not initialised yet')
    const result = store.promote({ name: input.name })
    this.#audit({ type: 'skill.promote', name: input.name, path: result.path, turn: 0 })
    return result
  }

  /** 归档一份技能（只移动，不改内容）。 @param {{ name: string, layer?: string }} input */
  archiveSkill(input) {
    const store = this.#skillsStore()
    if (store === undefined) throw new MemoryError(ERR.INVALID_REQUEST, 'document workspace is not initialised yet')
    const result = store.archive({ name: input.name, layer: input.layer })
    this.#audit({ type: 'skill.archive', name: input.name, path: result.path, turn: 0 })
    return result
  }

  // ── 技能的两条外部来源：检索与下载（规范 §9.2）──────────────

  /** @param {{ query: string }} input */
  async searchSkills(input) {
    const searchImpl = this.skillSearchImpl
    if (typeof searchImpl !== 'function') {
      throw new MemoryError(ERR.INVALID_REQUEST, 'no skill search backend is configured')
    }
    return searchSkills({ query: input.query, searchImpl })
  }

  /** @param {{ url: string, filename: string }} input */
  async stageSkillDownload(input) {
    const store = this.#skillsStore()
    if (store === undefined) throw new MemoryError(ERR.INVALID_REQUEST, 'document workspace is not initialised yet')
    const fetchImpl = this.fetchImpl
    if (typeof fetchImpl !== 'function') {
      throw new MemoryError(ERR.INVALID_REQUEST, 'no fetch backend is configured')
    }
    const result = await stageDownload({
      url: input.url,
      filename: input.filename,
      skillsRoot: join(this.docsRoot.root, 'skill'),
      fetchImpl,
    })
    this.#audit({ type: 'skill.stage', url: input.url, staged: result.ok, turn: 0 })
    return result
  }

  // ── 三个模型服务（需要 runner）────────────────────────────────

  /**
   * 生成**一轮摘要的文本**（不落盘）。
   *
   * ## 为什么叫 `summarizeTurnText` 而不是 `summarizeTurn`
   *
   * `summarizeTurn` 这个名字已经属于本类的另一个方法：它把摘要**写成记忆与文档**
   * （走 `summarizeTurnImpl`）。两个方法都叫 `summarizeTurn` 时，后定义的会静默
   * 覆盖前一个 —— 而这个文件里后定义的是旧的，于是新方法变成永不执行的死代码，
   * 且没有任何报错。
   *
   * 所以这里用 `...Text` 明确区分：**产出文本** vs **落盘**。
   *
   * @param {{ turn: number, transcript: string, previousHeadlines?: string[] }} input
   */
  async summarizeTurnText(input) {
    const blocked = this.#gate('summary')
    if (blocked !== undefined) return blocked
    return summarizeTurn({
      runner: this.services(),
      turn: input.turn,
      transcript: input.transcript,
      previousHeadlines: input.previousHeadlines ?? [],
    })
  }

  /** 从会话提炼技能候选（只进暂存）。 @param {{ transcript: string }} input */
  async curateSkills(input) {
    const blocked = this.#gate('skill-curate')
    if (blocked !== undefined) return blocked
    const runner = this.services()
    if (runner === undefined) return { ok: false, reason: 'no model runner is available', retryOn: null }
    const existingNames = (this.#skillsStore()?.list({}) ?? []).map((entry) => entry.name)
    return curateFromSession({ runner, transcript: input.transcript, existingNames })
  }

  /** 优化一份**现行**技能。 @param {{ name: string }} input */
  async optimizeSkill(input) {
    const blocked = this.#gate('skill-optimize')
    if (blocked !== undefined) return blocked
    const runner = this.services()
    if (runner === undefined) return { ok: false, reason: 'no model runner is available', retryOn: null }
    const store = this.#skillsStore()
    const current = store?.read({ layer: '使用', name: input.name })
    if (current === undefined) {
      return { ok: false, reason: `no active skill named ${JSON.stringify(input.name)}`, retryOn: null }
    }
    const candidates = store.list({ layer: '暂存' })
    return optimizeSkill({
      runner,
      current: { layer: '使用', name: input.name, summary: current.summary, body: current.body },
      candidates,
    })
  }

  /** 审核一次提交（四条确定性判据 + 可选模型）。 @param {{ text: string, grant?: object, context?: object }} input */
  async reviewChange(input) {
    const blocked = this.#gate('review')
    if (blocked !== undefined) return blocked
    return reviewSubmission({
      runner: this.services(),
      text: input.text,
      grant: input.grant,
      context: input.context,
    })
  }

  // ── .agent.md 的文档索引（规范 §10.2：必须自动维护）────────────

  /**
   * 重算 `.agent.md` 的文档索引并写回。`@returns {{ updated: boolean, docs: number, skeletonAdded?: boolean }}`
   *
   * ## 为什么要处理"没有锚点"的情形
   *
   * 索引模块（`docs/agent-index.js`）在找不到 `## 工作区内容介绍` 与 `## 内容简介`
   * 时会**拒绝插入**而不是猜位置 —— 那是对的，猜位置会破坏用户的文件结构。
   *
   * 但 `.agent.md` 可以由 `writeAgentInstructions` 写成一份**裸正文**（没有那两节）。
   * 此时服务层必须先补一个最小骨架再插入，并把 `skeletonAdded` 如实报出来 ——
   * 静默改结构比报错更糟，但"永远插不进去"也不行。
   */
  refreshAgentIndex() {
    this.open()
    const docs = this.docs.list().map((entry) => ({
      title: entry.title,
      path: entry.path,
      status: entry.status ?? 'active',
    }))
    const table = renderDocIndex({ docs })
    const current = readAgentSource(this.docsRoot.root)
    if (current === undefined) return { updated: false, docs: docs.length }

    let base = current
    let skeletonAdded = false
    let next
    try {
      next = replaceDocIndexSection({ text: base, indexTable: table })
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== ERR.INVALID_REQUEST) throw error
      // 补最小骨架：只加索引需要的两节，不动用户已有的正文。
      base = ['## 内容简介', '', '（无）', '', '## 工作区内容介绍', '', '（无）', '', current].join('\n')
      skeletonAdded = true
      next = replaceDocIndexSection({ text: base, indexTable: table })
    }

    if (next === current) return { updated: false, docs: docs.length }
    writeAgentSource({ docsRoot: this.docsRoot.root, content: next })
    this.#audit({ type: 'agent.index', docs: docs.length, skeletonAdded, turn: 0 })
    return { updated: true, docs: docs.length, ...(skeletonAdded ? { skeletonAdded: true } : {}) }
  }

  /**
   * 设置工作区指令（`.level-memory/.agent.md` 的内容）。
   *
   * ## 只管真身，不管注入
   *
   * 这里只把内容写到文档工作区；**注入由插件侧完成**（`memory-agent` 段，
   * 渲染成原生的 `<system-reminder>` 形态）。core 不认识 prompt 通道，
   * 也不该认识。
   *
   * ## 为什么不碰项目根的 `AGENTS.md`
   *
   * 那个文件属于用户。原生 `dsh-agent-instructions` 会加载它，我们不该：
   *
   * - 用我们的内容覆盖它（毁掉用户的指令）；
   * - 在它不存在时创建它（让用户以为插件在冒充他的配置）；
   * - 与它同名共存（两份内容抢一个文件）。
   *
   * 所以我们的指令只多一条注入，不影响用户原有那条。
   *
   * @param {object} input
   * @param {string} input.body 指令正文。
   * @returns {{ written: boolean, path: string }}
   */
  writeAgentInstructions(input) {
    this.open()
    this.#ensureDocsWorkspace()
    const body = String(input.body ?? '')
    if (body.trim().length === 0) {
      throw new MemoryError(ERR.INVALID_REQUEST, 'agent instructions must not be empty')
    }

    const result = writeAgentSource({ docsRoot: this.docsRoot.root, content: body })
    this.#audit({ type: 'agent.instructions', path: result.path, turn: 0 })
    return { written: true, path: result.path }
  }

  /**
   * 读工作区指令的真身（给插件的 `memory-agent` 段用）。
   *
   * **刻意不读**项目根的 `AGENTS.md`：那条路径由宿主原生加载，重复读会让
   * 同一份内容进两次上下文。
   *
   * @returns {string | undefined}
   */
  readAgentInstructions() {
    this.open()
    if (this.docsWorkspace === undefined) {
      // 还没写过文档：真身可能来自另一台机器/另一个进程，读一下也无妨。
      if (this.docsRootFrozen !== true) this.#freezeDocsRoot()
    }
    return readAgentSource(this.docsRoot.root)
  }

  /**
   * 增量修改一份文档。
   *
   * 只接受 `append` / `annotate` / `supersede` 三种操作——见 `docs/store`
   * 的说明：**结构上不可能删除内容**。
   *
   * @param {object} input
   * @param {string} input.doc_id
   * @param {'append' | 'annotate' | 'supersede'} input.operation
   * @param {object} input.payload
   * @param {string} [input.actor]
   * @returns {{ doc_id: string, version: number, operation: string }}
   */
  mutateDoc(input) {
    this.open()
    // 修改也要 ensure：文档可能来自另一个工作区（或手写进来的），
    // 而工作区目录还没初始化过。
    this.#ensureDocsWorkspace()
    const result = this.docs.mutate(input)
    this.#audit({
      type: 'doc.mutate',
      doc_id: result.doc_id,
      operation: result.operation,
      version: result.version,
      actor: input.actor ?? 'unknown',
      turn: 0,
    })
    // 文档变了，指向它的锚点状态可能变化。这里**不**去批量重算
    // （那是 O(记忆数) 的活），而是在读取时按需解析——见 `resolveSource`。
    return result
  }

  /**
   * 移动一份文档的逻辑地址，并原子地改完所有入边（`U-DOC-03`）。
   *
   * ## 只做"文档层"的部分
   *
   * store 会返回 `pendingMemoryUpdates`（受影响的地址）。**记忆侧的
   * `source_anchor` 不在这里改** —— 那需要重算并写回记忆记录，属于
   * `U-DOC-04` 的级联清单。把它挪到这里做，会让一次文档移动顺带改记忆库，
   * 失败面立刻扩大一个数量级。
   *
   * @param {{ doc_id: string, to: string, actor?: string }} input
   * @returns {{ doc_id: string, from: string, to: string, rewroteInbound: number, commit?: string, pendingMemoryUpdates: { doc_id: string, from: string, to: string }[], degraded?: string }}
   */
  moveDoc(input) {
    this.open()
    this.#ensureDocsWorkspace()
    const result = this.docs.move(input)
    this.#audit({
      type: 'doc.move',
      doc_id: result.doc_id,
      from: result.from,
      to: result.to,
      rewroteInbound: result.rewroteInbound,
      actor: input.actor ?? 'unknown',
      turn: 0,
    })
    return result
  }

  /**
   * 列出全部文档。
   *
   * @returns {{ doc_id: string, title: string, version: number, updated_at: string }[]}
   */
  listDocs() {
    this.open()
    return this.docs.list()
  }

  /**
   * 读一份文档的正文。
   *
   * 这是**主动路径**：模型需要细节时调用。被动注入只给索引卡片
   * （记忆的正文），不把整份文档塞进去。
   *
   * @param {string} docId
   * @returns {{ doc_id: string, title: string, version: number, body: string, passages: number } | undefined}
   */
  readDoc(docId) {
    this.open()
    const doc = this.docs.read(docId)
    if (doc === undefined) return undefined
    return {
      doc_id: doc.doc_id,
      title: doc.title,
      version: doc.version,
      body: doc.body,
      passages: doc.passages.length,
      /**
       * 形态标记：`shaped`（三部分）或 `legacy`（旧的扁平形态，待迁移）。
       *
       * 为什么不在这里回整文件 `text` 与完整 `shaped`：这个方法是**工具面**的，
       * 它返回的每个字节都会进模型上下文。整文件与正文是重复的，而摘要/历史
       * 这类字段该由专门的工具按需取。需要全量的内部调用方直接用
       * `service.docs.read(docId)`（那里有 `text` 与 `shaped`）。
       */
      shape: doc.shape,
    }
  }

  /**
   * 按记忆的来源位点读它指向的那一段（含状态）。
   *
   * 返回 `state` 是刻意的：
   *
   * | 状态 | 含义 | 调用方该怎么做 |
   * |---|---|---|
   * | `exact` | 段落没有变化 | 可以直接引用 |
   * | `drifted` | 章节还在但内容变了 | 引用时**必须**说明可能已过期 |
   * | `missing` | 找不到 | 只能给出记忆本身的内容 |
   *
   * **`drifted` 不能当成 `exact`**——那会让"引用已过期"静默消失。
   *
   * @param {string} memoryId
   * @returns {{ state: 'exact' | 'drifted' | 'missing', doc_id: string, title?: string, passage?: { path: string[], text: string, line: number }, memory_id: string } | undefined}
   */
  resolveSource(memoryId) {
    this.open()
    const record = this.#findById(memoryId)
    if (record === undefined) return undefined
    const docId = String(record.source_doc ?? '')
    if (docId.length === 0) return undefined

    // 锚点在 frontmatter 里是**扁平化的字符串**，这里解回对象。
    const anchor = typeof record.source_anchor === 'string'
      ? parseAnchor(record.source_anchor)
      : /** @type {Record<string, any>} */ (record.source_anchor ?? {})
    const doc = this.docs.read(docId)
    if (doc === undefined) return { state: 'missing', doc_id: docId, memory_id: memoryId }

    if (anchor.hash === undefined || String(anchor.hash).length === 0) {
      // 有文档但没有锚点：整份文档就是来源，状态按"章节级"给 exact。
      return { state: 'exact', doc_id: docId, title: doc.title, memory_id: memoryId }
    }

    const resolved = this.docs.resolve({
      path: Array.isArray(anchor.path) ? anchor.path : [],
      hash: String(anchor.hash),
      ...(anchor.line === undefined ? {} : { line: Number(anchor.line) }),
      doc: docId,
    })
    return {
      state: resolved.state,
      doc_id: docId,
      title: doc.title,
      ...(resolved.passage === undefined ? {} : { passage: resolved.passage }),
      memory_id: memoryId,
    }
  }

  /**
   * 列出索引某份文档的全部记忆（记忆是文档的索引卡片）。
   *
   * @param {string} docId
   * @returns {{ memory_id: string, kind: string, body: string, facets: string[], anchor_state: string }[]}
   */
  memoriesForDoc(docId) {
    this.open()
    /** @type {{ memory_id: string, kind: string, body: string, facets: string[], anchor_state: string }[]} */
    const out = []
    let records
    try {
      records = this.store.scan().records
    } catch (error) {
      this.#degrade('memories-for-doc', error)
      return []
    }
    for (const record of records) {
      if (String(record.source_doc ?? '') !== docId) continue
      if (String(record.status ?? 'active') !== 'active') continue
      const resolved = this.resolveSource(String(record.memory_id))
      out.push({
        memory_id: String(record.memory_id),
        kind: String(record.kind ?? 'fact'),
        body: String(record.body ?? ''),
        facets: Array.isArray(record.facets) ? record.facets.map(String) : [],
        anchor_state: resolved?.state ?? 'missing',
      })
    }
    return out.sort((a, b) => (a.memory_id < b.memory_id ? -1 : 1))
  }

  // ══════════════════════════════════════════════════════════════════
  // 每轮摘要
  // ══════════════════════════════════════════════════════════════════

  /**
   * 生成一轮摘要并**双写**：记忆（可被检索）+ 时间线文档（有顺序）。
   *
   * ## 为什么要双写
   *
   * | 落点 | 用途 |
   * |---|---|
   * | 记忆（`kind: event` + `ns:digest`） | 被查询命中："上次我们讨论过什么" |
   * | 时间线文档（`doc_timeline`，一个摘要一个片段） | 按时间顺序通读 |
   *
   * 只存记忆会丢时间线；只存文档则无法被查询命中。
   *
   * ## 没有模型时
   *
   * 返回 `{ skipped: true, degraded: 'no-model' }`，**不写任何东西**。
   * 不写空摘要——那会在时间线里留下一堆"无内容"，比没有更糟。
   *
   * @param {object} input
   * @param {number} input.turn
   * @param {string} input.user 用户发言。
   * @param {string} input.assistant 助手发言。
   * @param {readonly string[]} [input.tools]
   * @param {string} [input.session] 会话 id（进记忆的 scope_key）。
   * @param {(prompt: string, options: { timeoutMs: number }) => Promise<string>} [input.complete]
   * @param {number} [input.timeoutMs]
   * @returns {Promise<{ summary: string, skipped: boolean, memory_id?: string, doc_id?: string, version?: number, degraded?: string }>}
   */
  async summarizeTurn(input) {
    // 这是"把摘要落盘"的那个方法（写记忆 + 时间线文档）。它同样受生命周期闸门约束：
    // 会话停了 5 分钟之后不该再发起模型调用（规范 §5.1）。
    const blocked = this.#gate('summary')
    if (blocked !== undefined) return { summary: '', skipped: true, degraded: blocked.reason }
    this.open()

    const result = await summarizeTurnImpl({
      turn: input.turn,
      user: input.user,
      assistant: input.assistant,
      ...(input.tools === undefined ? {} : { tools: input.tools }),
      ...(input.complete === undefined ? {} : { complete: input.complete }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    })

    if (result.skipped) {
      // 没有摘要不是"成功"：如实带回原因，由调用方决定要不要记降级。
      return { summary: '', skipped: true, ...(result.degraded === undefined ? {} : { degraded: result.degraded }) }
    }

    const when = this.now()

    // ① 时间线文档：先准备好，这样摘要记忆可以在**一次写入**里就带上来源。
    //
    // 早期是"先写记忆、再补关联"，那要二次写同一个文件，还要重建索引——
    // 绕，而且中间失败会留下一个没有来源的记忆。先备文档就没有这个问题。
    const timeline = this.#ensureTimeline()
    const entry = renderTimelineEntry({ turn: input.turn, summary: result.summary, when })

    // 追加到时间线（拿到它的版本，也确定这条摘要落在哪个片段）。
    const mutated = this.docs.mutate({
      doc_id: timeline.doc_id,
      operation: 'append',
      payload: { text: entry },
      actor: 'system',
    })

    // ② 记忆：让摘要能被查询命中。来源位点指向刚追加的那个片段。
    const written = this.write(
      {
        body: result.summary,
        kind: 'task_state',
        facets: [DIGEST_FACET],
        scope: input.session === undefined ? 'global' : 'session',
        ...(input.session === undefined ? {} : { scope_key: input.session }),
        source_doc: timeline.doc_id,
        source_anchor: { path: [], hash: hashPassage(entry), line: undefined },
        // 摘要是系统生成的，不该被闸门当成"用户随口说的话"来判。
        bypassGate: true,
      },
      { turn: input.turn, ...(input.session === undefined ? {} : { session: input.session }) },
    )

    return {
      summary: result.summary,
      skipped: false,
      ...(written.memory_id === undefined ? {} : { memory_id: written.memory_id }),
      doc_id: timeline.doc_id,
      version: mutated.version,
    }
  }

  /**
   * **级联注入**：查询 → 记忆 → 文档片段 → LLM 取舍。
   *
   * 这是设计里那条完整管线的实现。三段各司其职：
   *
   * | 段 | 做什么 | 成本 |
   * |---|---|---|
   * | ① 检索记忆 | 现有 lexical / fca / exact | 本地、免费、毫秒级 |
   * | ② 映射片段 | 命中记忆的 `source_anchor` → 片段，去重 | 本地、免费 |
   * | ③ LLM 取舍 | 看「片段 + 上下文」挑选与排序 | 一次模型调用 |
   *
   * 返回的 `passages` 已经是**可以注入的最终形态**：按顺序、在预算内。
   *
   * ## 与 `compile()` 的关系
   *
   * `compile()` 注入的是**记忆卡片**（一条条短句），它简单、稳定、
   * 缓存友好。`compileCascade()` 注入的是**文档片段**（几段话），
   * 信息量大但占用预算多。
   *
   * 两者都保留：卡片适合"提醒有这件事"，片段适合"给出这件事的细节"。
   *
   * @param {object} input
   * @param {string} input.query 这一轮的查询。
   * @param {readonly string[]} [input.context] 最近几轮（旧→新），交给模型判断相关性。
   * @param {number} [input.budgetTokens] 片段正文的预算。
   * @param {number} [input.k] 检索记忆的条数。
   * @param {readonly { scope: string, scope_key: string }[]} [input.scopes]
   * @param {boolean} [input.includeSensitive]
   * @param {number} [input.maxPassages]
   * @param {(prompt: string, options: { timeoutMs: number }) => Promise<string>} [input.complete]
   * @param {number} [input.timeoutMs]
   * @returns {Promise<{
   *   passages: { doc_id: string, title: string, path: string[], text: string, state: string, memory_ids: string[] }[],
   *   memories: { memory_id: string, rank: number }[],
   *   tokens: number,
   *   selected: boolean,
   *   channels: string[],
   *   degradations: string[],
   * }>}
   */
  async compileCascade(input) {
    this.open()

    /** @type {string[]} */
    const degradations = []

    // ── ① 检索记忆（本地、免费）──
    const recalled = this.recall({
      query: input.query,
      k: input.k ?? 12,
      ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
      ...(input.includeSensitive === undefined ? {} : { includeSensitive: input.includeSensitive }),
    })

    const memories = recalled.candidates.map((candidate, index) => ({
      memory_id: String(candidate.memory_id),
      rank: index + 1,
    }))

    // ── ② 映射到文档片段（本地、免费）──
    const passages = collectPassages({
      hits: memories,
      resolve: (memoryId) => this.resolveSource(memoryId),
    })

    if (passages.length === 0) {
      // 没有片段不是错误：可能是这些记忆都没有文档来源（独立记忆）。
      return {
        passages: [],
        memories,
        tokens: 0,
        selected: false,
        channels: recalled.channels,
        degradations,
      }
    }

    // ── ③ LLM 取舍（一次模型调用）──
    const selection = await selectPassages({
      query: input.query,
      ...(input.context === undefined ? {} : { context: input.context }),
      passages,
      ...(input.budgetTokens === undefined ? {} : { budgetTokens: input.budgetTokens }),
      ...(input.maxPassages === undefined ? {} : { maxPassages: input.maxPassages }),
      ...(input.complete === undefined ? {} : { complete: input.complete }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    })

    if (selection.degraded !== undefined) {
      degradations.push(selection.degraded)
      this.#degrade('cascade-select', new Error(selection.degraded))
    }

    return {
      passages: selection.passages,
      memories,
      tokens: selection.tokens,
      selected: selection.selected,
      channels: recalled.channels,
      degradations,
    }
  }

  /**
   * 取（或创建）时间线文档。
   *
   * @returns {{ doc_id: string }}
   */
  #ensureTimeline() {
    const existing = this.docs.list().find((doc) => doc.title === TIMELINE_TITLE)
    if (existing !== undefined) return { doc_id: existing.doc_id }
    const created = this.docs.create({
      title: TIMELINE_TITLE,
      body: '按时间顺序的每轮摘要。一个摘要一个片段。\n',
    })
    return { doc_id: created.doc_id }
  }

  /**
   * 读时间线文档里最近的若干条摘要。
   *
   * 这是"模型能看到更前面的摘要"的入口。
   *
   * @param {object} [options]
   * @param {number} [options.limit] 最多几条（从最新往回取）。
   * @returns {{ turn: number, summary: string, when: string }[]} 按时间升序。
   */
  recentDigests(options = {}) {
    this.open()
    const timeline = this.docs.list().find((doc) => doc.title === TIMELINE_TITLE)
    if (timeline === undefined) return []
    const doc = this.docs.read(timeline.doc_id)
    if (doc === undefined) return []

    /** @type {{ turn: number, summary: string, when: string }[]} */
    const digests = []
    for (const passage of doc.passages) {
      // 片段格式：`**第 N 轮** · 时间` 换行后接正文（单换行，同一段落）。
      const head = /^\*\*第 (\d+) 轮\*\*(?: · ([^\n]+))?\n([\s\S]*)$/u.exec(passage.text.trim())
      if (head === null) continue
      const summary = (head[3] ?? '').trim()
      if (summary.length === 0) continue
      digests.push({ turn: Number(head[1]), when: head[2] ?? '', summary })
    }
    digests.sort((a, b) => a.turn - b.turn)
    const limit = options.limit ?? digests.length
    return limit >= digests.length ? digests : digests.slice(digests.length - limit)
  }

  /**
   * 取分类引擎（惰性构建，索引变更后失效）。
   *
   * @returns {import('./classify/engine.js').ClassificationEngine | null}
   */
  #classifier() {
    if (this.classifier !== undefined) return this.classifier

    try {
      const observations = []
      // 从内容层扫一遍拿 facets——这是重建路径，不依赖索引里的 concept_id
      // （索引可丢，分类也必须能从 markdown 恢复）。
      const scanned = this.store.scan()
      for (const record of scanned.records) {
        const facets = Array.isArray(record.facets) ? record.facets : []
        if (facets.length === 0) continue
        observations.push({ memory_id: String(record.memory_id), facets: facets.map(String) })
      }
      this.classifier = ClassificationEngine.build(observations)
      return this.classifier
    } catch (error) {
      // 分类起不来只是少一个通道，不代表检索不可用。
      this.#degrade('classifier-build', error)
      this.classifier = null
      return null
    }
  }

  /**
   * 编译注入计划。
   *
   * @param {object} request
   * @param {string} [request.query]
   * @param {string[]} [request.conceptIds]
   * @param {number} request.budget
   * @param {import('./contract/types.js').CapacityBits} request.capacity
   * @param {{ scope: string, scope_key: string }[]} [request.scopes]
   * @param {string} [request.injectionId]
   * @returns {import('./contract/types.js').InjectionPlan}
   */
  compile(request) {
    this.open()
    const recalled = this.recall({
      ...(request.query === undefined ? {} : { query: request.query }),
      ...(request.conceptIds === undefined ? {} : { conceptIds: request.conceptIds }),
      ...(request.scopes === undefined ? {} : { scopes: request.scopes }),
      k: request.k ?? 12,
    })

    const plan = compileInjectionPlan({
      candidates: recalled.candidates.map((candidate) => ({
        memory_id: candidate.memory_id,
        candidate,
        transient: false,
      })),
      budget: request.budget,
      capacity: request.capacity,
      ...(request.injectionId === undefined ? {} : { injectionId: request.injectionId }),
      ...(request.preambleText === undefined ? {} : { preambleText: request.preambleText }),
    })

    // 审计：记下这一轮模型看到了哪些记忆（只存引用，不存正文）。
    //
    // `payloadText` 是**实际交付的那段文字**（各段 content 按顺序拼起来）。
    // 只用于算指纹，不落库 —— 正文仍在 markdown，审计里存哈希就够。
    const payloadText = plan.segments.map((segment) => segment.content).join('\n\n')
    try {
      this.index.recordInjection({
        injection_id: plan.injection_id,
        turn: request.turn ?? 0,
        session: request.session ?? '',
        tokens: plan.tokens,
        refs: plan.segments.flatMap((segment) => segment.items),
        // 归因指纹（R-ATTR-01 的可行部分）。
        //
        // 审计原来只存 `memory_id@version` —— 能回答"注入了哪几条"，
        // 回答不了"那段文字到底是什么"。于是「审计说注入了、模型说没看到」
        // 这类争议没有可比对的目标。
        //
        // 现在记下**实际追加内容**的哈希与字节数，加上每段的指纹。事后能问：
        // "模型引用的那段话，哈希对得上任何一次注入吗？"对不上就是它编的。
        //
        // 这**不是**完整的归因：真正的归因要求"宿主装配之后的最终 prompt"
        // 与"我们准备的那段"逐字节相等（R-ATTR-01 未做的那一半）。差别在于
        // 宿主可能改写、截断、或根本没采纳。这里只能证明"我们交付了什么"，
        // 不能证明"模型收到了什么"。
        payloadHash: hashSegment(payloadText),
        payloadBytes: byteLength(payloadText),
        payloadSegments: plan.segments.map((segment) => ({
          id: segment.id,
          hash: segment.hash,
          tokens: segment.tokens,
          items: segment.items.length,
        })),
      })
    } catch (error) {
      this.#degrade('injection-audit', error)
    }

    return plan
  }

  /**
   * 从内容层全量重建索引。
   *
   * 这是 K1 的兑现：**删掉索引文件，记忆一条不少地回来**。
   *
   * @returns {{ rebuilt: number, errors: { path: string, message: string }[], scanned: number }}
   */
  rebuild() {
    this.open()
    const scanned = this.store.scan()
    this.index.clear()
    for (const record of scanned.records) {
      try {
        this.index.upsert(record, 0)
      } catch (error) {
        scanned.errors.push({
          path: String(record.memory_id),
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { rebuilt: scanned.records.length - scanned.errors.length, errors: scanned.errors, scanned: scanned.scanned }
  }

  /**
   * 统计（给 `memory_stats` 用）。
   * @returns {Record<string, unknown>}
   */
  stats() {
    this.open()
    const indexStats = this.index.stats()
    return {
      storage: { state: this.opened ? 'ok' : 'unavailable', home: this.home, index: indexStats },
      gate: { ...this.gateCounts },
      extraction: this.lastExtraction ?? { code: EXTRACTION_CODES.NO_NEW_CONTENT },
      turnsSinceWrite: this.turnsSinceWrite,
      degradations: [...this.degradations],
      /**
       * 观察期候选的现状。
       *
       * `deferExpired` 是累计值（只增），`total` 是当前值 ——
       * 只看 `total` 会以为观察期在正常工作，而它可能一直在烂。
       */
      candidates: {
        total: this.index.candidateStats().total,
        deferExpired: this.deferExpired,
      },
      /** 被丢弃的非法 facet（最多最近 32 条，`facets` 只留计数便于读数）。 */
      invalidFacets: {
        dropped: this.invalidFacets.length,
        recent: this.invalidFacets.slice(-5).map((entry) => ({ atom: entry.atom, turn: entry.turn })),
      },
      /**
       * 作用域键的别名化状态（P1-6）。
       *
       * **这个字段存在的理由与 `tokenEstimate` 一样：读数不许含糊。**
       * 用户需要知道：工作区路径是明文落盘还是别名落盘；密钥是不是
       * 新生成的（那意味着旧记忆查不到了），还是从一开始就在。
       */
      scopeKey: this.#scopeKeyDescription(),
      /**
       * 文档层放在哪，以及**为什么**在那（见 `docs/workspace.js`）。
       *
       * `source` 的三个值不是装饰：
       *
       * | 值 | 含义 | 用户该做什么 |
       * |---|---|---|
       * | `workspace` | 在工作区里（预期状态） | 什么都不用做 |
       * | `explicit` | 被显式指定了 `docsRoot` | 确认这个路径是你想要的 |
       * | `home-fallback` | **没有工作区**，退回了 `$DSH_HOME` | 文档不在项目里，换工作区后查不到 |
       *
       * 不报 `source` 的话，"文档怎么不在项目里"这个问题没有答案。
       */
      docsRoot: {
        // 未定型时**按当前工作区现算**，而不是回显构造时的旧值。
        //
        // 理由：`memory_stats` 的职责是回答"现在文档会在哪"。若它回显一个
        // 构造时刻的 `home-fallback`，而工作区随后就到齐了，用户会被一个
        // 已经过期的读数误导。
        ...(this.docsRootFrozen === true
          ? { root: this.docsRoot.root, source: this.docsRoot.source }
          : (() => {
              const live = resolveDocsRoot({
                explicitRoot: this.explicitDocsRoot,
                workspace: this.workspaceSource,
                home: this.home,
              })
              return { root: live.root, source: live.source }
            })()),
        ...(this.docsWorkspace === undefined
          ? { state: 'not-initialised' }
          : {
              state: 'ok',
              /**
               * 忽略规则的状态（**只读检测**，我们不写用户的 git 配置）。
               *
               * | 值 | 含义 | 用户该做什么 |
               * |---|---|---|
               * | `ignored` | 规则已在 `.gitignore` 或 `info/exclude` 里 | 无 |
               * | `not-ignored` | 是仓库但还没加 | **自己加一行**（README 写了加哪） |
               * | `no-git-repo` | 这里不是仓库 | 无 |
               */
              ignore: this.docsWorkspace.ignore,
              readmeWritten: this.docsWorkspace.readmeWritten,
            }),
      },
      /**
       * 技能三层的库存（规范 §6）。
       *
       * `not-initialised` 与"空库"必须分开：前者是文档根还没定型，后者是真的没有技能。
       * 合成一个 `count: 0` 会让用户以为"工作区里一个技能都没有"。
       */
      skills: (() => {
        const store = this.#skillsStore()
        if (store === undefined) return { state: 'not-initialised', layers: [] }
        return {
          state: 'ok',
          layers: ['使用', '暂存', '归档'].map((layer) => ({ layer, count: store.list({ layer }).length })),
        }
      })(),
      /**
       * 模型服务的运行状态（规范 §4）。
       *
       * 没有注入 `llm` 时如实报 `unavailable` —— 装作"有但跑不动"比报"没有"更难查。
       */
      services: (() => {
        const runner = this.services()
        if (runner === undefined) {
          return { state: 'unavailable', reason: 'no llm was injected by the frontend' }
        }
        return {
          state: 'ok',
          concurrency: this.serviceConcurrency,
          routes: Object.keys(this.serviceRoutes),
          ...runner.stats(),
        }
      })(),
      /**
       * 文档层的形态与 git 状态。
       *
       * | 字段 | 回答什么 |
       * |---|---|
       * | `shape` | 我们现在**写成什么形态**（三部分）。旧文档仍可读，由 `legacy` 计数反映 |
       * | `git.state` | `ok` / `absent`（目录还不是仓库，下次写入会自动 init）/ `unavailable`（没有 git） |
       * | `git.head` | 当前 HEAD 的 sha（没有提交时为空串） |
       * | `git.lastCommit` | 最近一次提交结果 —— `committed: false` 且带 `reason` 时说明历史没推进 |
       *
       * 这一段存在的理由和 `docsRoot` 一样：**git 失败必须可见**。
       * 它同时是 §I6（不静默降级）在文档层的落点。
       */
      docs: this.#docsDescription(),
    }
  }

  /**
   * 描述文档层的形态与 git 状态（`memory_stats.docs`）。
   *
   * 任何一步出错都**不抛**：stats 是诊断工具，它自己崩掉会把用户仅有的
   * 观察手段也一起弄没了。取不到的字段就报 `unknown`。
   *
   * @returns {Record<string, unknown>}
   * @private
   */
  #docsDescription() {
    try {
      const status = this.docs.gitStatus()
      const head = this.docs.repo?.head?.()
      return {
        shape: 'shaped',
        git: {
          state: String(status.repo?.state ?? 'unknown'),
          ...(status.repo?.reason === undefined ? {} : { reason: status.repo.reason }),
          head: typeof head === 'string' ? head : '',
          lastCommit: status.lastCommit ?? undefined,
          ...(status.lastDegrade === undefined ? {} : { lastDegrade: status.lastDegrade }),
        },
      }
    } catch (error) {
      return { shape: 'unknown', git: { state: 'unknown', reason: error instanceof Error ? error.message : String(error) } }
    }
  }

  /**
   * 描述作用域键的别名化状态 —— 会**触发**密钥的惰性初始化。
   *
   * 为什么故意在这里触发：`memory_stats` 是用户唯一能看见这件事的地方。
   * 如果它只读缓存，那么"密钥是新生成的"要等到第一次写入才暴露 ——
   * 而那时用户已经在困惑"为什么搜不到旧记忆"了。
   *
   * @returns {Record<string, unknown>}
   * @private
   */
  #scopeKeyDescription() {
    return this.scopeAlias.describe()
  }

  /**
   * 读一条记忆（含正文）。
   *
   * @param {string} memoryId
   * @returns {{ memory_id: string, version: number, body: string, kind: string, status: string, facets: string[] } | undefined}
   */
  get(memoryId) {
    this.open()
    const loaded = this.store.read(memoryId)
    if (loaded === undefined) return undefined
    const front = loaded.frontmatter
    return {
      memory_id: String(front.memory_id),
      version: Number(front.version),
      body: loaded.body,
      kind: String(front.kind),
      status: String(front.status),
      facets: /** @type {string[]} */ (front.facets ?? []),
      /**
       * 时间维度（U-P2-08）。三者语义不同，**不可互相替代**：
       *
       * | 字段 | 回答 | 缺省 |
       * |---|---|---|
       * | `valid_from` | 这条事实从什么时候开始为真 | 缺字段 = 未声明 |
       * | `valid_until` | 到什么时候不再为真 | 缺字段 = 未声明（不是"永久有效"） |
       * | `believed_at` | **我们**什么时候知道它 | 写入时刻 |
       *
       * 「未声明」与「永久有效」是两件事：前者是我们不知道，后者是事实本身
       * 没有终点。所以缺省用**字段不存在**表示，不用 `null` 混过去。
       */
      ...(front.valid_from === undefined ? {} : { valid_from: String(front.valid_from) }),
      ...(front.valid_until === undefined ? {} : { valid_until: String(front.valid_until) }),
      ...(front.believed_at === undefined ? {} : { believed_at: String(front.believed_at) }),
    }
  }

  /**
   * 忘掉一条记忆（墓碑化）。
   *
   * ## B7 语义：检索不到，不是物理删除
   *
   * 正文文件保留（含全部历史版本），只把状态改成 `tombstoned` 并从索引移除。
   * 所以"忘掉"之后它不可召回、不可注入，但文件还在，`get()` 按 id 仍能读出
   * 正文（这一点是刻意的，见 PHILOSOPHY「明确不做的事」）。
   *
   * ## 为什么必须同时改 frontmatter 与索引
   *
   * 早先 MCP 的 `memory_forget` 只做 `index.remove()` —— 索引行没了，而
   * markdown 的 frontmatter 仍写着 `status: active`。
   *
   * 后果很具体：**任何"从 markdown 重建索引"的动作都会把它复活**。
   * 而"存储真相是 markdown"正是本项目的设计前提，所以重建不是假想路径。
   *
   * 修法：先写一版新的 frontmatter（`status: tombstoned`，版本 +1），
   * 再删索引行。顺序反了的话，中途失败会得到"索引没了但状态还是 active"
   * —— 正好是上面那个 bug 的形态。
   *
   * @param {string} memoryId
   * @param {{ reason?: string }} [options]
   * @returns {{ forgotten: boolean, memory_id: string, version?: number, reason?: string }}
   */
  forget(memoryId, options = {}) {
    this.open()
    const id = String(memoryId ?? '')
    const loaded = this.store.read(id)
    if (loaded === undefined) {
      return { forgotten: false, memory_id: id, reason: 'no such memory' }
    }

    const current = Number(loaded.frontmatter.version)
    if (loaded.frontmatter.status === 'tombstoned') {
      return { forgotten: true, memory_id: id, version: current, reason: 'already tombstoned' }
    }

    const nextVersion = current + 1
    const record = {
      ...loaded.frontmatter,
      version: nextVersion,
      status: 'tombstoned',
      updated_at: this.now(),
      forgotten_reason: String(options.reason ?? ''),
    }
    // ① 先把状态落进 markdown（存储真相）。
    //
    // `#persist` 自己会写内容层 + 索引 + 事件日志，所以这里**只调它**，
    // 不再单独 `store.write` —— 早先我两个都调了，`#persist` 拿到的是
    // 不含 `body` 的 frontmatter，于是正文被空字符串覆盖（测试当场抓住）。
    this.#persist({ ...record, body: loaded.body }, { turn: 0, eventType: 'memory.forget' })

    // ② 再删索引行：确保它从检索与注入里彻底消失，不依赖状态过滤。
    this.index.remove(id)

    return { forgotten: true, memory_id: id, version: nextVersion }
  }

  /**
   * 校验一组 facet（U-ERR-01 的严格入口）。
   *
   * ## 与写入路径的分工
   *
   * | 场景 | 行为 | 理由 |
   * |---|---|---|
   * | `write()` 内部 | **丢弃**坏 facet，记忆照常写入 | 不能因为一个拼错的 facet 丢掉整条记忆 |
   * | `validateFacets(..., { strict: true })` | **抛 `INVALID_ATOM`** | 入口（工具调用）要立刻告诉模型哪几个写错了，它才能改 |
   *
   * 两者共用同一份判断（`partitionFacets` → `parseAtom`），所以不会分叉。
   *
   * @param {readonly string[]} facets
   * @param {{ strict?: boolean }} [options]
   * @returns {{ valid: string[], invalid: { atom: string, reason: string }[] }}
   * @throws {MemoryError} `strict: true` 且有不合法项时，`code` = `ERR.INVALID_ATOM`
   */
  validateFacets(facets, options = {}) {
    const result = partitionFacets(Array.isArray(facets) ? facets.map(String) : [])
    if (options.strict === true && result.invalid.length > 0) {
      const listed = result.invalid.map((entry) => `${JSON.stringify(entry.atom)} (${entry.reason})`).join('; ')
      throw new MemoryError(
        ERR.INVALID_ATOM,
        `invalid facet atom(s): ${listed}`,
        { atoms: result.invalid.map((entry) => entry.atom) },
      )
    }
    return result
  }

  /**
   * 清理已过期的观察期候选，并给每一条写下场审计。
   *
   * ## 为什么要审计，而不只是删
   *
   * 观察期候选是"模型说了一件事，但我们不确定，先观察两轮"。它过期意味着
   * **这条内容被永久丢弃了**。如果只是 DELETE，事后完全查不到发生过这件事：
   *
   * - 用户问"我明明说过 X" → 无从回答
   * - 调闸门阈值时 → 不知道有多少内容卡在观察期烂掉了
   *
   * 所以每一条都要落 `gate-drop-defer-expired` 审计，带内容摘要与观察了多久。
   *
   * @param {number} turn 当前轮次。
   * @returns {{ purged: number, expired: { memory_id: string, body: string }[] }}
   */
  #sweepCandidates(turn) {
    /** @type {{ memory_id: string, body: string }[]} */
    const expired = []
    try {
      for (const row of this.index.expiredCandidates(turn)) {
        expired.push({ memory_id: String(row.memory_id), body: String(row.body) })
        this.#audit({
          at: this.now(),
          event: 'write.gate',
          action: 'drop',
          code: GATE_CODES.DROPPED_DEFER_EXPIRED,
          reason: `observation window expired after ${Number(row.expires_turn) - Number(row.first_turn)} turns with ${Number(row.sightings)} sighting(s)`,
          candidate_id: String(row.memory_id),
          kind: String(row.kind),
          turn,
          sightings: Number(row.sightings),
          first_turn: Number(row.first_turn),
          expires_turn: Number(row.expires_turn),
          // 内容摘要而不是全文：审计要能认出是哪条，但不必留完整副本
          // （正文本来就只在 markdown；候选从未落盘过）。
          excerpt: String(row.body).slice(0, 120),
        })
      }
      const purged = this.index.purgeExpiredCandidates(turn)
      if (purged > 0) this.deferExpired += purged
      return { purged, expired }
    } catch (error) {
      // 清理失败不该让写入失败 —— 但必须留下痕迹，否则"候选永不清理"
      // 会重新变成一个静默缺陷。
      this.#degrade('candidate-sweep', error)
      return { purged: 0, expired }
    }
  }

  /**
   * 取一个概念（FCA 的外延）。
   *
   * ## 两种 id 形态都接受
   *
   * 概念有两个"名字"，指的是同一个东西：
   *
   * | 形态 | 例 | 从哪来 |
   * |---|---|---|
   * | **哈希 id** | `c_9f2a1b3c4d5e6f70` | `write()` 的返回、`recall()` 的结果 |
   * | **原子列表** | `domain:build,tool:pnpm` | 模型自然会说出的形式 |
   *
   * 早先只认哈希 —— 于是 `memory_lattice` 的 `concept` 参数（文档写的是
   * "Concept id"）在模型传人话形式时**永远查不到**。那是"文档说的形态"与
   * "实现认的形态"不一致，属于最难查的一类。
   *
   * 现在两种都收：形如 `c_<16hex>` 就当哈希，否则按原子列表解析后现算哈希。
   *
   * ## 为什么这个方法是**抛错**而不是返回 undefined
   *
   * 与 `get(memoryId)` 的区别不在实现，在**语义**：
   *
   * | 调用 | 查不到时 | 为什么 |
   * |---|---|---|
   * | `get(memoryId)` | 返回 `undefined` | id 是系统生成的，查不到就是没有 —— 调用方自己判断 |
   * | `getConcept(...)` | **抛 `CONCEPT_NOT_FOUND`** | 概念是调用方**点名**的；点名了不存在的概念是调用方的错，不是"空结果" |
   *
   * 这个区分有实际后果：模型传错概念名时它要看到"没有这个概念"，
   * 而不是一个空列表 —— 那会让它以为"这个概念没有记忆"。
   *
   * ## 分类器不可用时
   *
   * `#classifier()` 可能返回 `null`（构建失败，已进 `degradations`）。那时
   * **不是**"这个概念不存在" —— 是"连格都没有"。所以 `details.reason` 标成
   * `classifier-unavailable`，与 `unknown-concept` 分开。
   *
   * @param {string} conceptIdOrAtoms 哈希 id（`c_...`）或逗号分隔的原子列表。
   * @returns {{ id: string, label: string | null, intent: number, parents: string[], children: string[], memories: string[] }}
   * @throws {MemoryError} `code` = `ERR.CONCEPT_NOT_FOUND`
   */
  getConcept(conceptIdOrAtoms) {
    this.open()
    const raw = String(conceptIdOrAtoms ?? '').trim()
    if (raw.length === 0) {
      throw new MemoryError(ERR.CONCEPT_NOT_FOUND, 'a concept id or an atom list is required', {
        concept_id: raw,
        reason: 'empty-input',
      })
    }

    const classifier = this.#classifier()
    if (classifier === null) {
      throw new MemoryError(
        ERR.CONCEPT_NOT_FOUND,
        'no concept can be resolved because the classifier is unavailable (see memory_stats.degradations)',
        { concept_id: raw, reason: 'classifier-unavailable' },
      )
    }

    // 形态判定：哈希形状直接查，否则按原子列表现算。
    let id = raw
    if (!/^c_[0-9a-f]{16}$/.test(raw)) {
      const atoms = raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
      /** @type {string[]} */
      const normalized = []
      for (const atom of atoms) {
        try {
          normalized.push(parseAtom(atom).atom)
        } catch (error) {
          // 原子不合法。调用方问的是**概念**，所以把错误翻成"概念解析不了"，
          // 而不是把 `INVALID_ATOM` 抛出去 —— 那是"你给的原子写错了"，
          // 与"这个查询问的是什么"不是一回事。
          throw new MemoryError(
            ERR.CONCEPT_NOT_FOUND,
            `cannot resolve ${JSON.stringify(raw)} as a concept: ${error instanceof Error ? error.message : String(error)}`,
            { concept_id: raw, reason: 'invalid-atom' },
          )
        }
      }
      id = conceptIdOf(normalized)
    }

    const found = classifier.get(id)
    if (found === undefined) {
      throw new MemoryError(
        ERR.CONCEPT_NOT_FOUND,
        `no concept with id ${JSON.stringify(id)}; it may not have been observed yet`,
        { concept_id: id, requested: raw, reason: 'unknown-concept' },
      )
    }
    return {
      id: found.id,
      label: found.label ?? null,
      intent: Number(found.intent ?? 0),
      parents: classifier.parentsOf(found.id),
      children: classifier.childrenOf(found.id),
      memories: classifier.extent(found.id),
    }
  }

  // ══════════════════════════════════════════════════════════════
  // 内部
  // ══════════════════════════════════════════════════════════════

  /**
   * 按 id 找既有记录（显式更新用）。
   *
   * 与 `#findByContentHash` 的区别：后者是"按内容判重"，前者是
   * "调用方明确说要改哪一条"。更新必须走后者，否则改内容就丢了 id。
   *
   * @param {string} memoryId
   * @returns {Record<string, unknown> | undefined}
   */
  #findById(memoryId) {
    const row = this.index.get(memoryId)
    if (row === undefined) return undefined
    const loaded = this.store.read(memoryId)
    if (loaded === undefined) return undefined
    return { ...loaded.frontmatter, body: loaded.body, ...row }
  }

  /**
   * 按内容哈希找既有记录。
   *
   * 只在**同一作用域**内比较：不同会话里的同样内容应当各记各的。
   *
   * @param {string} contentHash
   * @param {import('./contract/types.js').WriteRequest} request
   * @returns {Record<string, unknown> | undefined}
   */
  #findByContentHash(contentHash, request) {
    // 直接按内容哈希查索引 —— **不再**用「内容派生的 id」当查询键。
    //
    // 那个旧查法隐含一个假设：`memory_id === memoryIdFromContent(content_hash)`。
    // 只要这条等式一旦不成立（内容被改写、记录从别处迁入、将来的 `purge`
    // 重写了正文），同样的内容就会被当成新记忆再建一条 —— 去重静默失效。
    //
    // 作用域过滤交给索引查询：判重只在同一 `scope` + `scope_key` 内成立，
    // 不同会话里的同样内容应当各记各的。
    const row = this.index.findByContentHash(contentHash, {
      scope: request.scope,
      scope_key: request.scope_key,
    })
    if (row === undefined) return undefined

    // 索引行可能在、正文却读不出来（索引与内容不一致）。那时不能当成"已存在"：
    // 当成已存在会去 MERGE 一条读不出正文的记录，等于把这条内容吞掉。
    const loaded = this.store.read(String(row.memory_id))
    if (loaded === undefined) return undefined
    return { ...loaded.frontmatter, body: loaded.body, ...row }
  }

  /**
   * 造一条新记录。
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {string} contentHash
   * @param {number} turn
   * @returns {Record<string, unknown>}
   */
  #newRecord(request, contentHash, turn) {
    const facets = normalizeFacets(request.facets)
    return {
      // 更新场景下复用调用方指定的 id；否则按内容派生。
      //
      // 为什么需要这个：内容寻址让"同样的内容"自然落到同一行，但**更新**
      // 会改变内容，于是按内容派生就会得到一个**新 id**——那会把"修改一条
      // 记忆"变成"新增一条记忆"，旧的那条还留着，两条并存。
      // 显式指定 id 时，更新走 `#nextVersion`（同一 id、版本 +1）。
      memory_id: request.memory_id ?? memoryIdFromContent(contentHash),
      version: 1,
      content_hash: contentHash,
      kind: request.kind,
      status: 'active',
      facets,
      gaze: facets.length > 0 ? 'up' : 'none',
      ...(facets.length > 0 ? { concept_id: `c_${hashShort(facets.join('\u0000'))}` } : {}),
      ...(request.label === undefined ? {} : { label: request.label }),
      scope: request.scope ?? 'session',
      scope_key: request.scope_key ?? '',
      weight: 1,
      reinforce_count: 0,
      pin: request.pin === true,
      sensitive: request.sensitive === true,
      tags: normalizeFacets(request.tags),
      related: [],
      ...(request.source_session === undefined ? {} : { source_session: request.source_session }),
      created_turn: turn,
      created_at: this.now(),
      updated_at: this.now(),
      // 时间维度（U-P2-08）：`believed_at` 是**系统**的记账 —— 我们什么时候
      // 第一次确信这条事实。它写进 frontmatter（不只进索引列），因为 markdown
      // 是存储真相：只放索引的话，重建索引就丢了。
      believed_at: this.now(),
      body: request.body,
      // 形态档：调用方给了就用给的（LLM 修正后的档位），否则确定性初判。
      ...shapeOf(request),
      // 来源位点：指向文档层的某一段。缺省时这两个字段不出现（独立记忆）。
      ...sourceOf(request),
      // 时间维度（U-P2-08）：事实有效期由调用方声明，缺省就是不声明。
      // `believed_at` 不在这里给 —— 它由写入时刻决定（索引层在缺省时
      // 用 `updated_at` 填），因为「我们何时知道」是系统的事实，不是调用方
      // 可以自称的。
      ...(request.valid_from === undefined ? {} : { valid_from: request.valid_from }),
      ...(request.valid_until === undefined ? {} : { valid_until: request.valid_until }),
      // 指向这份文档的记忆（记忆是文档的索引卡片）。由 linkDocument 维护。
      indexes_doc: undefined,
    }
  }

  /**
   * 造既有记录的下一个版本。
   *
   * @param {Record<string, unknown>} existing
   * @param {import('./contract/types.js').WriteRequest} request
   * @param {string} contentHash
   * @param {number} turn
   * @returns {Record<string, unknown>}
   */
  #nextVersion(existing, request, contentHash, turn) {
    const facets = normalizeFacets(request.facets ?? /** @type {string[]} */ (existing.facets ?? []))
    return {
      ...existing,
      version: Number(existing.version ?? 1) + 1,
      content_hash: contentHash,
      facets,
      gaze: facets.length > 0 ? 'up' : 'none',
      concept_id: facets.length > 0 ? `c_${hashShort(facets.join('\u0000'))}` : undefined,
      created_turn: turn,
      updated_at: this.now(),
      body: request.body,
      // 正文变了，形态档必须重算——否则"把短句改成长文"之后注入预算还按短的算。
      ...shapeOf(request),
      // 来源位点跟着正文一起走（更新一条记忆时可能换了指向的位置）。
      ...sourceOf(request),
    }
  }

  /**
   * 落盘：内容 → 索引 → 日志。
   *
   * **只有内容层失败是硬失败**，理由见模块头。
   *
   * @param {Record<string, unknown>} record
   * @param {object} context
   * @param {number} context.turn
   * @param {string | undefined} context.session
   * @param {string} context.eventType
   * @param {string} [context.supersedeId]
   */
  #persist(record, context) {
    const memoryId = String(record.memory_id)

    // ③ 内容层：硬失败。
    try {
      this.store.write(record)
    } catch (error) {
      throw new MemoryError(
        ERR.STORAGE_UNAVAILABLE,
        `cannot write memory ${memoryId}: ${error instanceof Error ? error.message : String(error)}`,
        { memory_id: memoryId },
      )
    }

    // ④ 索引：降级。
    try {
      this.index.upsert(record, 0)
      // 新版本时把旧版本标成 superseded，避免两条并存被同时召回。
      if (context.supersedeId !== undefined && Number(record.version) > 1) {
        const previous = this.index.get(context.supersedeId)
        if (previous !== undefined) {
          this.index.upsert({ ...previous, status: 'superseded' }, 0)
        }
      }
    } catch (error) {
      this.#degrade('index-upsert', error)
    }

    // ⑤ 事件日志：降级。
    if (typeof context.session === 'string' && context.session.length > 0) {
      try {
        const log = this.logs.forSession(context.session)
        log.append({
          seq: log.count() + 1,
          type: context.eventType,
          timestamp: this.now(),
          actor: 'memory-core',
          session: context.session,
          branch_ref: 'refs/heads/main',
          parent_seq: null,
          payload: {
            memory_id: memoryId,
            version: Number(record.version),
            kind: String(record.kind),
            content_hash: String(record.content_hash),
          },
        })
      } catch (error) {
        this.#degrade('log-append', error)
      }
    }
  }

  /**
   * 记一次降级（**不静默**：I6）。
   * @param {string} phase
   * @param {unknown} error
   */
  #degrade(phase, error) {
    const message = `${phase}: ${error instanceof Error ? error.message : String(error)}`
    this.degradations.push(message)
    // 只保留最近 50 条，避免长时间运行后无限增长。
    if (this.degradations.length > 50) this.degradations.shift()
    this.log('warn', `memory-core degraded (${message})`)
  }

  /**
   * 审计落点。
   *
   * P0 先写进服务内的环形缓冲；P1 接入哈希链。
   *
   * @param {Record<string, unknown>} record
   */
  #audit(record) {
    if (!Array.isArray(this.auditBuffer)) {
      /** @type {Record<string, unknown>[]} */
      this.auditBuffer = []
    }
    this.auditBuffer.push(record)
    if (this.auditBuffer.length > 500) this.auditBuffer.shift()
  }

  /**
   * 读审计缓冲（P0 的最小出口；P1 换成哈希链文件）。
   * @returns {Record<string, unknown>[]}
   */
  auditTail() {
    return Array.isArray(this.auditBuffer) ? [...this.auditBuffer] : []
  }
}

/**
 * 造记录的形态档字段。
 *
 * 调用方（LLM 修正路径）可以直接给出档位；否则用确定性初判。
 * 两者都存进记录，随 markdown 落盘，索引重建时可原样恢复。
 *
 * @param {{ body: string, length_tier?: string, structure_tier?: string, body_tokens?: number }} request
 * @returns {{ length_tier: string, structure_tier: string, body_tokens: number }}
 */
function shapeOf(request) {
  if (typeof request.length_tier === 'string' && typeof request.structure_tier === 'string') {
    return {
      length_tier: request.length_tier,
      structure_tier: request.structure_tier,
      body_tokens: typeof request.body_tokens === 'number' ? request.body_tokens : classifyShape(request.body).tokens,
    }
  }
  const shape = classifyShape(request.body)
  return { length_tier: shape.length, structure_tier: shape.structure, body_tokens: shape.tokens }
}

/**
 * 造记录的**来源位点**字段。
 *
 * 记忆是文档的索引卡片：它指向文档里的某一段。模型需要细节时按这个
 * 锚点去翻（被动注入只给卡片，主动路径才读书正文）。
 *
 * 没有来源是**合法状态**：独立记忆（"用户偏好简洁回答"这类）不属于
 * 任何文档。这时两个字段都不出现，而不是填 `null`——空值会让
 * "这条没有来源"与"来源丢了"难以区分。
 *
 * ## 锚点被**扁平化**成一行字符串
 *
 * frontmatter 是严格 YAML 子集，刻意不支持嵌套对象（那会让解析器
 * 变复杂，而复杂解析器的错误更难查）。所以锚点存成紧凑的单行格式：
 *
 * ```
 * 章节路径 › 子章节 ‖ 16位哈希 ‖ 行号
 * ```
 *
 * 用 `‖`（双竖线）与 `›`（单右书名号）作分隔符：它们在路径与标题里
 * 几乎不可能出现，避免转义问题。
 *
 * @param {{ source_doc?: string, source_anchor?: object }} request
 * @returns {Record<string, unknown>}
 */
function sourceOf(request) {
  if (typeof request.source_doc !== 'string' || request.source_doc.length === 0) return {}
  const anchor = request.source_anchor
  if (anchor === undefined || anchor === null) return { source_doc: request.source_doc }
  return {
    source_doc: request.source_doc,
    source_anchor: formatAnchor(/** @type {Record<string, any>} */ (anchor)),
  }
}

/**
 * 把锚点对象编码成 frontmatter 能存的一行。
 *
 * @param {{ path?: string[], hash?: string, line?: number }} anchor
 * @returns {string}
 */
export function formatAnchor(anchor) {
  const path = Array.isArray(anchor.path) ? anchor.path.map(String).join(' › ') : ''
  const hash = String(anchor.hash ?? '')
  const line = anchor.line === undefined ? '' : String(anchor.line)
  return `${path} ‖ ${hash} ‖ ${line}`
}

/**
 * 把 frontmatter 里的一行锚点解回对象。
 *
 * @param {string} value
 * @returns {{ doc?: string, path: string[], hash: string, line?: number }}
 */
export function parseAnchor(value) {
  const parts = String(value ?? '').split(' ‖ ')
  const path = parts[0] === undefined || parts[0].trim().length === 0 ? [] : parts[0].split(' › ').map((segment) => segment.trim())
  const hash = (parts[1] ?? '').trim()
  const lineText = (parts[2] ?? '').trim()
  return {
    path,
    hash,
    ...(lineText.length === 0 ? {} : { line: Number(lineText) }),
  }
}


/**
 * 内容哈希 —— 身份的一部分。
 *
 * 参与：正文、kind、facets（排序后）、scope、scope_key。
 * 不参与：concept_id（派生）、gaze（只是目光）、weight、status、时间戳。
 *
 * @param {import('./contract/types.js').WriteRequest} request
 * @returns {string}
 */
export function hashContent(request) {
  const payload = [
    request.kind,
    normalizeFacets(request.facets).join('\u0000'),
    request.scope ?? 'session',
    request.scope_key ?? '',
    request.body.trim(),
  ].join('\u0001')
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

/**
 * 内容哈希 → 记忆 id。
 *
 * 用**内容寻址**而不是随机 id：同样的内容在同一作用域里必然落到同一个 id，
 * 于是"重复写入"天然是更新而不是新增，不需要额外的去重索引。
 *
 * @param {string} contentHash
 * @returns {string}
 */
export function memoryIdFromContent(contentHash) {
  return `mem_${contentHash.slice(0, 26)}`
}

/**
 * 短哈希（给概念 id 用）。
 * @param {string} text
 * @returns {string}
 */
function hashShort(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * RRF 融合（服务层的本地实现，避免与编译器耦合）。
 *
 * 加权版本：每个通道按 `CHANNEL_WEIGHTS` 加权后相加，再归一。
 *
 * @param {Record<string, number>} ranks
 * @param {number} [k]
 * @param {number} [channelCount]
 * @returns {number}
 */
function fuse(ranks, k = rrfK(), channelCount = 4) {
  let score = 0
  for (const [channel, rank] of Object.entries(ranks)) {
    if (!Number.isFinite(rank) || rank < 1) continue
    const weight = channelWeight(channel)
    score += weight / (k + rank)
  }
  // 上界：全部通道都以权重 1 排在第一位。
  const upperBound = Math.max(1, channelCount) / (k + 1)
  return Math.min(1, Math.max(0, score / upperBound))
}

/**
 * 取通道权重。
 *
 * 允许用环境变量覆盖（`MC_WEIGHT_LEXICAL` / `MC_WEIGHT_FCA`），
 * 仅供 `eval/sweep.mjs` 做参数扫描；正常运行时读 `CHANNEL_WEIGHTS`。
 *
 * 为什么要留这个口子：调权重必须靠数据，而数据来自跑评测。
 * 没有覆盖机制就只能改源码再跑，那既慢又容易把临时试验值
 * 漏进提交。扫描脚本用完即弃，默认值始终以 `CHANNEL_WEIGHTS` 为准。
 *
 * @param {string} channel
 * @returns {number}
 */
function channelWeight(channel) {
  const envKey = `MC_WEIGHT_${channel.toUpperCase()}`
  const override = process.env[envKey]
  if (override !== undefined && override.length > 0) {
    const value = Number(override)
    if (Number.isFinite(value) && value >= 0) return value
  }
  return CHANNEL_WEIGHTS[channel] ?? 0.5
}

/**
 * 取 RRF 常数（同样允许扫描覆盖）。
 * @returns {number}
 */
function rrfK() {
  const override = process.env.MC_RRF_K
  if (override !== undefined && override.length > 0) {
    const value = Number(override)
    if (Number.isFinite(value) && value > 0) return value
  }
  return RRF_K
}