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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createLifecycle } from './lifecycle.js'

/**
 * 生命周期状态的持久层。
 *
 * 只存一个 `deadline`：到期时刻是唯一需要跨进程活下来的东西（V4 的直接对策：
 * 判据是"现在 vs 到期时刻"，不是"定时器有没有响"）。
 *
 * 读写失败**不得**抛错 —— 降级为"只看当前进程内的判断"，而不是让插件停摆。
 *
 * @param {string} dataDir
 * @returns {{ load: () => { deadline?: string } | undefined, save: (state: { deadline?: string }) => void }}
 */
function createLifecycleStore(dataDir) {
  const file = join(dataDir, 'lifecycle.json')
  return {
    load() {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        return parsed !== null && typeof parsed === 'object' ? parsed : undefined
      } catch {
        return undefined
      }
    },
    save(state) {
      try {
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(file, JSON.stringify(state), 'utf8')
      } catch {
        // 持久化失败只影响"重启后是否记得住到期时刻"，不该阻断任何事。
      }
    },
  }
}
import { ExtractionCode, FEATURE_NAMES } from '../contracts/index.js'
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
import { DEFAULT_DEFER_TTL_TURNS } from '../core/write-gate.js'
import { createTokenEstimator, getTokenEstimator, setTokenEstimator } from '../core/token-meter.js'
import { runInjection, slotSummary } from './injection.js'
import { BackfillScheduler } from './backfill.js'
import {
  ConsolidationState,
  buildConsolidationPrompt,
  parseConsolidationResult,
  shouldConsolidate,
} from './consolidation.js'
import { DigestState, buildSummaryPrompt, clipDigest, extractCompactionSummary } from './digest.js'
import { InvariantMonitor, captureEvidence } from './invariant-monitor.js'
import { OverflowState, estimateWindowTokens, performTransfer, planTransfer, shouldTransfer } from './overflow.js'
import {
  MAX_CANDIDATES,
  buildRerankPrompt,
  mergeScores,
  parseRerankResult,
  shouldRerank,
} from './llm-rerank.js'
import { RouteTracker } from './route.js'
import { withDeadline } from '../features/shared/math.js'
import { hasCompactionCheckpoint } from './compaction.js'
import { StateHolder, renderState } from './state.js'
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
    /**
     * 时钟。
     *
     * ## 为什么门面需要自己的 `now`
     *
     * 生命周期模块**强制**要求注入时钟（它拒绝默认真实时钟，否则"5 分钟窗口"
     * 在测试里无法确定性验证）。门面是它在插件侧的宿主，所以由门面提供。
     *
     * 契约：**返回 ISO 8601 字符串**（与 core 全项目一致）。
     * @type {() => string}
     */
    this.now = options.now ?? (() => new Date().toISOString())
    /** @type {ConfigManager} */
    this.config = new ConfigManager({ dataDir: options.dataDir, configPath: options.configPath })
    /**
     * Token 计量档位（P1-1）。
     *
     * 默认取**当前生效**的估计器（没有宿主 meter 时就是同密度 `host` 档）。
     * `apply()` 会调 `attachTokenMeter()` 覆盖它。
     *
     * 这里必须初始化：`describe()` 无条件读它，而测试会直接 `new Facade()`
     * 而不经过 `apply()` —— 不初始化会让 `describe()` 崩在 `undefined.describe()`。
     */
    this.tokenEstimator = getTokenEstimator()
    /** 收回上一个估计器的函数（热重载用）；`undefined` 表示没装过。 */
    /** @type {(() => void) | undefined} */
    this.detachTokenMeter = undefined
    /**
     * 召回超时的观测（P1-2）。
     *
     * `waitedOut`：worker 等到了截止，主动放弃（正常路径）。
     * `overran`：查询在截止之后才返回——**截止失效**，因为同步 sqlite 无法中断。
     */
    this.recallTimeouts = { count: 0, waitedOut: 0, overran: 0, lastTurn: null, last: undefined }
    /** @type {SqliteStore | null} */
    this.store = null
    /** @type {MemoryService | null} */
    this.memory = null
    /**
     * 后端偏好（配置里的 `memory.core`）。
     *
     * **这是派生值，不是缓存值**：每次读都从当前配置算。
     *
     * 早期的写法是在 `start()` 里快照一次，结果用户热改配置后（1 秒生效）
     * 这个字段仍是旧值，"改了开关不起作用"且没有任何提示——静默失效最难查。
     * 现在用 getter，热重载后立刻反映真实偏好。
     * @type {'legacy' | 'next'}
     */
    Object.defineProperty(this, 'backendPreference', {
      enumerable: true,
      get: () => {
        try {
          const memoryConfig = /** @type {Record<string, unknown>} */ (this.config.load().memory ?? {})
          return memoryConfig.core === 'next' ? 'next' : 'legacy'
        } catch {
          // 配置读不出来时按默认走，不让一个诊断字段把启动搞崩。
          return 'legacy'
        }
      },
    })
    /**
     * 实际在用的后端。`'legacy'` | `'next'` | `'none'`（都没起来）。
     * @type {'legacy' | 'next' | 'none'}
     */
    this.backend = 'none'
    /**
     * core 后端实例（`CoreBackedService`），未启用时是 `null`。
     * @type {any}
     */
    this.core = null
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
    /** @type {DigestState} S0 滚动摘要的状态（文本由 getter 渲染）。 */
    this.digestState = new DigestState()
    /** @type {StateHolder} S1 高频状态（文本由 getter 渲染）。 */
    this.stateHolder = new StateHolder()
    /** @type {Array<{ name: string, state: string, reason?: string }>} */
    this.startupWarnings = []

    /** @type {OverflowState} Z4 溢出状态。 */
    this.overflow = new OverflowState()
    /** @type {ConsolidationState} 记忆库整理状态。 */
    this.consolidation = new ConsolidationState()
    /** @type {BackfillScheduler} 向量补嵌调度。 */
    this.backfill = new BackfillScheduler()
    /** @type {InvariantMonitor} I1–I8 监视器。 */
    this.invariants = new InvariantMonitor()
    /** @type {Array<{ id: string, snapshotId: string }>} 本轮全部注入决策（I7 用）。 */
    this.turnDecisions = []
    /** @type {string[]} 本轮影响 prompt 字节的动作 id（I8 用）。 */
    this.turnActions = []
    /** @type {string[]} 本轮已审计的动作 id（I8 用）。 */
    this.turnAudited = []
    /** @type {{ name: string, description: string, parameters: unknown }[]} 工具集快照（I4 用）。 */
    this.toolsSnapshot = []
    /** @type {Array<{ seq: number, type: string, toolCalls?: number }>} surface 节点快照（I3 / Z4 用）。 */
    this.rNodes = []
    /** @type {Record<string, string>} 各贡献的渲染哈希（I1 用）。 */
    this.contributionHashes = {}
    /** @type {Array<{ content: string, status: string }>} 宿主 todo 投影（S1 用）。 */
    this.todos = []
    /**
     * 压缩检测的读数。
     *
     * `detectable` 说明**能不能**看出来（宿主有没有暴露 `surfaceNodes`），
     * `compacted` 说明**这次**看出来没有。两者必须分开 —— 否则"不能判断"
     * 会伪装成"没有压缩"，而这两件事该查的地方完全不同。
     * @type {{ detectable: boolean, compacted: boolean, nodes?: number }}
     */
    this.compactionProbe = { detectable: false, compacted: false }
    /** 累计发出过多少次压缩提醒（诊断用）。 */
    this.compactionNotices = 0
    /** 生命周期（惰性，见 `lifecycleGate`）。 */
    this.lifecycle = undefined

    /** 工作区指令的缓存（见 `agentInstructions` getter）。 */
    this.agentStamp = ''
    /** @type {string | undefined} */
    this.agentCache = undefined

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
    /**
     * 最近一次**真的写入了记忆**的抽取结果。
     *
     * 与 `lastExtraction` 分开的理由：实时提取成功后，轮末那次往往只看到
     * 助手回答而被闸门拦下，于是 `last` 显示 "gated"。用户刚看到记忆被写入，
     * 转头在 memory_stats 里却看到"没有信号"，会以为没工作。
     * @type {Record<string, unknown> | null}
     */
    this.lastStoredExtraction = null
    /**
     * 连续多少轮抽取没有落库。
     *
     * 单看 `lastExtraction` 只能知道"这一轮为什么没写成"，看不出"已经很多轮
     * 没在记东西了"。这个计数让后一种情况一眼可见。
     * @type {number}
     */
    this.turnsSinceWrite = 0
    /** @type {number} 累计注入条数。 */
    this.injectedTotal = 0
    /** @type {number} 上一轮观测到的 prompt 总量（Z4 估 R 窗口用）。 */
    this.lastPromptTokens = 0
    /** @type {any | null} 当前生效的向量索引（补嵌需要它）。 */
    this.activeVectorIndex = null
    /** @type {boolean} 实时提取的并发保护。 */
    this.extracting = false
    /** @type {Record<string, number>} 写入闸门四态的累计次数。 */
    this.writeDecisions = { ACCEPT: 0, MERGE: 0, DEFER: 0, DROP: 0, PURGE: 0 }
    /**
     * 闸门判定的**不确定度**累计（U-P2-05）。
     *
     * 与 `writeDecisions` 正交：后者回答"做了什么"，这里回答"有多确定"。
     * `unknown` 尤其重要 —— 它统计"在没有置信度输入的情况下按默认规则
     * 放行"的次数。这个数大，说明闸门实际上没在做判断，只是在走流程。
     * @type {Record<string, number>}
     */
    this.writeUncertainty = { certain: 0, probable: 0, unsure: 0, unknown: 0 }
    /** @type {Record<string, unknown> | null} 最近一次写入判定。 */
    this.lastWriteDecision = null
    /** @type {number} 超期清理掉的候选总数。 */
    this.purgedTotal = 0
    /** @type {Set<(change: Record<string, unknown>) => void>} 变更订阅者（服务缝消费者用）。 */
    this.changeListeners = new Set()
    /**
     * 服务缝的提供状态。
     *
     * `null` = 还没尝试；`{ provided: true }` = 已注册 `ctx.memory`；
     * `{ provided: false, reason }` = 宿主没有可用的 cordis Service。
     * @type {{ provided: boolean, reason?: string } | null}
     */
    this.seamStatus = null
  }

  /**
   * 订阅记忆变更。
   *
   * ## 为什么需要
   *
   * 服务缝（`ctx.memory`）的消费者不只是"查一次"，还可能想在记忆变化时
   * 更新自己的视图。没有变更通知，消费者只能轮询——既浪费又有延迟。
   *
   * ## 契约
   *
   * - 监听器**同步**调用，所以不能阻塞；抛错被吞掉（一个坏监听器不该影响
   *   记忆写入本身）
   * - 返回的释放函数幂等
   * - 变更事件形如 `{ type: 'write'|'consolidate'|'forget'|'purge', at, ... }`
   *
   *   注意事件类型字段叫 `type` 而不是 `kind`：记忆自己有一个 `kind`
   *   （fact/preference/…）。早期版本两处都用 `kind`，结果记忆的 kind 把
   *   事件类型覆盖掉了，监听器收到的是 `'fact'` 而不是 `'write'`。
   *
   * @param {(change: Record<string, unknown>) => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    if (typeof listener !== 'function') return () => {}
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /**
   * 广播一次变更。
   * @param {Record<string, unknown>} change
   */
  emitChange(change) {
    for (const listener of this.changeListeners) {
      try {
        listener(change)
      } catch {
        // 监听器异常不影响记忆写入。
      }
    }
  }

  /**
   * 记录一次写入闸门判定（遗忘日志）。
   *
   * ## 为什么四态全记
   *
   * 只记拒绝的话，事后无法回答"这条记忆是怎么进来的"。而"为什么没记住"
   * 与"为什么记住了"是同等重要的两个问题——前者是用户最常问的那个。
   *
   * ## 为什么进审计而不是另开文件
   *
   * 审计已经是 append-only 的双哈希链。另开一个 `_forgetting.jsonl` 会有
   * 两个问题：它的完整性没有链保护；排查时要同时看两个文件才能还原一条
   * 记忆的完整来路。
   *
   * @param {Record<string, unknown>} record
   */
  recordWriteDecision(record) {
    const decision = typeof record.decision === 'string' ? record.decision : 'UNKNOWN'
    this.writeDecisions[decision] = (this.writeDecisions[decision] ?? 0) + 1
    // 不确定度单独计数：它回答的是另一个问题（U-P2-05）。
    const uncertainty = /** @type {any} */ (record.uncertainty)
    if (typeof uncertainty === 'string' && uncertainty in this.writeUncertainty) {
      this.writeUncertainty[uncertainty] += 1
    }
    this.lastWriteDecision = record
    // DROP / DEFER 是"没记住"的证据，值得留；ACCEPT / MERGE 也留，因为
    // 它回答了"这条是从哪一轮、哪条路径进来的"。
    this.auditor?.append('forgetting', {
      turn: this.turn,
      decision,
      reason: record.reason,
      ...(record.addr === undefined ? {} : { addr: record.addr }),
      ...(record.kind === undefined ? {} : { kind: record.kind }),
      ...(record.extractor === undefined ? {} : { extractor: record.extractor }),
      ...(record.reinforceCount === undefined ? {} : { reinforceCount: record.reinforceCount }),
      ...(record.sightings === undefined ? {} : { sightings: record.sightings }),
    })
    // 变更通知：`ctx.memory` 的消费者据此更新视图。
    // `DROP` / `DEFER` 不改变库里的可见集合，所以不广播。
    if (decision === 'ACCEPT' || decision === 'MERGE') {
      this.emitChange({
        type: 'write',
        decision,
        at: this.turn,
        ...(record.addr === undefined ? {} : { addr: record.addr }),
        ...(record.kind === undefined ? {} : { kind: record.kind }),
      })
    }
  }

  /**
   * 清理超期未复现的候选。
   *
   * `DEFER` 的观察期必须有出口：复现则转正，超期则清理。两条路都要留审计，
   * 否则"我们曾经犹豫过的内容"就永久消失了——那本身就是有用的信息。
   *
   * ## 顺序很重要：先审计，后清理（U-P2-04）
   *
   * 原来的顺序是「先删、后审计」。审计写不进去时，内容已经没了且没有任何
   * 痕迹——而"我们曾经犹豫过什么"恰恰只能靠审计重建。
   *
   * 现在改成：
   *
   * 1. **预读**（只看不删）：`expiredDeferred()` 列出会删哪些
   * 2. **写审计**（`required: true`）：写不进去就抛错
   * 3. **真的删**：只有审计成功才走到这一步
   *
   * 代价是多一次 SELECT。换来的是"要么两者都发生，要么都不发生"。
   *
   * @param {number} [ttlTurns]
   * @returns {number} 清理条数。
   * @throws {AuditUnavailableError} 审计写不进去时 —— 此时**什么都没删**。
   */
  purgeDeferred(ttlTurns) {
    if (this.memory === null) return 0
    const ttl = typeof ttlTurns === 'number' ? ttlTurns : DEFAULT_DEFER_TTL_TURNS

    // ── ① 预读 ──
    let expired = []
    try {
      expired = this.memory.expiredDeferred(this.turn, ttl)
    } catch (error) {
      this.log('warn', 'dsh-level-memory could not inspect deferred candidates', error)
      return 0
    }
    if (expired.length === 0) return 0

    // ── ② 审计（required：不可逆操作必须留痕）──
    for (const entry of expired) {
      this.auditor?.append(
        'forgetting',
        {
          turn: this.turn,
          decision: 'PURGE',
          reason: `never recurred within ${ttl} turns; the observation window closed`,
          addr: entry.addr,
          kind: entry.kind,
          sightings: entry.sightings,
        },
        { required: true },
      )
    }

    // ── ③ 真的删 ──
    let purged = []
    try {
      purged = this.memory.purgeDeferred(this.turn, ttl)
    } catch (error) {
      this.log('warn', 'dsh-level-memory could not purge deferred candidates', error)
      return 0
    }

    this.purgedTotal += purged.length
    if (purged.length > 0) {
      this.writeDecisions.PURGE = (this.writeDecisions.PURGE ?? 0) + purged.length
      this.emitChange({ type: 'purge', at: this.turn, count: purged.length })
    }
    return purged.length
  }

  /**
   * 忘掉一条记忆（墓碑化）。
   *
   * ## 为什么这个操作要求审计可用（U-P2-04）
   *
   * `forget` 是**不可逆**的：正文文件还在，但它离开了检索与注入，模型再也
   * 想不起来。事后唯一能回答"当时为什么忘掉它"的东西就是这条审计。
   *
   * 所以审计写不进去时**拒绝执行**——抛 `AuditUnavailableError`，什么都不改。
   * 这跟注入路径的 fail-open 是两套判据，判据不是"重不重要"，
   * 而是「**出错后能不能重来**」。
   *
   * ## 为什么不物理删除
   *
   * 见 PHILOSOPHY「明确不做的事」：B7 的语义是"检索不到"，不是"不可恢复"。
   *
   * @param {string} addr 记忆地址。
   * @param {string} reason 为什么忘掉它。
   * @returns {{ forgotten: boolean, addr: string, reason: string }}
   * @throws {AuditUnavailableError} 审计写不进去时 —— 此时**什么都没改**。
   */
  forget(addr, reason) {
    if (this.memory === null) {
      return { forgotten: false, addr, reason: 'memory database is unavailable' }
    }
    const target = String(addr ?? '')

    // ① 审计先行：写不进去就不许改。
    this.auditor?.append(
      'forgetting',
      {
        turn: this.turn,
        decision: 'FORGET',
        reason: String(reason ?? ''),
        addr: target,
      },
      { required: true },
    )

    // ② 墓碑化：正文保留，索引行移除。
    // 后端 `forget` 收的是 `ForgetTarget`（`{ addr }` 或 `{ kind, scope, scopeKey }`）
    // 而不是裸地址字符串 —— 前者能忘一条，后者能忘一整类。
    const result = this.memory.forget({ addr: target })
    const forgotten = result.forgotten > 0
    if (forgotten) this.emitChange({ type: 'forget', at: this.turn, addr: target })
    return { forgotten, addr: target, reason: String(reason ?? '') }
  }

  /**
   * S0 摘要的渲染结果（prompt 贡献读这个）。
   *
   * 用 getter 而不是普通字段：段预算可能随配置热更新变化，getter 保证了
   * 每次渲染都用**当前**预算裁剪，不需要在改配置时同步更新字段。
   *
   * @returns {string}
   */
  get digestText() {
    const maxTokens = /** @type {any} */ (this.config.current.injection)?.s0?.maxTokens ?? 4096
    return clipDigest(this.digestState.text, maxTokens)
  }

  /**
   * S1 状态的渲染结果（prompt 贡献读这个）。
   * @returns {string}
   */
  get stateText() {
    return this.stateHolder.text
  }

  /**
   * 记忆是否默认按会话隔离。
   *
   * 默认 `true`。这是刻意的默认：**两个不相关的会话不应该互相污染**。
   * 在项目 A 的会话里说"以后都用 pnpm"，不该让项目 B 的会话也收到这条指令。
   *
   * 关掉它（`memory.isolation: workspace`）才会让记忆跨会话共享。
   *
   * @returns {boolean}
   */
  get sessionIsolated() {
    const memoryConfig = /** @type {any} */ (this.config.current.memory ?? {})
    return memoryConfig.isolation !== 'workspace'
  }

  /**
   * 写入时用的作用域。
   *
   * 隔离开启时一律写进 `session` 作用域——即使 `KIND_POLICY` 说某种类型的
   * 默认作用域是 `global`。理由：隔离是**用户明确要的边界**，它优先于按
   * 类型推断的默认值。
   *
   * @returns {{ scope: 'session'|'workspace'|'global', scopeKey: string }}
   */
  writeScope() {
    if (this.sessionIsolated) {
      return { scope: 'session', scopeKey: this.sessionKey || 'default' }
    }
    return {
      scope: this.workspaceKey.length > 0 ? 'workspace' : 'global',
      scopeKey: this.workspaceKey,
    }
  }

  /**
   * 召回时用的作用域参数。
   *
   * 隔离开启时只查本会话，**不把 workspace / global 带进来**。只改写入侧
   * 是不够的：库里已经存在的全局记忆照样会被任何会话读到，"隔离"就成了
   * 一句空话。
   *
   * @returns {Record<string, unknown>}
   */
  recallScope() {
    if (this.sessionIsolated) {
      return {
        scope: 'session',
        scopeKey: this.sessionKey || 'default',
        sessionKey: this.sessionKey || 'default',
        includeWorkspace: false,
        includeGlobal: false,
      }
    }
    return {
      scope: 'session',
      scopeKey: this.sessionKey || 'default',
      sessionKey: this.sessionKey,
      workspaceKey: this.workspaceKey,
      includeWorkspace: true,
      includeGlobal: true,
    }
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

    // S1 必须先于注入刷新：它包含"本轮请求"，那是每轮都变的，而召回的相关度
    // 判断也要看它。
    this.refreshState()

    const budget = {
      maxTokensPerInjection: slotConfig.maxTokensPerInjection ?? 512,
      maxTokensTotal: slotConfig.maxTokensTotal ?? 2048,
      maxInjectionsPerTurn: slotConfig.maxInjectionsPerTurn ?? 3,
      minValueThreshold: slotConfig.minValueThreshold ?? 0.45,
    }

    // 本轮所有决策共用一个快照标识（I7 要求）。
    const snapshotId = this.newSnapshotId()
    const result = await runInjection({
      memory: this.memory,
      slot: this.slot,
      budget,
      query: {
        query: queryText,
        // 作用域由隔离策略决定：默认只查本会话，不把 workspace / global 带进来。
        ...this.recallScope(),
        k: /** @type {any} */ (this.config.current.recall)?.k ?? 8,
        timeoutMs: /** @type {any} */ (this.config.current.recall)?.timeoutMs ?? 3000,
      },
      turn: this.turn,
      snapshotId,
      audit: (kind, detail) => this.auditor?.append(kind, detail),
    })

    // I7 记账：本轮每一条决策都带着同一个 snapshotId。
    for (const decision of result.decisions ?? []) {
      this.turnDecisions.push({ snapshotId, candidateId: String(decision.id ?? '') })
    }
    // I8 记账：注入是本轮影响 prompt 字节的动作，且已由 runInjection 审计。
    if ((result.accepted ?? 0) > 0 || (result.decisions ?? []).length > 0) {
      this.turnActions.push(`injection:${this.turn}`)
      this.turnAudited.push(`injection:${this.turn}`)
    }

    this.injectedTotal += result.accepted
    this.lastInjection = { turn: this.turn, ...result }

    // ── 超时观测（P1-2）──
    //
    // 记下来是为了让 memory_stats 能**如实**说出「截止是建议性的」。
    // 不记的话，一旦库变大、查询变慢，截止形同虚设而读数永远正常。
    if (result.timeout !== undefined) {
      this.recallTimeouts.count += 1
      this.recallTimeouts.lastTurn = this.turn
      this.recallTimeouts.last = result.timeout
      if (result.timeout.outcome === 'overran') this.recallTimeouts.overran += 1
      else this.recallTimeouts.waitedOut += 1
    }
    return { ...result }
  }

  /**
   * 启动：读配置、开库、建审计。
   * @returns {void}
   */
  /**
   * 挂载统一后端（`memory.core = 'next'` 时由 index.js 在 start 之后调用）。
   *
   * ## 为什么是"之后"而不是"在 start 里"
   *
   * `start()` 是同步的，而 core 的动态解析是 `await import(...)`。
   * 把 start 改成异步会影响所有现有调用点（含 549 项测试），
   * 那正是"为了新功能改动稳定接口"的典型代价。所以拆成两步：
   * start 先按 legacy 起（保证插件立即可用），随后异步尝试挂 core，
   * 成功就切换、失败就保留 legacy 并记一条降级。
   *
   * ## 失败时绝不回滚成"没有后端"
   *
   * 即使 core 起来了、随后出错，也保留 legacy —— 理由是实测报告的教训：
   * 用户能接受"用的是旧后端"，不能接受"记忆功能整个消失且不提示"。
   *
   * @param {{ resolveCoreModule: () => Promise<any> }} loader 解析器（测试可注入）。
   * @returns {Promise<{ ok: boolean, backend: string, reason?: string }>}
   */
  /**
   * 告知门面"当前工作区变了"（第一条会话事件、或会话切换）。
   *
   * 两件事：
   * 1. 更新 `workspaceKey` —— 它是作用域键的原始值（core 会再别名化）；
   * 2. 转发给 core —— 文档层据此决定 `.level-memory` 落在哪。
   *
   * 为什么第 2 步要转发而不是让 core 自己读：core 不认识会话，
   * 它只能拿到字符串。
   *
   * @param {string} workspace 工作区绝对路径。
   * @returns {{ changed: boolean, docs?: { applied: boolean, root: string, source: string } }}
   */
  setWorkspace(workspace) {
    const next = typeof workspace === 'string' ? workspace.trim() : ''
    const changed = next.length > 0 && next !== this.workspaceKey
    if (changed) this.workspaceKey = next
    let docs
    try {
      docs = this.core?.setWorkspace?.(next)
    } catch (error) {
      this.log('warn', 'could not hand the workspace to the core backend', error)
    }
    return { changed, ...(docs === undefined ? {} : { docs }) }
  }

  async attachCoreBackend(loader) {
    // `backendPreference` 是派生值（见构造函数里的 getter），所以这里直接读
    // 就能拿到热重载后的最新偏好，不需要再手动同步。
    if (this.backendPreference !== 'next') {
      return { ok: true, backend: this.backend, reason: 'memory.core is legacy; core backend not requested' }
    }

    try {
      const resolved = await loader.resolveCoreModule()
      if (resolved === null || resolved === undefined || 'error' in resolved) {
        const reason = resolved?.error ?? 'unknown resolution failure'
        this.startupWarnings.push({
          name: 'backend:core',
          state: 'unavailable',
          reason: `memory.core is "next" but memory-core cannot be resolved: ${reason}`,
        })
        return { ok: false, backend: this.backend, reason }
      }

      const { CoreBackedService } = await import('../backend/bridge.js')
      const service = new CoreBackedService({
        home: this.dataDir,
        CoreModule: resolved.module,
        log: this.log,
        // getter 而不是值：attach 在启动时跑，工作区要到第一条会话事件才到。
        workspace: () => this.workspaceKey,
        // 后台服务与工具面的注入点（规范 §4 / §5 / §9）。
        llm: this.serviceLlm,
        skillSearchImpl: this.skillSearch,
        fetchImpl: this.skillFetch,
        // 闸门：会话停了 5 分钟之后，core 的服务调用会被挡下（规范 §5.1）。
        serviceGate: (input) => this.lifecycleGate.canStart({ kind: input.service }),
      })
      service.open()
      this.core = service
      this.backend = 'next'
      return { ok: true, backend: 'next' }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.startupWarnings.push({
        name: 'backend:core',
        state: 'degraded',
        reason: `memory.core is "next" but the core backend failed to start; keeping the legacy backend: ${reason}`,
      })
      return { ok: false, backend: this.backend, reason }
    }
  }

  start() {
    const config = this.config.load()
    this.config.watch()
    const storage = /** @type {Record<string, unknown>} */ (config.storage ?? {})
    const dbDir = typeof storage.dir === 'string' && storage.dir.length > 0 ? storage.dir : this.dataDir
    const dbPath = join(dbDir, 'memory.db')

    // ── 后端选择（双轨开关）──
    //
    // 统一设计 §12：P0 完成后先双轨一段时间。legacy 路径原样保留，
    // next 路径走 `@lv-00-ani/memory-core`。
    //
    // 刻意**同步地**在这里决定：core 的动态解析是 async，而 start() 是同步的。
    // 所以 core 的接入放在 `attachCoreBackend()`（异步，由 index.js 在 start 后
    // 调一次）。这里只读开关并记下意图，失败时保留 legacy ——
    // 理由同实测报告：宁可少一个后端，也不能让插件起不来。


    try {
      this.store = new SqliteStore({ path: dbPath }).open()
      this.memory = new MemoryService({ store: this.store })
      this.backend = 'legacy'
    } catch (error) {
      // 数据库打不开不是致命错误：记忆功能降级为不可用，插件仍应让宿主继续运行。
      this.backend = 'none'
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
      // 写入作用域：会话隔离默认开启，由门面统一决定。
      writeScope: () => thisFacade.writeScope(),
      // 写入闸门的四态记账：门面负责写遗忘日志。
      onDecision: (record) => thisFacade.recordWriteDecision(record),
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
        this.log('error', 'dsh-level-memory feature activation failed unexpectedly', error)
      })

    this.config.onChange((next) => {
      this.applyConfig(next)
      this.auditor?.append('config', { generation: this.config.generation, path: this.config.configPath })
      void this.features
        ?.reconfigure(/** @type {Record<string, unknown>} */ (next.features ?? {}))
        .then((states) => this.recordFeatureStates(states))
        .catch((error) => {
          this.log('error', 'dsh-level-memory feature reconfiguration failed unexpectedly', error)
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
    // 先看有没有向量档。**不能用 `effectiveRecallTier()` 做前置判断**：
    // 它在没有向量时返回 'fts'，而 'fts' 恰恰是"应该尝试第三档"的情形。
    // 早期版本就是这样提前返回的，结果 LLM 精排永远装配不上。
    const hasVectorTier = this.localEmbedder !== null || this.apiEmbedder !== null
    if (!hasVectorTier || this.store === null || this.memory === null) {
      this.apiVectorIndex = null
      this.localVectorIndex = null
      this.activeVectorIndex = null
      // 没有向量 → 尝试用会话模型做精排。失败则彻底摘掉 reranker。
      this.setupLlmReranker()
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
      // 没有向量档 → 尝试第三档：用会话模型做精排。
      this.setupLlmReranker()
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
          this.log('warn', 'dsh-level-memory vector rerank failed; falling back to keyword order', error)
          return null
        }
      },
      { tier: useLocal ? 'local' : 'api', model: embedder.modelId, dim: embedder.dim },
    )
    // 补嵌需要索引本身（不只是精排闭包）。
    this.activeVectorIndex = index
    this.llmRerankActive = false
  }

  /**
   * 装配第三档精排：用会话正在跑的模型给候选打分。
   *
   * ## 为什么要有这一档
   *
   * 默认档是 FTS（词形匹配），查询与记忆零词形重叠就召不到。向量档能解决，
   * 但要用户配模型。而 DSH **已经有一个可用模型**——会话正在跑的那个。
   *
   * 所以这一档不需要任何额外配置：路由一建立，语义精排就能工作。
   *
   * ## 硬约束
   *
   * - 只在**前台召回的硬截止之内**跑（`recall.timeoutMs`，默认 3s）。
   *   超时就退回 FTS 顺序，绝不让用户等。
   * - 失败一律退回 FTS 顺序，不抛错。
   * - 候选不足（< 3 条）不调模型。
   *
   * @returns {boolean} 是否装配成功。
   */
  setupLlmReranker() {
    const recall = /** @type {any} */ (this.config.current.recall ?? {})
    if (recall.llmRerank === false) {
      this.llmRerankActive = false
      this.memory?.setReranker(null)
      return false
    }
    const stream = this.hostCapabilities.llmStream
    if (typeof stream !== 'function') {
      this.llmRerankActive = false
      this.memory?.setReranker(null)
      return false
    }

    const weight = typeof recall.llmWeight === 'number' ? recall.llmWeight : 0.7
    const timeoutMs = typeof recall.timeoutMs === 'number' ? recall.timeoutMs : 3000

    this.memory.setReranker(
      async (query, candidates) => {
        const gate = shouldRerank({
          query,
          candidateCount: candidates.length,
          modelAvailable: this.routes.get() !== null,
        })
        if (!gate.rerank) return null

        const route = this.routes.get()
        const pool = candidates.slice(0, MAX_CANDIDATES).map((row) => ({
          addr: String(row.addr),
          kind: String(row.kind ?? 'fact'),
          body: String(row.body ?? ''),
        }))
        if (pool.length === 0) return null

        const prompt = buildRerankPrompt({ query, candidates: pool })
        try {
          /** @type {string[]} */
          const parts = []
          let failure = null
          await withDeadline(
            (async () => {
              for await (const chunk of stream({
                provider: /** @type {any} */ (route).provider,
                model: /** @type {any} */ (route).model,
                messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
              })) {
                if (chunk === null || typeof chunk !== 'object') continue
                const node = /** @type {{ kind?: unknown, delta?: unknown, failure?: unknown }} */ (chunk)
                if (node.kind === 'text-delta' && typeof node.delta === 'string') parts.push(node.delta)
                if (node.kind === 'finish') {
                  if (node.failure !== undefined && node.failure !== null) failure = node.failure
                  break
                }
              }
            })(),
            // 留一点余量给外层的召回截止：精排自己先放弃，比让整个召回超时好。
            Math.max(200, timeoutMs - 200),
            () => new Error('llm rerank exceeded its share of the recall deadline'),
          )
          if (failure !== null) throw new Error(String(failure))

          const parsed = parseRerankResult(parts.join(''), pool.map((entry) => entry.addr))
          if (parsed.scores.size === 0) {
            if (parsed.rejected.length > 0) {
              this.log('warn', 'dsh-level-memory llm rerank produced no usable scores', parsed.rejected)
            }
            return null
          }
          return mergeScores({
            candidates: candidates.map((row) => ({ addr: String(row.addr), ftsScore: Number(row.score) })),
            scores: parsed.scores,
            weight,
          })
        } catch (error) {
          // 精排失败 → 退回 FTS 顺序。**不抛错**：召回不能因为精排坏了而崩。
          this.log('warn', 'dsh-level-memory llm rerank failed; falling back to keyword order', error)
          return null
        }
      },
      { tier: 'llm', model: `${this.routes.get()?.provider ?? '?'}/${this.routes.get()?.model ?? '?'}`, dim: 0 },
    )
    this.llmRerankActive = true
    this.activeVectorIndex = null
    return true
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
   * 交给 core 的模型服务适配器（规范 §4.3）。
   *
   * ## 为什么不把 `ctx.llm` 直接给 core
   *
   * core 不认识 Cordis 上下文，也不该认识。这里只暴露一个最小的 `stream` 形状，
   * 与 `services/runner.js` 的注入契约一致 —— 这样 core 可以脱离宿主单测。
   *
   * 没有 `llmStream` 时返回 `undefined`：core 的 `services()` 会据此报 `unavailable`，
   * 而不是拿一个会抛错的假对象。
   *
   * @returns {{ stream: (request: Record<string, unknown>, signal?: AbortSignal) => AsyncIterable<unknown> } | undefined}
   */
  get serviceLlm() {
    const stream = this.hostCapabilities?.llmStream
    if (typeof stream !== 'function') return undefined
    return {
      stream: (request, signal) => stream(signal === undefined ? request : { ...request, signal }),
    }
  }

  /**
   * 技能检索适配器（规范 §9.2）：把宿主的 web 搜索包成 `(query) => results[]`。
   *
   * `searchImpl` 返回的是**未校验**的外部数据，白名单校验在 `tools/skill-fetch.js`
   * 里做第二道 —— 两层职责不同，不要在这里顺手过滤掉（那会让"谁负责校验"变得含糊）。
   *
   * @returns {((query: string) => Promise<any[]>) | undefined}
   */
  get skillSearch() {
    const search = this.hostCapabilities?.webSearch
    if (typeof search !== 'function') return undefined
    return (query) => search(query)
  }

  /** 下载后端：宿主进程内的全局 fetch（规范 §9.1 的网络出口）。 */
  get skillFetch() {
    return typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined
  }

  /**
   * 生命周期闸口（规范 §5.1）。
   *
   * 惰性创建并落盘到 `<dataDir>/lifecycle.json` —— 到期时刻必须持久化，
   * 否则进程重启后"5 分钟窗口"就丢了（V4 的直接对策）。
   *
   * @returns {{ canStart: (input: { kind: string }) => boolean, note: (event: any) => void, describe: () => any }}
   */
  get lifecycleGate() {
    if (this.lifecycle === undefined) {
      this.lifecycle = createLifecycle({
        now: this.now,
        store: createLifecycleStore(this.dataDir),
      })
    }
    return {
      canStart: (input) => this.lifecycle.canStart(input),
      note: (event) => {
        const type = event?.type
        if (type === 'turn/end') this.lifecycle.onStatus('idle')
        else this.lifecycle.onEvent()
      },
      describe: () => this.lifecycle.state(),
    }
  }

  /**
   * 接上宿主的 `tokenMeter`（P1-1）。
   *
   * ## 为什么这件事重要
   *
   * 本项目的 token 估计原来是 `ceil(UTF-8 字节/3)`，而宿主用 `ceil(字符/4)`。
   * 中文字符串上差 **2.60 倍**——于是 `maxTokensTotal: 2048` 实际只用了
   * 设计意图的 38%（注释写"占 32k 上下文的 6%"，真实 2.3%）。
   * 而 `budget.js` 的注释早就承诺"当 `ctx.tokenMeter` 可用时用实测值"，
   * 却从未兑现。
   *
   * ## 装配后发生什么
   *
   * 调用 `setTokenEstimator()` 换掉全局估计器，于是**所有**用
   * `estimateTokens()` 的地方自动切到宿主口径——包括 `state.js` 的 S1 拟合
   * 与 `index.js` 的贡献大小上报。调用点一行都不用改。
   *
   * ## 拿不到时
   *
   * 退回 `host` 密度（`ceil(字符/4)`）——与宿主**同密度**，数字可比。
   * 不用保守口径：本项目的 token 数几乎全用于分配预算，而超窗由宿主负责。
   *
   * @param {{ estimateMessage?: (message: any) => number } | undefined} meter
   * @returns {void}
   */
  attachTokenMeter(meter) {
    const usable = meter !== undefined && meter !== null && typeof meter.estimateMessage === 'function'
    // 收回上一个估计器（热重载 / 重复注入时不留悬挂状态）。
    if (this.detachTokenMeter !== undefined) {
      this.detachTokenMeter()
      this.detachTokenMeter = undefined
    }
    const estimator = createTokenEstimator({
      ...(usable ? { meter } : {}),
      fallback: 'host',
      source: usable ? 'ctx.tokenMeter' : 'fallback',
    })
    this.tokenEstimator = estimator
    this.detachTokenMeter = setTokenEstimator(estimator)
    this.log('info', `token estimate mode: ${estimator.mode} (${estimator.source})`)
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
      this.log('warn', 'dsh-level-memory could not reactivate features after a late capability injection', error)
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
        this.log('warn', 'dsh-level-memory local embedding failed; falling back to keyword recall', error)
      }
    }
    if (this.apiEmbedder !== null) {
      try {
        return await this.apiEmbedder.embed(texts)
      } catch (error) {
        this.log('warn', 'dsh-level-memory api embedding failed; falling back to keyword recall', error)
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
   *
   * 同时**重置本轮的决策/动作记账**——I7 与 I8 都是"按轮"的，
   * 跨轮累积会让它们永远失败。
   *
   * @returns {number}
   */
  nextTurn() {
    this.turn += 1
    this.turnDecisions = []
    this.turnActions = []
    this.turnAudited = []
    return this.turn
  }

  /**
   * 收录一条 compaction 摘要（S0 的免费来源）。
   *
   * @param {any} message checkpoint 消息。
   * @returns {boolean} 是否收录了。
   */
  ingestCompactionSummary(message) {
    const summary = extractCompactionSummary(message)
    if (summary === null) return false
    this.digestState.replace(summary, 'compaction', this.turn)
    this.overflow.noteHostCompaction(this.turn)
    this.auditor?.append('digest', {
      turn: this.turn,
      source: 'compaction',
      chars: summary.length,
    })
    return true
  }

  /**
   * 本会话的历史有没有被压缩过（DSH compaction）。
   *
   * 读 `surfaceNodes()`，找 `source.kind === 'compact-checkpoint'` 的节点 ——
   * 那是 DSH 压缩留下的稳定标记（见 `host/compaction.js`）。
   *
   * ## 为什么"拿不到就当没压缩"
   *
   * 宿主没暴露 `surfaceNodes` 时（MCP 前端、或裁剪过的组合），我们**无法**
   * 知道有没有压缩过。这时选择"不说"：宁可少一句提醒，也不要在从未压缩过
   * 的会话里每轮多说一句 —— 那会白付 token，还让真正的提醒变成噪音。
   *
   * 但读数里会如实写 `detectable: false`，不让"不能判断"伪装成"没有压缩"。
   *
   * @returns {boolean}
   * @private
   */
  #detectCompaction() {
    const surfaceNodes = this.hostCapabilities.surfaceNodes
    if (typeof surfaceNodes !== 'function') {
      this.compactionProbe = { detectable: false, compacted: false }
      return false
    }
    try {
      const nodes = surfaceNodes()
      const compacted = hasCompactionCheckpoint(nodes)
      this.compactionProbe = {
        detectable: true,
        compacted,
        nodes: Array.isArray(nodes) ? nodes.length : 0,
      }
      if (compacted) this.compactionNotices += 1
      return compacted
    } catch {
      // 读 surface 失败只是拿不到这个信息，不影响 S1 的其他内容。
      this.compactionProbe = { detectable: false, compacted: false }
      return false
    }
  }

  /**
   * 刷新 S1（高频状态）。
   *
   * 纯确定性渲染，无模型调用。每次 `pre-step` 与 `turn-stopping` 都会调用，
   * 因为它包含"本轮请求"——那是每轮都变的。
   *
   * @returns {boolean} 内容是否变化。
   */
  refreshState() {
    const s1 = /** @type {any} */ (this.config.current.injection)?.s1 ?? {}
    const includeRequest = s1.includeCurrentRequest === true
    // 进行中的任务取自 `task_state` 记忆。取最近 5 条（`listDecayCandidates`
    // 按 rev 倒序，最新的在前）。
    /** @type {{ body: string, addr: string }[]} */
    let taskStates = []
    try {
      const candidates = this.store?.listDecayCandidates(200) ?? []
      const addresses = candidates
        .filter((entry) => entry.kind === 'task_state')
        .slice(0, 5)
        .map((entry) => entry.addr)
      for (const addr of addresses) {
        const hit = this.store?.getByAddr(addr)
        if (hit === undefined) continue
        if (String(hit.status) !== 'active') continue
        taskStates.push({ body: String(hit.body), addr })
      }
    } catch {
      taskStates = []
    }

    // 本会话的历史有没有被压缩过（见 `host/compaction.js`）。
    //
    // 压缩会把较早的历史换成**一条模型写的 `user` 消息**，而我们注入的记忆
    // 是 `system` 消息 —— 摘要因此更容易被当成"用户说的"。若摘要里留着一句
    // 过时的约定，模型可能跟着它走。所以检测到压缩过时，S1 最前面会多一行
    // 优先级说明。
    const compacted = this.#detectCompaction()

    const rendered = renderState({
      // ## 默认**不**把「本轮请求」放进 S1
      //
      // DSH 把运行时快照作为 `user/message` **追加**在用户消息之后
      // （`dsh-agent-loop` 的 `messages: [...claimed, context]`），并且只在
      // 快照正文**逐字节变化**时才追加。所以：
      //
      //   - 快照里放「本轮请求」= 每轮都变 = 每轮永久多一条 ~N token 的快照；
      //   - 而那句话在紧随其后的用户消息里**原样就在**，纯冗余。
      //
      // 同轮内容重复一次、还要付出线性累积的代价，是明确的负收益。
      // 需要这行的用户可以把 `injection.s1.includeCurrentRequest` 打开。
      currentRequest: includeRequest ? (this.stateHolder.currentRequest || this.transcript.latestUserText) : '',
      taskStates,
      todos: this.todos,
      maxTokens: typeof s1.maxTokens === 'number' ? s1.maxTokens : 2048,
      compacted,
    })
    const changed = this.stateHolder.replace(rendered)
    if (changed) {
      this.auditor?.append('state', { turn: this.turn, chars: rendered.length })
    }
    return changed
  }

  /**
   * 需要时重新生成 S0 摘要。
   *
   * 走 `llmStream` + 当前路由。失败只记录，不抛错——摘要是增强，不是前提。
   *
   * @returns {Promise<{ generated: boolean, reason: string }>}
   */
  async maybeRegenerateDigest() {
    const s0 = /** @type {any} */ (this.config.current.injection)?.s0 ?? {}
    const due = this.digestState.isDue({
      currentTurn: this.turn,
      minIntervalTurns: typeof s0.minIntervalTurns === 'number' ? s0.minIntervalTurns : 10,
    })
    if (!due.due) return { generated: false, reason: due.reason }

    const stream = this.hostCapabilities.llmStream
    const route = this.routes.get()
    if (typeof stream !== 'function' || route === null) {
      return { generated: false, reason: 'no routed model is available to summarize with' }
    }

    const maxTokens = typeof s0.maxTokens === 'number' ? s0.maxTokens : 4096
    const prompt = buildSummaryPrompt({
      previous: this.digestState.text,
      incoming: this.digestState.pendingSource,
      maxChars: Math.max(200, maxTokens * 3 - 50),
    })

    try {
      /** @type {string[]} */
      const parts = []
      let failure = null
      for await (const chunk of stream({
        provider: route.provider,
        model: route.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      })) {
        if (chunk === null || typeof chunk !== 'object') continue
        const node = /** @type {{ kind?: unknown, delta?: unknown, failure?: unknown }} */ (chunk)
        if (node.kind === 'text-delta' && typeof node.delta === 'string') parts.push(node.delta)
        if (node.kind === 'finish') {
          if (node.failure !== undefined && node.failure !== null) failure = node.failure
          break
        }
      }
      if (failure !== null) throw new Error(String(failure))
      const text = parts.join('').trim()
      if (text.length === 0) {
        this.digestState.lastError = 'the summarizer returned no text'
        return { generated: false, reason: this.digestState.lastError }
      }
      this.digestState.replace(text, 'llm', this.turn)
      this.auditor?.append('digest', { turn: this.turn, source: 'llm', chars: text.length })
      return { generated: true, reason: `${text.length} chars` }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.digestState.lastError = message
      this.log('warn', 'dsh-level-memory could not regenerate the S0 summary', error)
      return { generated: false, reason: message }
    }
  }

  /**
   * 需要时整理一次记忆库。
   *
   * 让模型审视整个活跃记忆列表，把「换了个说法的同一件事」合并成一条。
   * 内容寻址能去逐字重复，但去不掉同义表述——时间一长，注入槽会被同义句
   * 挤满，真正新的信息反而进不来。
   *
   * **只合并，不删除**：被合并的旧条目仍可查，取代链保留。
   *
   * @returns {Promise<{ consolidated: boolean, merged: number, reason: string }>}
   */
  async maybeConsolidate() {
    const settings = /** @type {any} */ (this.config.current.memory ?? {})
    const features = /** @type {any} */ (this.config.current.features?.llmExtraction ?? {})
    if (features.enabled !== true) {
      const reason = 'consolidation needs a routed model; llmExtraction is disabled'
      this.consolidation.lastReason = reason
      return { consolidated: false, merged: 0, reason }
    }
    if (this.store === null || this.memory === null) {
      return { consolidated: false, merged: 0, reason: 'storage is unavailable' }
    }

    // 取活跃记忆。限制条数，避免 prompt 无限膨胀。
    //
    // **整理范围跟随隔离策略**：隔离开启时只整理本会话的记忆——把别的会话
    // 的记忆合进本会话的规范表述，等于跨会话搬运内容，正好破坏隔离。
    //
    // 先收集再判断"够不够多"，因为隔离时的"活跃记忆数"应该是**本会话的**
    // 条数，而不是全库条数。用全库条数会让一个空会话也触发整理，然后发现
    // 只有 1 条可选。
    const isolated = this.sessionIsolated
    const scopedKey = this.sessionKey || 'default'
    /** @type {{ addr: string, kind: string, body: string }[]} */
    const entries = []
    /** @type {number} 被隔离策略排除的条数（诊断用）。 */
    let skippedByIsolation = 0
    try {
      for (const candidate of this.store.listDecayCandidates(500)) {
        if (entries.length >= 80) break
        const hit = this.store.getByAddr(candidate.addr)
        if (hit === undefined) continue
        if (String(hit.status) !== 'active') continue
        if (isolated && (String(hit.scope) !== 'session' || String(hit.scopeKey) !== scopedKey)) {
          skippedByIsolation += 1
          continue
        }
        entries.push({ addr: String(hit.addr), kind: String(hit.kind), body: String(hit.body) })
      }
    } catch (error) {
      this.consolidation.failures += 1
      const reason = error instanceof Error ? error.message : String(error)
      this.consolidation.lastReason = `cannot list memories: ${reason}`
      return { consolidated: false, merged: 0, reason: this.consolidation.lastReason }
    }
    if (entries.length < 2) {
      this.consolidation.lastReason = 'fewer than two memories are available to compare'
      return { consolidated: false, merged: 0, reason: this.consolidation.lastReason }
    }

    // 用**范围内的**条数判断"够不够多"。隔离开启时是全库里属于本会话的那部分。
    const verdict = shouldConsolidate({
      currentTurn: this.turn,
      lastRunTurn: this.consolidation.lastRunTurn,
      activeCount: entries.length,
      minIntervalTurns: typeof settings.consolidateEveryTurns === 'number' ? settings.consolidateEveryTurns : undefined,
      minEntries: typeof settings.consolidateMinEntries === 'number' ? settings.consolidateMinEntries : undefined,
      modelAvailable: typeof this.hostCapabilities.llmStream === 'function' && this.routes.get() !== null,
    })
    if (!verdict.run) {
      this.consolidation.skips += 1
      this.consolidation.lastReason = verdict.reason
      return { consolidated: false, merged: 0, reason: verdict.reason }
    }
    this.consolidation.lastScope = isolated ? `session:${scopedKey}` : 'all-scopes'
    this.consolidation.lastScopeSkipped = skippedByIsolation

    const route = this.routes.get()
    const stream = this.hostCapabilities.llmStream
    const prompt = buildConsolidationPrompt({ entries })

    let output
    try {
      /** @type {string[]} */
      const parts = []
      let failure = null
      for await (const chunk of stream({
        provider: /** @type {any} */ (route).provider,
        model: /** @type {any} */ (route).model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      })) {
        if (chunk === null || typeof chunk !== 'object') continue
        const node = /** @type {{ kind?: unknown, delta?: unknown, failure?: unknown }} */ (chunk)
        if (node.kind === 'text-delta' && typeof node.delta === 'string') parts.push(node.delta)
        if (node.kind === 'finish') {
          if (node.failure !== undefined && node.failure !== null) failure = node.failure
          break
        }
      }
      if (failure !== null) throw new Error(String(failure))
      output = parts.join('')
    } catch (error) {
      this.consolidation.failures += 1
      const reason = error instanceof Error ? error.message : String(error)
      this.consolidation.lastReason = `consolidation call failed: ${reason}`
      this.log('warn', 'dsh-level-memory could not run a consolidation pass', error)
      return { consolidated: false, merged: 0, reason: this.consolidation.lastReason }
    }

    const parsed = parseConsolidationResult(output, entries.map((entry) => entry.addr))
    this.consolidation.runs += 1
    this.consolidation.lastRunTurn = this.turn

    let merged = 0
    const scope = this.writeScope()
    for (const group of parsed.merges) {
      try {
        const result = this.memory.consolidate({
          addrs: group.addrs,
          body: group.body,
          kind: /** @type {any} */ (group.kind),
          turn: this.turn,
          scope,
        })
        merged += result.superseded
        this.auditor?.append('consolidation', {
          turn: this.turn,
          addr: result.addr,
          merged: group.addrs,
          superseded: result.superseded,
        })
      } catch (error) {
        this.consolidation.failures += 1
        this.log('warn', 'dsh-level-memory could not apply one consolidation group', error)
      }
    }
    this.consolidation.merged += merged
    this.consolidation.lastReason = merged > 0
      ? `merged ${merged} entr(ies) into ${parsed.merges.length} canonical memor(ies)`
      : 'the model found nothing worth merging'
    return { consolidated: true, merged, reason: this.consolidation.lastReason }
  }

  /**
   * 判断并执行一次 Z4 转移。
   *
   * @param {object} [options]
   * @param {boolean} [options.inOpenTurn] 当前是否在开放轮次内。
   * @param {number} [options.outputReserve]
   * @returns {Promise<{ transferred: boolean, reason: string }>}
   */
  async maybeTransfer(options = {}) {
    const budget = /** @type {any} */ (this.config.current.injection)?.r ?? {}
    const budgetTokens = typeof budget.budgetTokens === 'number' ? budget.budgetTokens : 0
    const windowTokens = estimateWindowTokens({
      promptTokens: Number(this.lastPromptTokens ?? 0),
      outputReserve: options.outputReserve ?? 0,
      layout: Object.fromEntries(this.lastLayout),
    })

    this.overflow.lastWindowTokens = windowTokens
    const verdict = shouldTransfer({
      windowTokens: windowTokens ?? Number.NaN,
      budgetTokens,
      currentTurn: this.turn,
      lastTransferTurn: this.overflow.lastTransferTurn,
      lastHostCompactionTurn: this.overflow.lastHostCompactionTurn,
      canCompact: typeof this.hostCapabilities.compactRegion === 'function',
      inOpenTurn: options.inOpenTurn === true,
      triggerRatio: budget.triggerRatio,
      cooldownTurns: budget.cooldownTurns,
    })
    this.overflow.lastReason = verdict.reason
    if (!verdict.transfer) {
      this.overflow.skips += 1
      return { transferred: false, reason: verdict.reason }
    }

    const plan = planTransfer(this.rNodes, {
      keepRecent: typeof budget.keepRecentNodes === 'number' ? budget.keepRecentNodes : 6,
    })
    if (plan === null) {
      return { transferred: false, reason: 'no balanced span can be transferred yet' }
    }

    const result = await performTransfer({
      compactRegion: this.hostCapabilities.compactRegion,
      agent: this.hostCapabilities.agent,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
    })
    this.overflow.noteTransfer({ ok: result.ok, turn: this.turn, detail: result.detail })
    this.auditor?.append('overflow-transfer', {
      turn: this.turn,
      ok: result.ok,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
      nodes: plan.count,
      detail: result.detail,
    })
    return {
      transferred: result.ok,
      reason: result.ok ? `transferred ${plan.count} node(s)` : (result.detail ?? 'transfer failed'),
    }
  }

  /**
   * 跑一批向量补嵌。
   *
   * @returns {Promise<Record<string, unknown>>}
   */
  async runBackfill() {
    const tier = this.effectiveRecallTier()
    if (tier === 'fts') {
      return { embedded: 0, remaining: false, reason: 'vector tier is not active' }
    }
    const embedder = this.localEmbedder ?? this.apiEmbedder
    const index = this.activeVectorIndex
    if (embedder === null || index === null) {
      return { embedded: 0, remaining: false, reason: 'no embedder or index is wired' }
    }
    const result = await this.backfill.runBatch({
      index,
      store: this.store,
      embedder,
    })
    if (result.embedded > 0) {
      this.auditor?.append('backfill', { turn: this.turn, embedded: result.embedded, remaining: result.remaining })
    }
    return result
  }

  /**
   * 跑一遍 I1–I8 检查并写审计。
   *
   * @returns {Record<string, unknown>}
   */
  checkInvariants() {
    const injection = /** @type {any} */ (this.config.current.injection) ?? {}
    const slotConfig = injection.slot ?? {}
    const evidence = captureEvidence({
      turn: this.turn,
      contributions: [
        { name: 'memory-preamble', order: -900 },
        { name: 'memory-digest', order: 100 },
        { name: 'memory-state', order: 200 },
        { name: 'memory-slot', order: 300 },
      ],
      hashes: this.contributionHashes,
      segmentTokens: Object.fromEntries(this.lastLayout),
      segmentCaps: {
        'memory-digest': injection.s0?.maxTokens ?? 4096,
        'memory-state': injection.s1?.maxTokens ?? 2048,
        'memory-slot': slotConfig.maxTokensTotal ?? 2048,
      },
      rNodes: this.rNodes,
      preamble: this.contributionHashes['memory-preamble'] ?? '',
      tools: this.toolsSnapshot,
      slotItems: this.slot?.items ?? [],
      slotGen: this.slot?.gen ?? 1,
      s1Text: this.stateText,
    })

    const result = this.invariants.checkTurn({
      evidence,
      decisions: this.turnDecisions,
      actions: this.turnActions,
      audited: this.turnAudited,
    })

    this.auditor?.append('invariants', {
      turn: this.turn,
      checked: result.checked,
      failed: result.failed,
      skipped: result.skipped,
      // 失败时把细节也带上——否则事后无法归因。
      ...(result.failed.length === 0
        ? {}
        : { details: result.checks.filter((check) => check.verdict === 'fail').map((check) => ({ id: check.id, detail: check.detail })) }),
    })

    return {
      checked: result.checked,
      failed: result.failed,
      skipped: result.skipped,
    }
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
    // 顺序刻意的：便宜的先、贵的后、失败影响小的先。
    //
    //   1. 衰减          纯算术，最快，且结果影响之后所有召回排序
    //   2. S1 刷新       纯渲染，无模型调用
    //   3. 抽取          写新记忆（闸门在前，多数轮次零成本）
    //   4. S0 摘要       可能调一次模型（间隔 + 字符双闸门）
    //   5. 记忆库整理    可能调一次模型（间隔 + 条目数双闸门）
    //   6. 向量补嵌      一批，按轮限流
    //   7. Z4 转移       最贵且可能失败
    //   8. 不变式检查    只读，最后做，因为它要看本轮最终状态
    await this.applyDecay()
    this.refreshState()
    await this.extractFromTurn(input.conversationText)
    // 把本轮内容追加进 S0 的待摘要缓冲（滚动摘要必须涵盖"自上次摘要以来"
    // 的全部内容，而每轮的 transcript 会在轮末清空）。
    this.digestState.append(this.transcript.render())
    await this.maybeRegenerateDigest()
    await this.maybeConsolidate()
    // 候选清理：`DEFER` 的观察期必须有出口（复现转正 / 超期清理）。
    // 放在整理之后：整理可能把若干记忆合并成一条，候选表不受影响。
    this.purgeDeferred()
    await this.runBackfill()
    await this.maybeTransfer({ inOpenTurn: input.inOpenTurn === true })
    const invariants = this.checkInvariants()
    // 轮末清空累积，准备下一轮。放在最后：抽取与摘要都用过本轮全文。
    this.transcript.reset()
    return invariants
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
      return this.noteExtraction({
        turn: this.turn,
        path: 'none',
        stored: 0,
        code: ExtractionCode.EXTRACTOR_INACTIVE,
        reason: 'the extractor is not active: llmExtraction is disabled, or no routed model is available',
      })
    }

    // 默认只看**自上次处理以来**新增的内容（实时提取已经消费过前面的段落）。
    const text = typeof overrideText === 'string' && overrideText.length > 0
      ? overrideText
      : this.transcript.renderDelta()
    if (text.trim().length === 0) {
      return this.noteExtraction({
        turn: this.turn,
        path: 'none',
        stored: 0,
        code: ExtractionCode.NO_NEW_CONTENT,
        reason: 'nothing new has arrived since the last extraction pass',
      })
    }

    const verdict = gate(text)
    if (!verdict.extract) {
      // 闸门拦下：零成本跳过。这是常态，不是异常。
      //
      // **不推进游标**：这段内容单独看没有信号，但与后面到达的助手回答
      // 合起来可能有。留着让轮末的兜底再判一次，成本只是免费的模式匹配。
      return this.noteExtraction({
        turn: this.turn,
        path: 'none',
        stored: 0,
        code: ExtractionCode.NO_SIGNAL,
        gated: true,
        reason: verdict.reason,
        hint: 'the free signal gate found no instruction, decision, pitfall, fact or task-state pattern; this is the normal case for chat that carries no durable content',
      })
    }

    try {
      const result = await extractor.extract({ turn: this.turn, text })
      // 抽取跑过了（无论抽取到几条），推进游标——避免同一段内容被抽两遍。
      // 关键在于"跑过"而不是"抽到"：模型说"没有值得记的"也是一个结论，
      // 不该因为结论是空的就再问一遍。
      if (typeof overrideText !== 'string') this.transcript.markExtracted()
      const wrote = result.stored > 0
      const record = this.noteExtraction({
        turn: this.turn,
        path: result.path,
        stored: result.stored,
        signals: verdict.kinds,
        // 三种"跑了但没写成"要能分辨：模型认为没有可记的 / 被写入闸门拒了 / 正常写入。
        code: wrote
          ? ExtractionCode.WRITTEN
          : result.path === 'none'
            ? ExtractionCode.GATE_REJECTED
            : ExtractionCode.MODEL_FOUND_NOTHING,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      })
      if (wrote) {
        // 单独记一份"最近一次真的写入了记忆"的结果。
        //
        // 为什么需要：实时提取成功后，轮末那次往往只看到助手回答而被闸门
        // 拦下，于是 `last` 会显示 "no-signal"——用户刚看到记忆被写入，转头
        // 在 memory_stats 里却看到"没有信号"，会以为没工作。
        this.lastStoredExtraction = {
          turn: this.turn,
          path: result.path,
          stored: result.stored,
          signals: verdict.kinds,
        }
        this.auditor?.append('extraction', {
          turn: this.turn,
          path: result.path,
          stored: result.stored,
          signals: verdict.kinds,
        })
      }
      return record
    } catch (error) {
      // extractor.extract 自己承诺不抛错，这里是最后一道防线。
      this.log('warn', 'dsh-level-memory extraction threw unexpectedly', error)
      return this.noteExtraction({
        turn: this.turn,
        path: 'none',
        stored: 0,
        code: ExtractionCode.ERROR,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * 记录一次抽取尝试，并维护"连续多少轮没写成"的计数。
   *
   * ## 为什么需要这个计数
   *
   * 实测报告里的困惑很典型：跑了 5 轮、库里 0 条，而 `memory_stats` 只显示
   * `gated: true`——用户无法分辨是哪一种"没写成"。
   *
   * 所以每条记录都带一个**稳定的 `code`**（机器可读）与一个
   * `turnsSinceWrite`（连续多少轮没落库）。前者让人写判断，后者让"一直没
   * 在记东西"这件事一眼可见。
   *
   * `code` 的取值：
   *
   * | code | 含义 |
   * |---|---|
   * | `written` | 真的写入了 |
   * | `model-found-nothing` | 模型跑过，认为没有值得记的 |
   * | `gate-rejected` | 模型给出了条目，但全被写入闸门拒/延后 |
   * | `no-signal` | 免费闸门判定本轮没有可记信号（常态） |
   * | `no-new-content` | 自上次抽取以来没有新内容 |
   * | `extractor-inactive` | 抽取能力未激活（关掉了 / 无可用模型） |
   * | `error` | 抽取过程抛错 |
   *
   * @param {Record<string, unknown>} record
   * @returns {Record<string, unknown>}
   */
  noteExtraction(record) {
    const wrote = record.stored > 0
    if (wrote) this.turnsSinceWrite = 0
    else this.turnsSinceWrite += 1
    this.lastExtraction = { ...record, wrote, turnsSinceWrite: this.turnsSinceWrite }
    return this.lastExtraction
  }

  /**
   * 实时提取 —— 一有值得记的内容就抽，不等轮末。
   *
   * ## 为什么实时比轮末好
   *
   * 轮末提取的记忆要等到**下一轮**才会被注入。而用户说完"以后都用 pnpm"
   * 之后，同一个轮次里往往还有好几个 step（工具调用、追问）。实时提取让这
   * 条待在**本轮下一个 step** 就可见。
   *
   * ## 为什么不与轮末冲突
   *
   * 两者共用 transcript 的游标：实时消费了用户消息，轮末只看到助手回答与
   * 工具往返。每段内容只被抽取一次。
   *
   * ## 并发保护
   *
   * 事件是并发的（用户可能连说两句）。用一个标志串行化：同一时刻只跑一个
   * 提取，后来的直接跳过——它们的内容会在下一次触发时被一起处理。
   *
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async extractNow() {
    if (this.extracting) return null
    this.extracting = true
    try {
      const result = await this.extractFromTurn()
      // 实时提取后立刻检查整理条件：整理也是实时的，不攒到某个固定时刻。
      if (result.stored > 0) await this.maybeConsolidate()
      return result
    } finally {
      this.extracting = false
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
      this.log('warn', 'dsh-level-memory decay pass failed', error)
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
        // 同轮哨兵（P1-5 / U-FIX-02）：一个 turn 只尝试一次重排。
        // 同一轮里重试的输入完全相同（surface、预算、余量都没变），
        // 结论必然一样 —— 重试只会再写一串 detail 把真实原因埋掉。
        turn: this.turn,
      })
      if (result.proceeded) {
        this.auditor?.append('surface-rebalance', { turn: this.turn, reason: result.reason })
      }
    } catch (error) {
      this.log('warn', 'dsh-level-memory surface rebalance failed', error)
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
  /**
   * 工作区指令的内容与显示路径（给 `memory-agent` 贡献渲染用）。
   *
   * ## 为什么带缓存
   *
   * 这个 getter 在**每次** prompt 组装时被调用（DSH 重新求值每个 context 段的
   * text）。若每次都读盘，那是每轮一次文件 IO —— 而文件在两次写入之间不会变。
   * 所以按 mtime+size 缓存。
   *
   * 判据故意用 mtime+size 而不是内容哈希：要的是"文件可能变了"，不是"内容确实
   * 变了"。前者便宜得多，且误判只会多读一次。
   *
   * @returns {{ text?: string, displayPath?: string } | undefined}
   */
  get agentInstructions() {
    const core = this.core
    if (core === null || typeof core.readAgentInstructions !== 'function') return undefined
    try {
      const root = core.docsRoot?.root
      if (typeof root !== 'string' || root.length === 0) return undefined
      const path = join(root, '.agent.md')
      let stamp = ''
      try {
        const stat = statSync(path)
        stamp = `${stat.mtimeMs}:${stat.size}`
      } catch {
        stamp = 'absent'
      }
      if (stamp !== this.agentStamp) {
        this.agentStamp = stamp
        this.agentCache = core.readAgentInstructions()
      }
      const text = this.agentCache
      if (typeof text !== 'string' || text.trim().length === 0) return undefined
      return { text, displayPath: '.level-memory/.agent.md' }
    } catch (error) {
      this.log('warn', 'dsh-level-memory could not read the agent instructions', error)
      return undefined
    }
  }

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
        note:
          this.effectiveRecallTier() === 'fts'
            ? 'fts is keyword matching (CJK bigram + BM25), not semantic recall'
            : this.effectiveRecallTier() === 'llm'
              ? 'candidates come from keyword matching first, then the session model re-ranks them by meaning'
              : 'candidates come from keyword matching first, then embeddings re-rank them',
        /**
         * 召回的截止是**建议性**的（P1-2）。
         *
         * 必须承认一个限制：底层 sqlite 查询是**同步**的，一旦开始就无法中断。
         * `withDeadline` 只能让**等待方**放弃，不能让**查询**停下。
         *
         * 所以 `state` 的判定不是"有没有配置截止"，而是"截止有没有真的生效"：
         *
         * | state | 条件 | 含义 |
         * |---|---|---|
         * | `ok` | 从未越界 | 截止在观察到的所有路径上都生效 |
         * | `degraded` | 至少一次 `overran` | 查询在截止之后才返回——截止失效 |
         *
         * **不把越界算作 ok**，是三态纪律的直接要求：读数不能把
         * "我以为拦住了"说成"拦住了"。
         */
        timeout: {
          configuredMs: /** @type {any} */ (this.config.current.recall)?.timeoutMs ?? 3000,
          enforcement: 'advisory',
          reason:
            'synchronous sqlite queries cannot be interrupted; the deadline stops waiting but not the query itself',
          state: this.recallTimeouts.overran > 0 ? 'degraded' : 'ok',
          waitedOut: this.recallTimeouts.waitedOut,
          overran: this.recallTimeouts.overran,
          lastTurn: this.recallTimeouts.lastTurn,
          last: this.recallTimeouts.last ?? null,
        },
      },
      observer: this.observer.snapshot(),
      slot: slotSummary(this.slot),
      /**
       * Token 计量的档位（P1-1）。
       *
       * **这个字段存在的理由是「读数不许含糊」**：`slot.tokens` 这类数字
       * 到底是实测、宿主同密度估算、还是保守上界估算，必须一眼看得出来。
       * 三态纪律的延伸——不是"有没有值"，而是"这个值是什么口径"。
       *
       * | mode | 含义 |
       * |---|---|
       * | `meter` | 用了宿主 `ctx.tokenMeter`，与宿主逐 token 一致 |
       * | `host` | 宿主 meter 不可用，用同密度 `ceil(字符/4)` 估算 |
       * | `conservative` | 上界估算 `ceil(UTF-8 字节/3)`（只在超窗检查用） |
       */
      tokenEstimate: this.tokenEstimator.describe(),
      // 注入与抽取是"这个插件到底在做什么"的两个核心行为，必须可见。
      injection: {
        last: this.lastInjection,
        injectedTotal: this.injectedTotal,
      },
      extraction: {
        last: this.lastExtraction,
        lastStored: this.lastStoredExtraction,
        transcript: this.transcript.describe(),
      },
      // S0 / S1 是 prompt 里的两个段，它们有内容才说明"三段式"真的成立。
      digest: {
        ...this.digestState.describe(),
        renderedChars: this.digestText.length,
      },
      state: {
        ...this.stateHolder.describe(),
        renderedChars: this.stateText.length,
        todos: this.todos.length,
      },
      isolation: {
        mode: this.sessionIsolated ? 'session' : 'workspace',
        writeScope: this.writeScope(),
        note: this.sessionIsolated
          ? 'memories are read and written only in this session; consolidation is scoped the same way'
          : 'memories are shared across the workspace and visible to every session in it',
      },
      overflow: this.overflow.describe(),
      consolidation: this.consolidation.describe(),
      /**
       * 与 DSH 会话压缩的关系（见 `host/compaction.js`）。
       *
       * | 字段 | 含义 |
       * |---|---|
       * | `detectable` | 宿主有没有暴露 `surfaceNodes`（能不能判断） |
       * | `compacted` | 这次判断的结果：历史里有没有压缩检查点 |
       * | `notices` | 累计发出过多少次优先级提醒 |
       *
       * `detectable: false` 时 `compacted` **不可解读** —— 那是"不知道"，
       * 不是"没有"。两个字段分开正是为了让这件事无法被误读。
       */
      compaction: {
        detectable: this.compactionProbe.detectable,
        compacted: this.compactionProbe.compacted,
        ...(this.compactionProbe.nodes === undefined ? {} : { surfaceNodes: this.compactionProbe.nodes }),
        notices: this.compactionNotices,
        note:
          'compaction replaces older history with a model-written user message; ' +
          'injected memories are not part of that summary, so a precedence line is added to S1 while it is detected',
      },
      // 写入侧：四态计数 + 观察期概览。这是"为什么没记住"的唯一入口。
      writeGate: {
        decisions: { ...this.writeDecisions },
        /**
         * 判定有多确定（U-P2-05）。
         *
         * 与 `decisions` **正交**：后者回答"做了什么"，这里回答"有多确定"。
         *
         * `unknown` 占比很高时说明闸门大量在**没有置信度输入**的情况下按
         * 默认规则放行 —— 那是一个用户需要知道的读数，以前完全不可见。
         */
        uncertainty: { ...this.writeUncertainty },
        last: this.lastWriteDecision,
        deferred: this.memory === null
          ? { state: 'unavailable' }
          : { state: 'ok', ...this.memory.deferredOverview() },
        note: 'DROP and DEFER are normal judgements, not failures; every decision leaves a forgetting record in the audit log',
      },
      backfill: this.backfill.describe(),
      invariants: this.invariants.describe(),
      route: this.routes.get() === null
        ? { known: false }
        : { known: true, provider: this.routes.get()?.provider, model: this.routes.get()?.model },
      // 服务缝：别的插件能否用编程接口读记忆。
      seam: this.seamStatus === null
        ? { state: 'pending', note: 'the ctx.memory seam is registered asynchronously after apply()' }
        : this.seamStatus.provided
          ? { state: 'ok', note: 'other plugins can consume ctx.memory.recall/query/budgets/stats/onChange' }
          : { state: 'unavailable', reason: this.seamStatus.reason },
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
   * @returns {'fts'|'llm'|'api'|'local'|'hybrid'}
   */
  effectiveRecallTier() {
    const local = this.localEmbedder !== null
    const api = this.apiEmbedder !== null
    if (local && api) return 'hybrid'
    if (local) return 'local'
    if (api) return 'api'
    // 第三档：没有向量模型，但会话模型可以做语义精排。
    if (this.llmRerankActive === true) return 'llm'
    return 'fts'
  }
}