/**
 * `llmExtraction` —— 用**当前会话正在用的模型**从对话里抽取记忆。
 *
 * ## 设计前提（用户裁定）
 *
 * > 记忆写入对模型无感：由系统自动调用、用会话当前被调用的那个模型的 API、
 * > 从会话里提取信息并注入。
 *
 * 这三条决定了本模块的形状：
 *
 * | 裁定 | 落法 |
 * |---|---|
 * | 对模型无感 | **不暴露 `memory_store` 工具**。模型不知道记忆是怎么写的。 |
 * | 系统自动调用 | 每轮 `turn-stopping` 自动跑，不需要用户触发 |
 * | 用会话的模型 API | 从 `agent/request` 拿 `provider`/`model`，走 `ctx.llm.stream()`。不引入第二套凭据 |
 *
 * ## 成本控制：闸门 → 抽取
 *
 * 每轮都调模型会失控。所以分两层：
 *
 *   1. **闸门（免费）**：`extraction-rules.gate()` 用词形规则判断本轮有没有
 *      值得记的信号。没有就跳过，零 token。
 *   2. **抽取（花钱）**：闸门通过才调模型。
 *
 * 于是成本按"有信号的轮次"计，不按"会话长度"计。
 *
 * ## 兜底：模型不可用时用规则
 *
 * 规则抽取是粗的（只按句式切、不理解语义），但它免费、离线、确定性。
 * 三态纪律要求此时报 `degraded` —— 记忆在积累，但质量不如模型抽取。
 *
 * ## 为什么只发增量而不是复放会话前缀
 *
 * DSH 自己的 compaction 把摘要指令接在整个会话前缀之后，让辅助调用命中
 * 前缀缓存（`dsh-compaction-basic` 的 `summarizer.js` 明确写了这个意图）。
 * 那条路对 compaction 是对的——它只在压力大时跑一次。
 *
 * 但对**每轮都可能跑**的记忆抽取，它有致命问题：缓存 miss（TTL 过期、
 * 前缀恰好变了）时，一次请求就是几十万 token。而"前缀变了"恰好是我们最
 * 该省钱的时刻。
 *
 * 所以本模块只发本轮新增内容（通常 1–5k token）：成本可预测、不依赖缓存
 * 状态、失败影响面小。
 *
 * @module
 */

import { unavailableFromError } from '../../contracts/index.js'
import { reasonOf, withDeadline } from '../shared/math.js'
import { MAX_BODY_CHARS, MAX_ITEMS, buildExtractionPrompt, buildPromptSuffix, clipConversation, parseExtractionResult } from './prompt.js'
import { ruleExtract, toStoreEntries } from './rules.js'
import { isPureCredential, redactSecrets } from '../shared/sanitize.js'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'llmExtraction'

/**
 * 从流式响应里收集文本。
 *
 * DSH 的 `ctx.llm.stream()` 产出 `text-delta` / `usage` / `finish` 等 chunk。
 * 只累加 `text-delta`，并在 `finish` 带 error 时抛错——**不吞掉失败**，
 * 否则上层会把"模型调用失败"误当成"模型认为没有值得记的内容"。
 *
 * @param {AsyncIterable<any>} stream
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export async function collectStreamText(stream, timeoutMs = 20_000) {
  /** @type {string[]} */
  const parts = []
  /** @type {unknown} */
  let failure = null

  const consume = (async () => {
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      const node = /** @type {{ kind?: unknown, delta?: unknown, text?: unknown, failure?: unknown }} */ (chunk)
      if (node.kind === 'text-delta') {
        const delta = typeof node.delta === 'string' ? node.delta : typeof node.text === 'string' ? node.text : ''
        if (delta.length > 0) parts.push(delta)
        continue
      }
      if (node.kind === 'finish') {
        if (node.failure !== undefined && node.failure !== null) failure = node.failure
        break
      }
    }
  })()

  await withDeadline(consume, timeoutMs, () => new Error(`extraction stream exceeded ${timeoutMs}ms`))
  if (failure !== null) {
    throw new Error(`extraction stream failed: ${reasonOf(failure)}`)
  }
  return parts.join('')
}

/**
 * 抽取器：把一轮的会话文本变成记忆条目并写入。
 */
export class Extractor {
  /**
   * @param {object} options
   * @param {any} options.memory MemoryService
   * @param {(options: { provider: string, model: string, messages: unknown[] }) => AsyncIterable<any>} options.stream
   * @param {() => { provider: string, model: string } | null} options.route
   * @param {(level: string, message: string, detail?: unknown) => void} options.log
   * @param {number} [options.timeoutMs]
   * @param {boolean} [options.allowRuleFallback]
   * @param {() => { scope: string, scopeKey: string }} [options.scopeProvider]
   *   作用域来源。默认不提供时用 `store_memory` 的按类型默认值。
   * @param {(record: Record<string, unknown>) => void} [options.onDecision]
   *   写入闸门四态的记账回调（门面用它写遗忘日志）。
   */
  constructor(options) {
    this.memory = options.memory
    this.stream = options.stream
    this.route = options.route
    this.log = options.log
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.allowRuleFallback = options.allowRuleFallback !== false
    this.scopeProvider = options.scopeProvider
    /** @type {'llm'|'rule'|'none'} 最近一次抽取实际走的路径。 */
    this.lastPath = 'none'
    /** @type {number} */
    this.llmCalls = 0
    /** @type {number} */
    this.ruleCalls = 0
    /** @type {number} */
    this.failures = 0
    /** @type {number} */
    this.stored = 0
    /** @type {string | null} */
    this.lastError = null
    /** @type {number} 被脱敏处理过的条数（纯凭据整条跳过 + 夹带替换）。 */
    this.redacted = 0
    /** @type {Record<string, number>} 各类凭据的命中次数。 */
    this.redactedKinds = {}
    /** @type {Record<string, number>} 写入闸门四态的累计次数。 */
    this.gateCounts = { ACCEPT: 0, MERGE: 0, DEFER: 0, DROP: 0 }
    /** @type {((record: Record<string, unknown>) => void) | undefined} 四态记账回调。 */
    this.onDecision = options.onDecision
  }

  /**
   * 抽取一轮。**永不抛错**——抽取失败不该影响会话。
   *
   * @param {object} input
   * @param {number} input.turn
   * @param {string} input.text 本轮累积的会话文本（已通过闸门）。
   * @returns {Promise<{ path: 'llm'|'rule'|'none', stored: number, reason?: string }>}
   */
  async extract(input) {
    const route = this.route()
    if (route === null) {
      // 没有路由信息：说明还没收到过 agent/request。用规则兜底。
      return this.fallback(input, 'no routed provider/model is known yet (agent/request has not fired)')
    }

    const prompt = `${buildExtractionPrompt()}\n${clipConversation(input.text)}\n${buildPromptSuffix()}`
    let output
    try {
      this.llmCalls += 1
      output = await collectStreamText(
        this.stream({
          provider: route.provider,
          model: route.model,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        }),
        this.timeoutMs,
      )
    } catch (error) {
      this.failures += 1
      this.lastError = reasonOf(error)
      this.log('warn', 'dsh-level-memory LLM extraction failed; falling back to rules', error)
      return this.fallback(input, this.lastError)
    }

    const parsed = parseExtractionResult(output)
    if (parsed.rejected.length > 0) {
      this.log('warn', 'dsh-level-memory LLM extraction dropped some items', parsed.rejected)
    }
    if (parsed.items.length === 0) {
      // 模型成功但认为没有值得记的 —— 这是**正常结果**，不是失败。
      this.lastPath = 'llm'
      return { path: 'llm', stored: 0 }
    }

    const stored = this.store(parsed.items, input.turn, 'llm')
    this.lastPath = 'llm'
    return { path: 'llm', stored }
  }

  /**
   * 规则兜底。
   * @param {{ turn: number, text: string }} input
   * @param {string} reason
   * @returns {{ path: 'rule'|'none', stored: number, reason?: string }}
   */
  fallback(input, reason) {
    if (!this.allowRuleFallback) {
      this.lastPath = 'none'
      return { path: 'none', stored: 0, reason }
    }
    this.ruleCalls += 1
    const extracted = ruleExtract({ text: input.text, turn: input.turn })
    if (extracted.items.length === 0) {
      this.lastPath = 'none'
      return { path: 'none', stored: 0, reason }
    }
    const stored = this.store(extracted.items, input.turn, 'rule')
    this.lastPath = 'rule'
    return { path: 'rule', stored, reason }
  }

  /**
   * 写入抽取结果。
   *
   * 单条失败不影响其余（内容寻址让重复写入变成幂等去重）。
   *
   * @param {readonly { kind: string, body: string }[]} items
   * @param {number} turn
   * @param {'llm'|'rule'} extractor
   * @returns {number} 实际写入条数。
   */
  store(items, turn, extractor) {
    const entries = toStoreEntries(items.slice(0, MAX_ITEMS), { turn, extractor })
    // 作用域由门面给出（会话隔离默认开启时一律写进 session 作用域）。
    // 不在这里推断：隔离是**用户要的边界**，它优先于按类型推断的默认值。
    const scope = typeof this.scopeProvider === 'function' ? this.scopeProvider() : undefined
    let written = 0
    for (const entry of entries) {
      // ── 脱敏：写入前的最后一道 ──────────────────────────────
      //
      // 记忆会被注入 prompt、落进 sqlite、进审计日志、可能被导出。一旦里面
      // 有一条 API key，它就沿着这条链散开了。而"会话里出现过 key"是常态：
      // 用户贴配置、命令输出里有 `Bearer ...`、`.env` 被读出来。
      //
      // 判定分两级：纯凭据整条跳过（它除了密钥没有信息量），夹带的就地替换。
      if (isPureCredential(entry.body)) {
        this.redacted += 1
        continue
      }
      const redaction = redactSecrets(entry.body.slice(0, MAX_BODY_CHARS))
      if (redaction.hits.length > 0) {
        this.redacted += 1
        for (const hit of redaction.hits) {
          this.redactedKinds[hit] = (this.redactedKinds[hit] ?? 0) + 1
        }
      }
      try {
        const result = this.memory.store_memory({
          body: redaction.text,
          kind: /** @type {any} */ (entry.kind),
          source: entry.source,
          turn: entry.turn,
          ...(scope === undefined ? {} : { scope: scope.scope, scopeKey: scope.scopeKey }),
        })
        // 写入闸门的决定**四态全部留痕**——包括 ACCEPT。
        // 只记拒绝的话，事后无法回答"这条记忆是怎么进来的"。
        const decision = typeof result.decision === 'string' ? result.decision : (result.deduplicated ? 'MERGE' : 'ACCEPT')
        this.gateCounts[decision] = (this.gateCounts[decision] ?? 0) + 1
        if (typeof this.onDecision === 'function') {
          try {
            this.onDecision({
              decision,
              reason: typeof result.reason === 'string' ? result.reason : '',
              addr: result.addr,
              kind: entry.kind,
              turn: entry.turn,
              extractor,
              ...(result.reinforceCount === undefined ? {} : { reinforceCount: result.reinforceCount }),
              ...(result.sightings === undefined ? {} : { sightings: result.sightings }),
            })
          } catch {
            // 记账失败不影响写入本身。
          }
        }
        if (decision === 'ACCEPT') written += 1
      } catch (error) {
        this.log('warn', 'dsh-level-memory could not store one extracted memory', error)
      }
    }
    this.stored += written
    return written
  }

  /** 诊断信息。 */
  describe() {
    const route = this.route()
    return {
      path: this.lastPath,
      route: route === null ? null : `${route.provider}/${route.model}`,
      llmCalls: this.llmCalls,
      ruleCalls: this.ruleCalls,
      failures: this.failures,
      stored: this.stored,
      redacted: this.redacted,
      redactedKinds: { ...this.redactedKinds },
      ...(this.lastError === null ? {} : { lastError: this.lastError }),
      note: 'extraction reuses the session route; only turns that pass the free signal gate cost a model call',
    }
  }
}

/** @type {Extractor | null} */
let active = null

/**
 * 取当前激活的抽取器。
 * @returns {Extractor | null}
 */
export function getActive() {
  return active
}

/**
 * 激活。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, reuseRoute?: boolean, timeoutMs?: number } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const host = /** @type {any} */ (ctx)
    const memory = host.memory
    if (memory === null || memory === undefined) {
      return { state: 'unavailable', reason: 'llmExtraction requires an open memory database' }
    }

    // 模型不可用：不该完全停摆，用规则兜底并如实报 degraded。
    if (typeof host.llmStream !== 'function') {
      if (typeof host.route !== 'function') {
        return {
          state: 'unavailable',
          reason:
            'llmExtraction needs either ctx.llm.stream (to reuse the session route) or a session route to fall back from; ' +
            'neither is available in this composition',
        }
      }
      // 没有 stream 但有路由：仍然可以尝试（stream 可能由门面另行注入）。
      return {
        state: 'unavailable',
        reason: 'llmExtraction needs ctx.llm.stream to call the session model; the LLM service is not available in this composition',
      }
    }

    active = new Extractor({
      memory,
      stream: host.llmStream,
      route: typeof host.route === 'function' ? host.route : () => null,
      log: ctx.log,
      timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : 20_000,
      allowRuleFallback: true,
      // 会话隔离：作用域由门面决定，feature 只如实使用。
      ...(typeof host.writeScope === 'function' ? { scopeProvider: host.writeScope } : {}),
      // 写入闸门四态的记账：门面用它写遗忘日志。
      ...(typeof host.onDecision === 'function' ? { onDecision: host.onDecision } : {}),
    })

    if (cfg.reuseRoute === false) {
      return {
        state: 'degraded',
        reason:
          'reuseRoute is false but no dedicated route is configured; extraction falls back to the current session route',
      }
    }
    return { state: 'ok' }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {
  active = null
}

// 提示词与解析是纯函数，从本模块统一导出，方便调用方与测试只用一处入口。
export {
  buildExtractionPrompt,
  buildPromptSuffix,
  parseExtractionResult,
  clipConversation,
  MAX_INPUT_CHARS,
  MAX_ITEMS,
  MAX_BODY_CHARS,
} from './prompt.js'

/**
 * 每会话串行队列。
 *
 * ## 为什么串行
 *
 * 1. 抽取要读"本轮新增的会话文本"，并发的两轮可能读到同一段；
 * 2. 记忆写入是**取代链**语义（同 kind 的新写入会把旧的标 `superseded`），
 *    并发写入会让取代顺序不确定。
 *
 * ## 为什么超容时丢最旧的
 *
 * 新的一轮比旧的一轮更有价值：旧轮的内容多半已经在后续轮次里被重复提及，
 * 而新的内容还没被覆盖。
 */
export class ExtractionQueue {
  /**
   * @param {object} options
   * @param {(job: { turn: number, text: string }) => Promise<void>} options.run
   * @param {number} [options.capacity]
   */
  constructor(options) {
    this.run = options.run
    this.capacity = options.capacity ?? 4
    /** @type {{ turn: number, text: string }[]} */
    this.pending = []
    this.running = false
    this.dropped = 0
    this.processed = 0
    this.failed = 0
    this.stopped = false
  }

  /**
   * 投递一个任务。**同步返回**，永不阻塞调用方。
   * @param {{ turn: number, text: string }} job
   */
  enqueue(job) {
    if (this.stopped) return
    this.pending.push(job)
    while (this.pending.length > this.capacity) {
      this.pending.shift()
      this.dropped += 1
    }
    void this.drain()
  }

  /** 串行消费队列。 */
  async drain() {
    if (this.running || this.stopped) return
    this.running = true
    try {
      while (this.pending.length > 0 && !this.stopped) {
        const job = /** @type {{ turn: number, text: string }} */ (this.pending.shift())
        try {
          await this.run(job)
          this.processed += 1
        } catch {
          // 单个任务失败不终止队列——队列是"尽力而为"的通道。
          this.failed += 1
        }
      }
    } finally {
      this.running = false
    }
  }

  /** 停止（幂等）：清空待处理项，不再启动新任务。 */
  stop() {
    this.stopped = true
    this.pending = []
  }

  /** 统计。 */
  stats() {
    return {
      pending: this.pending.length,
      processed: this.processed,
      dropped: this.dropped,
      failed: this.failed,
      running: this.running,
    }
  }
}
