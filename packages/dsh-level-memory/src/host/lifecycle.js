/**
 * 会话生命周期判定（规范 §5）。
 *
 * 本模块只回答一个问题：**此刻允许发起哪些任务？** 它不发起任务、不排队、
 * 不重试，也不持有任何定时器。所有判定都由「当前时刻 vs 持久化的到期时刻」
 * 现算得出。
 *
 * ## 为什么不用 `setTimeout` / `setInterval`
 *
 * 规范 §5.1 与本设计 §15.1 V4 的结论是：**定时器跨系统休眠的可靠性无任何
 * 文档承诺**。进程被挂起、机器睡眠或宿主暂停事件循环时，长定时器可能根本不
 * 触发，或触发时刻与预期间隔巨大。若把「5 分钟收尾窗口结束」压在定时器上，
 * 一次休眠就会让判定失准：要么该停的没停（继续消耗额度），要么该清的没清。
 *
 * 因此这里改为**事件 + 持久到期时刻**：
 *
 *   - 会话转 `idle` 时算出 `deadline = now() + idleWindowMs` 并交给调用方
 *     持久化；
 *   - 之后每次需要判定时，拿 `now()` 与 `deadline` 直接比较。
 *
 * 代价是收尾**不保证准点**，只在下一次事件到来时执行；这符合规范：收尾的
 * 目的是清除中间状态，而非准时执行。收益是「进程重启 / 跨休眠后仍正确」——
 * 见下方 `store.load()` 的恢复逻辑。
 *
 * ## 为什么收尾任务集合是这个顺序
 *
 * 规范 §5.1 规定的优先级是：**清标记 → 审核 → 落盘**，并把「可重来者」丢弃。
 * 对应到任务类别：
 *
 *   1. `finish`  —— 清除全部「修改中」标记（完成或标记异常）。必须最先做，
 *      否则后续任何写盘都会与残留标记冲突（§8）。
 *   2. `review`  —— 执行「已提交但未审核」的审核。审核结果决定摘要/草稿能否
 *      成立，故必须先于落盘。
 *   3. `summary` —— 落盘已生成的摘要与技能草稿。放在最后：它依赖前两步的
 *      产物，且写入本身是最终状态。
 *
 * `extract`（抽取）与 `retrieve`（检索）**不在**收尾集合内：二者都是可丢弃、
 * 下一轮重做的动作，会话已停时做它们纯属浪费额度。技能类任务
 * （`skill-curate` / `skill-optimize`）同样不属于收尾，一律不在窗口内发起。
 *
 * ## 不重试
 *
 * 规范 §5.2：失败**不得**自动重试，唯一触发条件是用户顶层会话再次运行。本
 * 模块不含任何重试逻辑；「会话不动就不做事」完全由 `canStart` 的到期判定
 * 表达——过期后对任何类别返回 `false`，且状态不再自行变化。
 *
 * ## 时钟契约
 *
 * 注入的 `now()` **主契约返回 ISO 8601 字符串**，与本项目其余模块一致
 * （`memory-core/src/docs/store.js` 注入的即 `() => new Date().toISOString()`）。
 * 内部一律 `Date.parse(now())` 归一化为毫秒后再做算术与比较；数字毫秒仅为兼容。
 * 解析失败必须抛 `TypeError`——绝不允许带着 `NaN` 运行，因为 `NaN` 比较恒为
 * `false`，会让「已过期」永远判不出来。
 *
 * @module host/lifecycle
 */

/**
 * 默认收尾窗口长度：5 分钟（规范 §5.1「停止未满 5 分钟」）。
 * @type {number}
 */
export const IDLE_WINDOW_MS = 5 * 60 * 1000

/**
 * 收尾类任务，**固定且有序**（规范 §5.1）。顺序即执行优先级：
 * 清标记 → 审核 → 落盘。详见模块头注释。
 *
 * @type {readonly string[]}
 */
export const FINISH_TASKS = Object.freeze(['finish', 'review', 'summary'])

/**
 * 生命周期状态快照。
 *
 * @typedef {object} LifecycleState
 * @property {boolean} active `true` 表示会话运行中（`running`）。
 * @property {string} [deadline] 仅 `idle` 时有值，ISO 8601 到期时刻。
 * @property {boolean} expired 是否已越过 `deadline`。
 */

/**
 * 注入的持久化端口。由调用方决定落盘位置（文件、sqlite、内存皆可）。
 *
 * @typedef {object} LifecycleStore
 * @property {() => ({ deadline?: string } | undefined)} load
 *   读回上次持久化的状态；无记录时返回 `undefined`。
 * @property {(state: { deadline?: string }) => void} save
 *   持久化状态；`deadline` 缺省表示「无到期时刻」。
 */

/**
 * @typedef {object} LifecycleOptions
 * @property {() => string | number} now 注入时钟。**主契约为 ISO 8601 字符串**
 *   （与本项目其余模块一致，例如 `memory-core/src/docs/store.js` 的
 *   `() => new Date().toISOString()`）；数字毫秒仅为兼容旧调用方。**必须**提供。
 * @property {number} [idleWindowMs] 收尾窗口长度，默认 {@link IDLE_WINDOW_MS}。
 * @property {LifecycleStore} store 持久化端口。
 */

/**
 * 可选任务类别。
 *
 * @typedef {'extract' | 'summary' | 'skill-curate' | 'skill-optimize'
 *   | 'retrieve' | 'review' | 'finish'} TaskKind
 */

/**
 * 创建一个会话生命周期判定器。
 *
 * @param {LifecycleOptions} options
 * @returns {{
 *   onStatus: (status: 'running' | 'idle') => void,
 *   onEvent: () => void,
 *   deadline: () => string | undefined,
 *   canStart: (task: { kind: TaskKind }) => boolean,
 *   finishTasks: () => TaskKind[],
 *   state: () => LifecycleState,
 * }}
 */
export function createLifecycle(options) {
  const { now, idleWindowMs = IDLE_WINDOW_MS, store } = options ?? {}

  // `now` 必须显式注入：若默认真实时钟，测试就无法确定性地验证「推进越过
  // deadline」的判定，而这条判据正是本模块的全部价值所在。宁可启动即失败。
  if (typeof now !== 'function') {
    throw new TypeError('createLifecycle 需要注入 now(): 不允许默认真实时钟（会破坏确定性测试）')
  }
  // 持久化必须是调用方注入的能力。没有它就无法实现「重启后仍正确」。
  if (!store || typeof store.load !== 'function' || typeof store.save !== 'function') {
    throw new TypeError('createLifecycle 需要注入 store: { load(), save() }')
  }
  if (!Number.isFinite(idleWindowMs) || idleWindowMs <= 0) {
    throw new RangeError('idleWindowMs 必须是正有限数')
  }

  /** @type {boolean} 会话是否运行中（`running`）。 */
  let active = false
  /** @type {string | undefined} idle 时的持久到期时刻（ISO 8601）。 */
  let deadline = undefined

  // 从持久化恢复：进程重启后，旧 deadline 立即生效，**不需要等任何定时器**。
  // 这是对 §15.1 V4（定时器跨休眠不可靠）的直接对策：判定只看持久时刻。
  const restored = store.load()
  if (restored && typeof restored.deadline === 'string') {
    const restoredMs = Date.parse(restored.deadline)
    if (Number.isFinite(restoredMs)) {
      // 有可用的旧到期时刻 ⇒ 上次是 idle 状态，按 idle 恢复。
      active = false
      deadline = restored.deadline
    } else {
      // 损坏的 deadline 不猜：当作无记录，退回默认（运行中）。
      active = true
      deadline = undefined
    }
  } else {
    // 无持久化记录：视为新会话，默认运行中。
    active = true
    deadline = undefined
  }

  /**
   * 把当前状态写回持久化端口。仅在状态**真的变化**时由转移函数调用。
   * `deadline` 缺省即「无到期时刻」，故 `{ }` 表示清空。
   */
  function persist() {
    if (deadline === undefined) {
      store.save({})
    } else {
      store.save({ deadline })
    }
  }

  /**
   * 读取注入时钟并归一化为毫秒数。
   *
   * **主契约是 ISO 8601 字符串**——本项目统一约定 `now()` 返回
   * `new Date().toISOString()`（见 `memory-core/src/docs/store.js` 的
   * `options.now ?? (() => new Date().toISOString())`）。数字毫秒仅为兼容旧调用方。
   *
   * 无论哪种形态都**只解析一次**再参与算术/比较，因为直接操作原始值会制造
   * 两类静默错误：
   *   - ISO 字符串 `+ idleWindowMs` 变成字符串拼接 → `new Date(...)` 得 Invalid Date；
   *   - ISO 字符串直接 `>= deadlineMs` 恒为 `false` → 收尾窗口永不触发。
   *
   * 解析失败（`NaN`）**必须**抛出，绝不带着 NaN 继续：NaN 的任何比较都是
   * `false`，会让 `expired` 永远为 false，用户已离开而系统仍在活动。
   *
   * @returns {number} 毫秒时间戳
   */
  function readNowMs() {
    const value = now()
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new TypeError('now() 返回了非有限数字；主契约是 ISO 8601 字符串，数字仅为兼容')
      }
      return value
    }
    if (typeof value === 'string') {
      const ms = Date.parse(value)
      if (!Number.isFinite(ms)) {
        throw new TypeError(
          `now() must return an ISO 8601 string，实际得到不可解析的值: ${JSON.stringify(value)}`,
        )
      }
      return ms
    }
    throw new TypeError(
      `now() must return an ISO 8601 string（或兼容的数字毫秒），实际类型: ${typeof value}`,
    )
  }

  /**
   * 判定当前是否已越过 deadline。**纯比较**，不注册任何定时器。
   *
   * 边界取 `>=`：规范「停止满 5 分钟」即不得发起，故正好到点即算过期。
   * 比较必须是**数字对数字**（`readNowMs()` vs `Date.parse(deadline)`），
   * 不得让 ISO 字符串直接与数字比较——那恒为 false，是静默错误。
   *
   * @returns {boolean}
   */
  function isExpired() {
    if (deadline === undefined) return false
    const deadlineMs = Date.parse(deadline)
    if (!Number.isFinite(deadlineMs)) return true // 万一损坏，按过期处理，宁停不停
    return readNowMs() >= deadlineMs
  }

  return {
    /**
     * 接收会话状态变更。转 `idle` 时**必须**计算并持久化 deadline。
     *
     * @param {'running' | 'idle'} status
     */
    onStatus(status) {
      if (status === 'running') {
        active = true
        deadline = undefined
        persist()
        return
      }
      if (status === 'idle') {
        active = false
        // 先归一化时钟再算：now() 可能是 ISO 字符串，直接 `+ idleWindowMs`
        // 会变成字符串拼接（`'...Z300000'`）而抛 RangeError。
        const nowMs = readNowMs()
        deadline = new Date(nowMs + idleWindowMs).toISOString()
        // 规范 §5.1：转空闲即记录到期时刻并持久化，供重启/跨休眠后比对。
        persist()
        return
      }
      throw new TypeError(`未知会话状态: ${String(status)}`)
    },

    /**
     * 任意会话事件到达——表示会话仍活跃。
     *
     * 必须把状态从 `idle` 重置回 `running` 并**清除** deadline（持久化同步
     * 反映），否则过期判定会误杀刚恢复的会话。
     */
    onEvent() {
      active = true
      deadline = undefined
      persist()
    },

    /** @returns {string | undefined} 当前的持久到期时刻。 */
    deadline() {
      return deadline
    },

    /**
     * 此刻是否允许发起某类任务。
     *
     * - `running`：全部允许；
     * - `idle` 未过期：仅收尾类（`finish` / `review` / `summary`）；
     * - `idle` 已过期：一律 `false`（会话不动就不做事，也不重试）。
     *
     * @param {{ kind: TaskKind }} task
     * @returns {boolean}
     */
    canStart(task) {
      // 运行中：对所有类别放行。
      if (active) return true
      // idle 且已过期：连收尾都不做，避免用户已离开仍消耗额度。
      if (isExpired()) return false
      // idle 且未过期：只做收尾类，其余（含 extract / retrieve）丢弃，下一轮重做。
      return FINISH_TASKS.includes(task?.kind)
    },

    /**
     * 收尾窗口内允许的任务类别，按固定优先级排列（`finish` → `review` →
     * `summary`）。已过期时为空数组——窗口关闭后不再做任何事。
     *
     * @returns {TaskKind[]}
     */
    finishTasks() {
      if (!active && isExpired()) return []
      return [...FINISH_TASKS]
    },

    /** @returns {LifecycleState} 当前状态快照。 */
    state() {
      return {
        active,
        ...(deadline === undefined ? {} : { deadline }),
        expired: isExpired(),
      }
    },
  }
}
