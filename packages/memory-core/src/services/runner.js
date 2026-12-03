/**
 * 模型服务运行器 —— 七个模型服务的统一编排层。
 *
 * ## 这一层做什么、不做什么
 *
 * 只做四件事：**组装请求、限制并发、归类失败、记录待重试**。
 *
 * 它不读盘、不写盘、不认识"文档层 / 工作区 / 技能"这些概念——所有副作用
 * （把输出落到文件、写"修改中标记"、写审计）都由**调用方注入**。这样它既能
 * 在测试里被完整驱动，也能被两条前端（原生插件 / MCP）复用而不带上存储假设。
 *
 * ## 三条来自规范的前提（§3）
 *
 * - **P1**：模型经宿主 LLM 接口调用，插件不持有凭据 —— 所以 `llm` 由外部
 *   注入，本层不碰密钥、不碰网络。
 * - **P2**：调用**不是会话子代理**，历史由插件自行管理 —— 见下文
 *   "为什么每次调用独立 messages"。
 * - **P3**：只在用户会话活跃时发起调用 —— 所以本层**没有常驻定时器**；重试
 *   只能由调用方在"会话再次运行"时显式触发（`retryPending()`）。
 *
 * ## 为什么每次调用独立 messages（P2 / §4.2）
 *
 * 会话子代理会把每次往返都写进**用户的会话历史**，造成三个后果：每轮凭空多出
 * 无关对话；prompt 前缀被改动使缓存命中率下降；高频调用把会话撑长。
 *
 * 规范因此要求插件自管历史。但"自管"**不等于"共享"**：一旦七个服务共享同一份
 * 消息数组，B 服务就会看到 A 服务的输入输出——既污染判断，也让缓存前缀随无关
 * 服务的调用而抖动。规范推论是"模型调用没有共享上下文，每个服务必须自包含"，
 * 所以这里**每次 `run` 都重新造一个 `messages` 数组**（新数组、新对象、零引用
 * 外泄），两次调用之间不可能有任何残留。
 *
 * ## 为什么不得自动重试（§5.2）
 *
 * 自动重试会让"用户已经停止、系统仍在持续消耗"——额度不足时尤其致命，因为
 * **重试本身也在烧配额**。规范给的判据是"失败记录携带'下次会话运行时重试'的
 * 标记"，而**不是**定时器。所以 `run` 一旦失败就**立即返回**
 * `{ ok: false, reason, retryOn: 'next-session-run' }`，并把任务挂进待重试表，
 * **绝不**在这里循环再打一次上游；唯一的重试入口是 `retryPending()`，且必须由
 * 调用方在会话再次运行时显式调用。
 *
 * ## 并发上限（§5.3）
 *
 * 同时进行的上游流不超过 `concurrency`（默认 2）。理由不是性能而是正确性：
 * 各服务的输出都要落到文件上，并发过多会让"修改中标记"互相冲突。这里用一个
 * 计数信号量把 `stream` 的**实际并发**卡住——注意只有"真正开始消费流"才算占
 * 额度，排队中的调用不占。
 *
 * @module services/runner
 */

/**
 * 七个模型服务的名字（§4.1）。
 *
 * 顺序即规范表格顺序。这张表是**唯一权威**：`run` / `setRoute` 只接受这里
 * 出现的名字，写错立刻抛 `TypeError`，避免把拼写错误静默地当成一个"新服务"。
 */
export const SERVICE_NAMES = Object.freeze([
  'extract',
  'summary',
  'skill-curate',
  'skill-optimize',
  'retrieve',
  'review',
  'finish',
])

// ═══════════════════════════════════════════════════════════════════════
// 失败分类
// ═══════════════════════════════════════════════════════════════════════

/**
 * 额度类失败的判定串（§5.2 "额度不足"）。
 *
 * 规范原文是"消息含 token/额度/quota/insufficient"，故这里用**子串**匹配。
 * 已知代价：`unexpected token` 这类解析错误也会命中 `token`（见交付说明的
 * "规范没写清"）。这里严格照条文实现，不擅自改变判据。
 */
const QUOTA_PATTERN = /token|额度|quota|insufficient/i

/**
 * 中断类失败的判定串（§5.2 "上游中断或超时"）。
 *
 * `abort` 覆盖 `aborted`/`ABORT_ERR` 一类文案；`timeout`/`超时` 覆盖超时；
 * `中断` 覆盖中文文案。真正的 `AbortError` 由 {@link isAbortLike} 先一步识别。
 */
const INTERRUPT_PATTERN = /abort|中断|timeout|超时/i

/**
 * 取错误里的可读文案。
 *
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  if (typeof error === 'string') return error
  if (error !== null && typeof error === 'object') {
    const message = /** @type {{ message?: unknown }} */ (error).message
    if (typeof message === 'string') return message
  }
  return String(error)
}

/**
 * 是不是一个"被取消"的错误。
 *
 * 只认强信号（`name === 'AbortError'` / `code === 'ABORT_ERR'` / 数字 `20`），
 * 不靠文案猜——文案会被本地化、会被上游改写。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isAbortLike(error) {
  if (error === null || typeof error !== 'object') return false
  const candidate = /** @type {{ name?: unknown, code?: unknown }} */ (error)
  if (candidate.name === 'AbortError') return true
  if (candidate.code === 'ABORT_ERR' || candidate.code === 20) return true
  return false
}

/**
 * 把上游抛出的异常归类成四种 `reason` 之一。
 *
 * 四类（§5.2）：
 *
 * | reason | 判据 |
 * |---|---|
 * | `quota` | 消息含 `token` / `额度` / `quota` / `insufficient` |
 * | `interrupted` | `AbortError` / 中断 / timeout / 超时 |
 * | `unparsable` | **不从这里出**——它是"流跑完却没有有效 text-delta"，见 {@link execute} |
 * | `unknown` | 以上都不是 |
 *
 * 顺序有意义：先认强信号的 abort，再看额度，最后才用文案兜中断。这样
 * `name: 'AbortError'` 不会被一句夹带 "quota" 的文案误判成额度失败。
 *
 * @param {unknown} error
 * @returns {'quota' | 'interrupted' | 'unknown'}
 */
function classifyFailure(error) {
  if (isAbortLike(error)) return 'interrupted'
  const message = messageOf(error)
  if (QUOTA_PATTERN.test(message)) return 'quota'
  if (INTERRUPT_PATTERN.test(message)) return 'interrupted'
  return 'unknown'
}

/**
 * 造一个 `AbortError` 形状的错误。
 *
 * 用于"调用方 signal 已中止"但上游未必会主动抛错的情形——本层自己判定中断，
 * 使行为不依赖上游是否遵守 `signal`。
 *
 * @returns {Error}
 */
function createAbortError() {
  const error = new Error('调用被取消（signal 已中止）')
  error.name = 'AbortError'
  return error
}

// ═══════════════════════════════════════════════════════════════════════
// 信号量（并发上限）
// ═══════════════════════════════════════════════════════════════════════

/**
 * 一个极简的计数信号量。
 *
 * ## 为什么不用"递减到 0 再唤醒"的写法
 *
 * 那种写法有一个经典竞态：`release()` 先把 `active` 减一、再唤醒等待者，而被
 * 唤醒的等待者要等下一个微任务才把 `active` 加回去。在这段空隙里，一个**新**
 * 的 `acquire()` 会看到 `active < max`，抢走本应属于等待者的名额，于是实际并发
 * 可能短暂超过上限。
 *
 * 这里改成**名额原地转交**：有等待者时 `release()` 不减 `active`，直接把名额
 * 交给队首（`active` 保持不变）。只有队列为空才真正减一。这样并发数严格封顶。
 *
 * @param {number} limit 上限；非法值回退为 1（避免 0 造成永久等待）。
 */
function createSemaphore(limit) {
  const max = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1
  let active = 0
  /** @type {Array<() => void>} */
  const waiters = []

  return {
    /**
     * 取一个名额；取不到就排队等转交。
     *
     * @returns {Promise<void>}
     */
    async acquire() {
      if (active < max) {
        active += 1
        return
      }
      // 名额由 release() 原地转交（转交时 active 不变），故这里不再自增。
      await new Promise((resolve) => {
        waiters.push(resolve)
      })
    },

    /** 归还名额：有等待者则转交，否则释放。 */
    release() {
      if (waiters.length > 0) {
        const next = waiters.shift()
        // 原名额直接转交，active 保持不变。
        if (next !== undefined) next()
        return
      }
      active -= 1
    },

    /** 当前已占用的名额数（≈ 真正在跑的上游流数）。 */
    activeCount() {
      return active
    },

    /** 当前排队等待名额的调用数。 */
    waitingCount() {
      return waiters.length
    },

    limit: max,
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 工厂
// ═══════════════════════════════════════════════════════════════════════

/**
 * 创建一个服务运行器。
 *
 * @param {object} options
 * @param {{ stream: (request: object, signal?: AbortSignal) => AsyncIterable<object> }} options.llm
 *   宿主 LLM 流式接口。`stream` 返回异步可迭代对象，`chunk` 形如
 *   `{ type: 'text-delta', text }` / `{ type: 'finish', ... }` / 其它（忽略）。
 * @param {() => string} [options.now] 时刻来源（注入，便于测试与审计）。缺省用 ISO 时间。
 * @param {number} [options.concurrency] 并发上限，默认 2（§5.3）。
 * @param {Record<string, { provider: string, model: string }>} [options.routes]
 *   每服务的显式路由。缺省表示复用会话路由（请求里不带 provider/model）。
 * @param {{ warn?: (message: string) => void, [key: string]: unknown }} [options.log]
 *   可选的日志出口；只用到 `warn`，任何日志失败都不得影响主流程。
 */
export function createServiceRunner({ llm, now, concurrency = 2, routes = {}, log } = {}) {
  if (llm === null || typeof llm !== 'object' || typeof llm.stream !== 'function') {
    throw new TypeError('createServiceRunner: llm.stream(request, signal) 必须是函数')
  }

  const clock = typeof now === 'function' ? now : defaultNow
  const sem = createSemaphore(concurrency)

  /**
   * 路由表：只放**显式**路由。查不到即"复用会话路由"。
   *
   * @type {Map<string, { provider: string, model: string }>}
   */
  const routeTable = new Map()
  for (const [service, route] of Object.entries(routes || {})) {
    if (route === undefined || route === null) continue
    assertService(service)
    routeTable.set(service, normalizeRoute(service, route))
  }

  /**
   * 运行期计数。
   *
   * `inFlight` 是**当前**真正在消费上游流的调用数；`completed` / `failed` 是
   * 所有执行尝试（含 `retryPending` 触发的）的累计结果。三者分开，是因为
   * "现在在干什么"与"历史上成功多少次"回答的是不同问题。
   */
  const state = { inFlight: 0, completed: 0, failed: 0 }

  /**
   * 待重试表：失败任务挂在这里等"下次会话运行"。
   *
   * 用 Map 而非数组，是为了按 id 精确删除（重试成功时）而不误删同 service 的
   * 其它条目。`pendingRetries` 的读数直接取 `pending.size`——它是**当前值**，
   * 不是累计失败数。
   *
   * @type {Map<string, {
   *   id: string,
   *   service: string,
   *   prompt: string,
   *   reason: string,
   *   enqueuedAt: string | null,
   *   attempts: number,
   *   claimed: boolean,
   * }>}
   */
  const pending = new Map()
  let nextPendingId = 1

  /**
   * 等待 `inFlight` 归零的 `drain` 回调集合。
   *
   * @type {Set<() => void>}
   */
  const drainWaiters = new Set()

  // ── 小工具 ─────────────────────────────────────────────────────────

  /** 缺省时刻来源。 */
  function defaultNow() {
    return new Date().toISOString()
  }

  /**
   * 取时刻；`now` 抛错也不得让主流程失败。
   *
   * @returns {string | null}
   */
  function safeNow() {
    try {
      return String(clock())
    } catch {
      return null
    }
  }

  /**
   * 校验服务名。
   *
   * @param {unknown} service
   * @returns {asserts service is string}
   */
  function assertService(service) {
    if (typeof service !== 'string' || !SERVICE_NAMES.includes(service)) {
      throw new TypeError(`未知的服务名：${String(service)}（可选：${SERVICE_NAMES.join(', ')}）`)
    }
  }

  /**
   * 校验并规整一条路由。
   *
   * @param {string} service
   * @param {unknown} route
   * @returns {{ provider: string, model: string }}
   */
  function normalizeRoute(service, route) {
    if (route === null || typeof route !== 'object') {
      throw new TypeError(`setRoute(${service}): route 必须是 { provider, model } 或 null`)
    }
    const candidate = /** @type {{ provider?: unknown, model?: unknown }} */ (route)
    if (typeof candidate.provider !== 'string' || candidate.provider.length === 0) {
      throw new TypeError(`setRoute(${service}): provider 必须是非空字符串`)
    }
    if (typeof candidate.model !== 'string' || candidate.model.length === 0) {
      throw new TypeError(`setRoute(${service}): model 必须是非空字符串`)
    }
    return { provider: candidate.provider, model: candidate.model }
  }

  /**
   * 校验 prompt。
   *
   * @param {unknown} prompt
   * @returns {asserts prompt is string}
   */
  function assertPrompt(prompt) {
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new TypeError('run: prompt 必须是非空字符串')
    }
  }

  /**
   * 组请求。
   *
   * ## 为什么在这里新造 messages
   *
   * 见模块头"为什么每次调用独立 messages"：`messages` 必须是**每次全新**的数组，
   * 且不把任何引用交出去给下一次调用复用。下面的对象字面量每次执行都产生新的
   * 数组与新的嵌套对象，从结构上杜绝了跨调用残留。
   *
   * ## 路由（§4.3）
   *
   * 有显式路由时请求**必须**含 `provider` + `model`；没有时**不得**含这两个
   * 字段——它们的缺席正是"复用会话路由"的表达方式。
   *
   * @param {string} service
   * @param {string} prompt
   * @returns {object}
   */
  function buildRequest(service, prompt) {
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
    const route = routeTable.get(service)
    if (route !== undefined) {
      return { provider: route.provider, model: route.model, messages }
    }
    return { messages }
  }

  /**
   * 记一条失败日志。日志出口缺失或抛错都不影响返回。
   *
   * @param {string} service
   * @param {string} reason
   */
  function warnFailure(service, reason) {
    if (log && typeof log.warn === 'function') {
      try {
        log.warn(`[service-runner] ${service} 调用失败：${reason}；已挂入待重试（下次会话运行时补做）`)
      } catch {
        // 日志不得影响主流程。
      }
    }
  }

  /**
   * 把失败任务挂进待重试表。
   *
   * @param {{ service: string, prompt: string, reason: string }} task
   */
  function enqueueRetry(task) {
    const id = `p${nextPendingId}`
    nextPendingId += 1
    pending.set(id, {
      id,
      service: task.service,
      prompt: task.prompt,
      reason: task.reason,
      enqueuedAt: safeNow(),
      attempts: 0,
      claimed: false,
    })
  }

  /** `inFlight` 归零时通知所有 `drain` 等待者。 */
  function notifyDrain() {
    if (state.inFlight !== 0) return
    const waiters = [...drainWaiters]
    drainWaiters.clear()
    for (const waiter of waiters) waiter()
  }

  // ── 执行（受信号量约束）────────────────────────────────────────────

  /**
   * 真正打一次上游流。**不重试、不写盘、不碰状态计数**（除 inFlight）。
   *
   * @param {{ service: string, prompt: string, signal?: AbortSignal }} task
   * @returns {Promise<{ ok: true, text: string } | { ok: false, reason: string }>}
   */
  async function execute({ service, prompt, signal }) {
    // 请求在排队前就按当次路由快照组好，保证一次调用只对应一种路由配置。
    const request = buildRequest(service, prompt)

    await sem.acquire()
    state.inFlight += 1
    try {
      // 排队期间 signal 可能已被中止：别浪费一次上游调用。
      if (signal !== undefined && signal.aborted) throw createAbortError()

      const stream = llm.stream(request, signal)
      let text = ''
      for await (const chunk of stream) {
        if (signal !== undefined && signal.aborted) throw createAbortError()
        if (
          chunk !== null &&
          typeof chunk === 'object' &&
          /** @type {{ type?: unknown }} */ (chunk).type === 'text-delta'
        ) {
          const piece = /** @type {{ text?: unknown }} */ (chunk).text
          // 只接受非空字符串正文；空串/非字符串不算"有效 text-delta"。
          if (typeof piece === 'string' && piece.length > 0) text += piece
        }
        // `finish` 与其它 chunk 一律忽略——本层只关心正文。
      }

      if (text.length === 0) {
        // 流正常结束却一个有效 text-delta 都没有：这就是 §5.2 的"返回不可解析"。
        return { ok: false, reason: 'unparsable' }
      }
      return { ok: true, text }
    } catch (error) {
      return { ok: false, reason: classifyFailure(error) }
    } finally {
      state.inFlight -= 1
      sem.release()
      notifyDrain()
    }
  }

  // ── 对外接口 ───────────────────────────────────────────────────────

  /**
   * 跑一次服务调用。
   *
   * 失败**不**在这里重试（§5.2）：只归类、挂待重试、返回带 `retryOn` 的失败。
   *
   * @param {{ service: string, prompt: string, signal?: AbortSignal }} task
   * @returns {Promise<{ ok: true, text: string } | { ok: false, reason: string, retryOn: 'next-session-run' }>}
   */
  async function run({ service, prompt, signal } = /** @type {any} */ ({})) {
    assertService(service)
    assertPrompt(prompt)

    const outcome = await execute({ service, prompt, signal })
    if (outcome.ok) {
      state.completed += 1
      return { ok: true, text: outcome.text }
    }

    state.failed += 1
    enqueueRetry({ service, prompt, reason: outcome.reason })
    warnFailure(service, outcome.reason)
    // `retryOn` 是给调用方的**标记**，不是"稍后自动重试"的暗示（§5.2）。
    return { ok: false, reason: outcome.reason, retryOn: 'next-session-run' }
  }

  /**
   * 当前的诚实的计数快照。
   *
   * @returns {{ inFlight: number, completed: number, failed: number, pendingRetries: number }}
   */
  function stats() {
    return {
      inFlight: state.inFlight,
      completed: state.completed,
      failed: state.failed,
      // 当前还挂着、等下次会话运行重试的条数；不是累计失败数（否则重试成功也不会下降）。
      pendingRetries: pending.size,
    }
  }

  /**
   * 唯一的重试入口（§5.2）。**只能由调用方在会话再次运行时调用。**
   *
   * 并发语义：内部走 {@link execute}，因此重试同样受信号量约束；`Promise.all`
   * 只是收集结果，不会突破并发上限。
   *
   * 重试仍失败的任务**留在**待重试表（下次会话再试），不会在这里死循环。
   *
   * @returns {Promise<{ retried: number, ok: number, failed: number }>}
   */
  async function retryPending() {
    /** @type {Array<any>} */
    const batch = []
    for (const entry of pending.values()) {
      if (!entry.claimed) {
        entry.claimed = true
        batch.push(entry)
      }
    }
    if (batch.length === 0) return { retried: 0, ok: 0, failed: 0 }

    let ok = 0
    let failedCount = 0
    await Promise.all(
      batch.map(async (entry) => {
        entry.attempts += 1
        // 不沿用原始的 signal：它多半已经随上一轮会话结束而中止，沿用它只会立刻失败。
        const outcome = await execute({ service: entry.service, prompt: entry.prompt, signal: undefined })
        if (outcome.ok) {
          state.completed += 1
          pending.delete(entry.id)
          ok += 1
          return
        }
        state.failed += 1
        entry.reason = outcome.reason
        entry.claimed = false // 仍等下一次会话运行；不自动重排。
        failedCount += 1
        warnFailure(entry.service, outcome.reason)
      }),
    )
    return { retried: batch.length, ok, failed: failedCount }
  }

  /**
   * 运行期改路由。`route` 传 `null`/`undefined` 表示退回"复用会话路由"。
   *
   * @param {string} service
   * @param {{ provider: string, model: string } | null} route
   */
  function setRoute(service, route) {
    assertService(service)
    if (route === null || route === undefined) {
      routeTable.delete(service)
      return
    }
    routeTable.set(service, normalizeRoute(service, route))
  }

  /**
   * 收尾窗口：等待 `inFlight` 归零（§5.1）。
   *
   * 超时返回 `{ ok: false, pending }`，**不抛错、也不杀在跑的调用**——收尾的目的
   * 是"等一等"，不是"强行掐断"。超时后在跑的调用继续跑完，调用方可稍后再 drain。
   *
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<{ ok: true, pending: 0 } | { ok: false, pending: number }>}
   */
  async function drain({ timeoutMs = 5000 } = {}) {
    if (state.inFlight === 0) return { ok: true, pending: 0 }

    return new Promise((resolve) => {
      let settled = false
      /**
       * @param {{ ok: true, pending: 0 } | { ok: false, pending: number }} result
       */
      const finish = (result) => {
        if (settled) return
        settled = true
        drainWaiters.delete(onEmpty)
        clearTimeout(timer)
        resolve(result)
      }
      const onEmpty = () => finish({ ok: true, pending: 0 })
      const wait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
      const timer = setTimeout(() => finish({ ok: false, pending: state.inFlight }), wait)
      // 不让 drain 的超时器把进程撑住（Node 专有；浏览器/别的运行时没有则跳过）。
      if (typeof timer.unref === 'function') timer.unref()
      drainWaiters.add(onEmpty)
    })
  }

  return { run, stats, retryPending, setRoute, drain }
}
