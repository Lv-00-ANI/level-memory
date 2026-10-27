/**
 * 统一数据模型 —— 全栈唯一的记录定义。
 *
 * ## 这个模块的地位
 *
 * 它是整条链的**地基**：`dsh-level-memory`（原生前端）与 `memory-mcp`（MCP 前端）
 * 都读写同一种记录；`content` / `index` / `classify` / `retrieve` / `inject`
 * 各层都只认这里的形状。
 *
 * 所以它必须满足三条：
 *
 * 1. **零依赖**：只允许 `node:*` 与相对导入，否则别人装不动它；
 * 2. **不依赖上层**：`contract` 不得 import `content`/`index`/`retrieve` 等
 *    （依赖方向由 `test/architecture` 守护）；
 * 3. **纯数据 + 纯函数**：没有副作用，没有 IO，容易测。
 *
 * ## 两条正交的分类轴（设计 K2）
 *
 * | 轴 | 字段 | 回答 | 谁消费 |
 * |---|---|---|---|
 * | 生命周期 | `kind` | 这条记忆**是什么性质的陈述** | 衰减、取代、约束强度 |
 * | 检索分类 | `facets` | 这条记忆**关于什么** | FCA 概念定位、子树过滤 |
 *
 * 两者同时存在不是重复：一条"构建用 pnpm"是 `kind=fact` +
 * `facets=[domain:build, tool:pnpm]`；一条"别用 npm"是 `kind=preference` +
 * `facets=[domain:build, tool:npm, polarity:negative]`。
 *
 * 合并成一套必丢一样：
 * - 只剩 `kind` → 检索没有偏序可用（"所有关于构建的记忆"无法表达）；
 * - 只剩 `facets` → 衰减与取代没有策略依据（preference 与 task_state 寿命不同，
 *   那是 `kind` 的知识）。
 *
 * @module contract/types
 */

// ══════════════════════════════════════════════════════════════════
// 闭集：枚举与常量
// ══════════════════════════════════════════════════════════════════

/**
 * 记忆的**性质**（生命周期轴）。
 *
 * 这五个值来自插件的既有设计，每个都对应一组生命周期参数（衰减半衰期、
 * 取代策略、注入临界度）。**不要**把它当检索标签用——那是 `facets` 的事。
 *
 * @typedef {'fact' | 'preference' | 'decision' | 'pitfall' | 'task_state'} MemoryKind
 */
export const MEMORY_KINDS = Object.freeze(
  /** @type {const} */ (['fact', 'preference', 'decision', 'pitfall', 'task_state']),
)

/**
 * 记忆的**生命周期状态**。
 *
 * | 状态 | 含义 | 是否注入 | 是否删除数据 |
 * |---|---|---|---|
 * | `active` | 正常有效 | ✅ | — |
 * | `superseded` | 被新版本取代 | ❌ | 否（保留链） |
 * | `tombstoned` | 被用户主动遗忘 | ❌ | 否（保留墓碑） |
 * | `expired` | 衰减到阈值以下 | ❌ | 否（可被整理复活） |
 *
 * **纪律**：任何"看不见"的状态都**不删数据**。删数据是单独的、需要显式授权的
 * 维护操作，不能由日常流程触发。
 *
 * @typedef {'active' | 'superseded' | 'tombstoned' | 'expired'} MemoryStatus
 */
export const MEMORY_STATUSES = Object.freeze(
  /** @type {const} */ (['active', 'superseded', 'tombstoned', 'expired']),
)

/**
 * 作用域 —— 记忆"给谁看"。
 *
 * | 值 | 含义 | `scope_key` 是什么 |
 * |---|---|---|
 * | `session` | 只在本会话可见（默认） | 会话 id |
 * | `workspace` | 本工作区所有会话可见 | 工作区绝对路径（规范化） |
 *
 * 已修（P1-6）：`workspace` 的 scope_key 现在落盘的是 HMAC 派生别名
 * （`sc_<32hex>`），密钥在 `<home>/.scope-key`（0600，不随记忆库导出）。
 * 明文路径不再出现在 sqlite 或 markdown 里。
 *
 * 密钥丢失的后果是"用新路径查不到旧记忆"（表现为搜索不到，不是数据损坏），
 * `memory_stats.scopeKey` 会如实报 `degraded` 并给出受影响条数。
 * | `global` | 任何会话可见 | 空串 |
 *
 * @typedef {'session' | 'workspace' | 'global'} MemoryScope
 */
export const MEMORY_SCOPES = Object.freeze(/** @type {const} */ (['session', 'workspace', 'global']))

/**
 * 目光状态 —— 对应 FCA 里的"要素 / 概念"之分。
 *
 * - `up`：已被分类捕获（有 `facets`，有 `concept_id`），参与概念格；
 * - `none`：**要素**（未分类）。没有 `facets`，不入格，不参与分类内检索。
 *
 * **要素是合法状态，不是失败**（源设计 D5-c）。忘掉分类、删掉分类、从未分类，
 * 都是允许的；数据仍然存在，仍可被文本检索命中。
 *
 * @typedef {'up' | 'none'} Gaze
 */
export const GAZES = Object.freeze(/** @type {const} */ (['up', 'none']))

/** 检索通道闭集。 */
export const CHANNELS = Object.freeze(
  /** @type {const} */ (['exact', 'fca', 'lexical', 'vector']),
)

/** 注入段闭集（I 设计的五个位置）。 */
export const SEGMENT_IDS = Object.freeze(/** @type {const} */ (['P', 'R', 'S0', 'S1', 'SLOT']))

/** 注入算子闭集。 */
export const INJECTION_OPS = Object.freeze(
  /** @type {const} */ (['TAIL_APPEND', 'APPEND_SYSTEM', 'S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE', 'RETROACTIVE_INSERT']),
)

// ══════════════════════════════════════════════════════════════════
// 记录形状
// ══════════════════════════════════════════════════════════════════

/**
 * 一条记忆的完整记录。
 *
 * 这是**内容层 + 生命周期 + 检索分类**的合并视图；实际存储时
 * - 正文（`body`）落 markdown 文件，
 * - 其余字段落 frontmatter，
 * - 索引层是它的**派生投影**（可删可重建）。
 *
 * @typedef {object} MemoryRecord
 * @property {string} memory_id 全局唯一、不可变。形如 `mem_<26 位 ULID>`。
 * @property {number} version 从 1 起，只增不减。同一 id 的每次内容变更 +1。
 * @property {string} body 正文（纯文本，markdown 语法）。**不参与** `content_hash` 之外的处理。
 * @property {MemoryKind} kind 生命周期轴。
 * @property {MemoryStatus} status 生命周期状态。
 * @property {string} content_hash `sha256(规范化的 (body, kind, facets, scope, scope_key))`。
 * @property {string[]} facets 受控属性原子（升序去重）。空数组 = 要素。
 * @property {Gaze} gaze 目光状态。`facets` 为空时**必须**是 `none`。
 * @property {string | undefined} concept_id 派生：`sha256(sorted facets)` 的短形式。要素为 `undefined`。
 * @property {string | undefined} label 人给概念起的名字，可空。**不参与身份**。
 * @property {MemoryScope} scope 作用域。
 * @property {string} scope_key 作用域键（见 {@link MemoryScope}）。
 * @property {string | undefined} superseded_by 取代者 id（`status='superseded'` 时必有）。
 * @property {number} weight 当前权重，`0..1`。衰减把它压低，强化把它抬回。
 * @property {number} reinforce_count 被重复提到的次数（MERGE 的结果）。
 * @property {boolean} pin 是否钉住（钉住则不衰减、优先注入）。
 * @property {boolean} sensitive 是否敏感（敏感项默认不进自动注入）。
 * @property {string[]} tags 自由标签（与 `facets` 不同：不受控、不参与格）。
 * @property {string[]} related 相关记忆 id。
 * @property {string | undefined} source_session 产生它的会话 id。
 * @property {Record<string, unknown> | undefined} source 来源追溯（抽取器 / 工具 / 迁移）。
 * @property {number} created_turn 产生它的会话轮次（0 表示未知）。
 * @property {string} created_at ISO 8601。
 * @property {string} updated_at ISO 8601。
 */

/**
 * 写入请求 —— 所有写入方（工具 / 抽取 / 整理 / 迁移）的统一入参。
 *
 * **为什么单独一个类型而不是直接收 `MemoryRecord`**：写入时有些字段是
 * **后端算出来的**（`memory_id`、`version`、`content_hash`、`concept_id`、
 * 时间戳），不该让调用方伪造。这里只收"调用方真的有资格决定"的字段。
 *
 * @typedef {object} WriteRequest
 * @property {string} body 正文。必填，非空（空白会被闸门拒绝）。
 * @property {MemoryKind} kind 生命周期轴。必填——**不允许缺省**（缺失就无法决定寿命策略）。
 * @property {string[] | undefined} facets 检索分类轴。可缺省 = 要素。
 * @property {string | undefined} label 概念名。可缺省。
 * @property {MemoryScope | undefined} scope 缺省 `session`。
 * @property {string | undefined} scope_key 缺省时由后端按会话补。
 * @property {number | undefined} confidence 调用方对这条内容的置信度 `0..1`。闸门用它决定 DEFER。
 * @property {boolean | undefined} bypassGate 跳过闸门（仅整理 / 迁移等**已经过判断**的路径可用）。
 * @property {string | undefined} source_session
 * @property {Record<string, unknown> | undefined} source
 * @property {number | undefined} created_turn
 * @property {string[] | undefined} tags
 * @property {boolean | undefined} pin
 * @property {boolean | undefined} sensitive
 */

/**
 * 写入决定 —— 四态闸门的输出。
 *
 * | 决定 | 含义 | 落盘 | 审计 |
 * |---|---|---|---|
 * | `accept` | 建一行新记录 | ✅ | ✅ |
 * | `merge` | 不建新行，强化既有行 | 只更新既有行 | ✅ |
 * | `defer` | 进观察期，复现则转正 | 进候选表 | ✅ |
 * | `drop` | 不落行 | ❌ | ✅（**必须**记） |
 *
 * `drop` 也进审计，理由：只记拒绝的话，事后无法回答"这条记忆是怎么进来的"。
 *
 * @typedef {object} WriteDecision
 * @property {'accept' | 'merge' | 'defer' | 'drop'} action
 * @property {string} reason 人读的理由。
 * @property {string} code 机器可读的原因码（见 `contract/errors` 的 `GATE_CODES`）。
 * @property {string | undefined} mergeInto `merge` 时的目标 `memory_id`。
 * @property {number | undefined} ttlTurns `defer` 时的观察期长度（轮）。
 * @property {Uncertainty | undefined} uncertainty
 *   这个判定的**不确定度**（U-P2-05）。
 *
 *   与 `action` 是**正交**的两个维度：`action` 回答"做了什么"，`uncertainty`
 *   回答"有多确定"。同样是 `accept`，有的来自结构性判据（凭据、样板话），
 *   有的来自一条可能不准的置信度，有的**根本没有信息**。
 *
 *   为什么不合成一个枚举：那会逼出"不完全接受"这种不存在的状态。
 *   四态是行为契约，不确定度是它旁边的一个读数。
 */

/**
 * 判定的不确定度。
 *
 * @typedef {object} Uncertainty
 * @property {'certain' | 'probable' | 'unsure' | 'unknown'} level
 *   - `certain`：判据是结构性的，不依赖猜测
 *   - `probable`：有置信度且过了阈值
 *   - `unsure`：置信度不足，进了观察期
 *   - `unknown`：**没有置信度输入**，只能按默认规则走
 * @property {string} basis 一句话说明依据（进审计，便于事后复核）。
 */

/**
 * 检索候选 —— 一条被召回的记忆及其打分证据。
 *
 * @typedef {object} Candidate
 * @property {string} memory_id
 * @property {number} version
 * @property {string} body
 * @property {MemoryKind} kind
 * @property {MemoryStatus} status
 * @property {number} score 融合后的总分。
 * @property {string[]} channels 命中的通道。
 * @property {Partial<Record<string, number>>} ranks 每个通道内的名次（用于审计与调参）。
 * @property {number} tokens token 估算（预算用）。
 */

/**
 * 检索结果。
 *
 * @typedef {object} SearchResult
 * @property {Candidate[]} candidates
 * @property {string} strategy_version 策略版本（便于对比不同算法）。
 * @property {string[]} channels 本次实际启用的通道。
 * @property {boolean} classified 是否做了 FCA 分类查询。
 * @property {string[]} concept_ids 命中的概念 id。
 * @property {number} took_ms
 */

/**
 * 段 —— 注入编译器输出的一个可落位单元。
 *
 * @typedef {object} Segment
 * @property {'P' | 'R' | 'S0' | 'S1' | 'SLOT'} id
 * @property {'harness' | 'memory'} owner 谁拥有这一段（`R` 归 harness）。
 * @property {'static' | 'session' | 'turn' | 'ephemeral'} stability
 * @property {string} content 已渲染的文本。
 * @property {string} hash `content` 的哈希 —— **缓存友好的判据就是它变不变**。
 * @property {number} tokens
 * @property {boolean} cacheable
 * @property {{ memory_id: string, version: number }[]} items 内容引用（审计据此重建）。
 */

/**
 * 降级记录 —— 请求了某个算子但做不到时，如实记下。
 *
 * **不静默降级**是硬约束：任何降级都要有 `requested`、`applied`、`reason`。
 *
 * @typedef {object} Degradation
 * @property {string} requested 请求的算子。
 * @property {string} applied 实际用的算子。
 * @property {string} reason 为什么降级。
 * @property {string | undefined} missingChannel 缺哪个通道。
 */

/**
 * 注入计划 —— 编译器的完整输出。
 *
 * @typedef {object} InjectionPlan
 * @property {string} injection_id 审计 id。
 * @property {string[]} ops 应用的算子序列。
 * @property {Degradation[]} degraded 降级记录（空数组 = 全部按请求做到）。
 * @property {Segment[]} segments
 * @property {string} text 拼接后的最终文本。
 * @property {number} tokens
 * @property {number} budget 预算上限。
 * @property {number} next_cursor 下一次的读取游标。
 * @property {'tail' | 'segment' | 'hook-tail'} delivery 投递方式。
 */

/**
 * 缓存上下文 —— **可选的** Z2 观测输入（设计 K3）。
 *
 * 只有能看见 `usage` 的前端（原生插件）才能提供；MCP 前端不提供，
 * 编译器据此走"保守模式"。**两种模式都必须正确**，只是优化程度不同。
 *
 * @typedef {object} CacheContext
 * @property {number | undefined} blockSize 已学到的缓存块粒度（token）。
 * @property {number | undefined} boundary 上次请求的尾部边界（token 偏移）。
 * @property {number | undefined} hitRatio 最近命中率 `0..1`。
 * @property {string | undefined} state 观测器状态（`NORMAL` / `LOW_CONFIDENCE` / ...）。
 */

/**
 * 前端能力位 —— 前端声明"我这条通道能干什么"，编译器据此选算子或降级。
 *
 * @typedef {object} CapacityBits
 * @property {boolean} tools 能注册工具
 * @property {boolean} instructions 能注入 server instructions（P 段）
 * @property {boolean} systemPromptSegment 能写系统提示段
 * @property {boolean} runtimeContext 能写运行时上下文快照
 * @property {boolean} hookContext 有钩子注入通道
 * @property {boolean} usage 能读 provider 用量（Z2 的前提）
 * @property {boolean} historyRewrite 能改写历史（`RETROACTIVE_INSERT` 的前提）
 * @property {boolean} replaceInPlace 能原地替换已有段（DSH 上为 **false**，见设计 §9）
 */

// ══════════════════════════════════════════════════════════════════
// 规范化与校验（纯函数，无 IO）
// ══════════════════════════════════════════════════════════════════

/**
 * 规范化 `facets`：去空白、去重、升序。
 *
 * **为什么必须排序**：概念 id 是 `hash(sorted facetes)`，顺序不同即 id 不同。
 * 排序保证"同一个属性集合 ⇒ 同一个概念"，这是 α 保结构（验收 A4）的前提。
 *
 * @param {readonly string[] | undefined} facets
 * @returns {string[]}
 */
export function normalizeFacets(facets) {
  if (facets === undefined || facets === null) return []
  /** @type {string[]} */
  const out = []
  const seen = new Set()
  for (const raw of facets) {
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (value.length === 0) continue
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  // 用码位序而非 locale 序：locale 依赖运行环境，会让不同机器算出不同 id。
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return out
}

/**
 * 规范化作用域键。
 *
 * 只有 `workspace` 需要路径规范化（Windows 上大小写与分隔符都会变，
 * 不规范化会让同一个工作区分裂成两个作用域）。
 *
 * @param {MemoryScope} scope
 * @param {string | undefined} scopeKey
 * @returns {string}
 */
export function normalizeScopeKey(scope, scopeKey) {
  if (scope === 'global') return ''
  if (scope === 'session') return (scopeKey ?? '').trim()
  // workspace：统一分隔符与大小写（Windows 不区分大小写；macOS 默认也不区分）。
  const raw = (scopeKey ?? '').trim().replace(/\\/g, '/')
  return raw.replace(/\/+$/, '').toLowerCase()
}

/**
 * 判断一条记录是不是"要素"（未分类）。
 *
 * 要素的判据就是 `facets` 为空 —— 与 FCA 的 `IsElement ↔ ¬HasUpper` 对应。
 *
 * @param {readonly string[]} facets
 * @returns {boolean}
 */
export function isElement(facets) {
  return facets.length === 0
}

/**
 * 校验并补全一条写入请求，返回规范化后的形态。
 *
 * 只做**形状校验**，不做业务判断（值不值得记是闸门的事，能不能落盘是存储的事）。
 *
 * @param {WriteRequest} request
 * @returns {WriteRequest} 规范化后的请求（新对象，不修改入参）。
 * @throws {TypeError} 形状不合法时抛错，消息里点名哪个字段、为什么。
 */
export function normalizeWriteRequest(request) {
  if (request === null || typeof request !== 'object') {
    throw new TypeError('write request must be an object')
  }

  const body = typeof request.body === 'string' ? request.body.trim() : ''
  if (body.length === 0) {
    throw new TypeError('write request.body must be a non-empty string')
  }

  if (!MEMORY_KINDS.includes(request.kind)) {
    throw new TypeError(
      `write request.kind must be one of ${MEMORY_KINDS.join(', ')}; got ${JSON.stringify(request.kind)}`,
    )
  }

  const scope = request.scope ?? 'session'
  if (!MEMORY_SCOPES.includes(scope)) {
    throw new TypeError(
      `write request.scope must be one of ${MEMORY_SCOPES.join(', ')}; got ${JSON.stringify(scope)}`,
    )
  }

  const facets = normalizeFacets(request.facets)
  const scopeKey = normalizeScopeKey(scope, request.scope_key)
  if (scope === 'session' && scopeKey.length === 0) {
    throw new TypeError('write request.scope_key is required when scope is "session"')
  }

  const confidence =
    request.confidence === undefined
      ? undefined
      : clamp01(request.confidence, 'write request.confidence')

  // ── 时间维度（U-P2-08）──
  //
  // 三件事必须分开，「事实何时为真」与「系统何时知道」是不同的问题：
  //
  // | 字段 | 回答 | 例 |
  // |---|---|---|
  // | `valid_from` | 这条事实从什么时候开始为真 | 2026-01 起构建改用 pnpm |
  // | `valid_until` | 到什么时候不再为真（`null` = 仍然有效） | 2026-09 又改回 npm |
  // | `believed_at` | **我们**什么时候知道它 | 2026-10-27 记下来的 |
  //
  // 混在一起的代价：一条 2020 年的事实今天才记下来，用 `created_at` 当
  // "有效期起点"会说"它 2026 年才成立"——那是错的。
  const validFrom = normalizeIsoDate(request.valid_from, 'valid_from')
  const validUntil = normalizeIsoDate(request.valid_until, 'valid_until')
  if (validFrom !== undefined && validUntil !== undefined && validUntil < validFrom) {
    throw new TypeError(
      `write request.valid_until (${validUntil}) must not be earlier than valid_from (${validFrom})`
    )
  }

  // 先把两个时间字段从原请求里**摘掉**，再按规范化结果放回。
  //
  // 为什么不能直接 `...request` 了事：那会把 `valid_from: ''` 这种"看似声明
  // 实则未声明"的原值带出去，于是记录里出现空串 —— 而空串在日期比较里
  // 比任何日期都小，`valid_from <= asOf` 会永远为真。
  // 这类"清不掉的原值"是最难查的一类 bug：字段在、值看着无害、语义全错。
  const { valid_from: _rawFrom, valid_until: _rawUntil, ...rest } = /** @type {any} */ (request)

  return {
    ...rest,
    body,
    kind: request.kind,
    facets,
    scope,
    scope_key: scopeKey,
    ...(confidence === undefined ? {} : { confidence }),
    ...(validFrom === undefined ? {} : { valid_from: validFrom }),
    ...(validUntil === undefined ? {} : { valid_until: validUntil }),
    tags: normalizeFacets(request.tags),
  }
}

/**
 * 把数值夹到 `0..1`。
 *
 * **`NaN` 与 `Infinity` 的处理刻意不同**：
 * - `NaN` → `0`（"算不出来"当作最低分，保守）；
 * - `±Infinity` → 夹到 1 / 0（"无穷大"是有效的大小关系，不该被压成 0）。
 *
 * 早前的缺陷记录里出现过 `clamp01(Infinity) === 0` 把满分项压成零分的 bug，
 * 这里把两种情况的语义分开写死。
 *
 * @param {number} value
 * @param {string} [label] 出错时用于定位。
 * @returns {number}
 */
export function clamp01(value, label = 'value') {
  const n = Number(value)
  if (Number.isNaN(n)) return 0
  if (n === Number.POSITIVE_INFINITY) return 1
  if (n === Number.NEGATIVE_INFINITY) return 0
  if (n < 0) return 0
  if (n > 1) return 1
  return n
}

/**
 * 规范化一个 ISO 日期（U-P2-08）。
 *
 * 接受 `YYYY-MM-DD` 与完整 ISO 时间戳两种写法，统一成**原样字符串**
 * （不做时区换算——那会把"某天"变成"某时刻"，语义变强了）。
 *
 * @param {unknown} value
 * @param {string} field 字段名（进错误信息）。
 * @returns {string | undefined}
 */
export function normalizeIsoDate(value, field) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new TypeError(`write request.${field} must be an ISO date string or undefined; got ${typeof value}`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  // 只做形状校验，不做语义校验（闰秒、月末这些留给调用方）。
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    throw new TypeError(
      `write request.${field} must look like YYYY-MM-DD or an ISO timestamp; got ${JSON.stringify(trimmed)}`
    )
  }
  return trimmed
}
