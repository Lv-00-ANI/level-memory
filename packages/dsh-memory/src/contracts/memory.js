/**
 * 三段式记忆接口契约（对齐 harness 规格 06-记忆系统 B6）。
 *
 * ## 与规格的对齐，以及一处显式偏离
 *
 * B6 要求 `recall` **必须是确定性的**（六条静态禁项：不读挂钟、不依赖遍历
 * 顺序、不依赖哈希种子、可复跑 `r1 === r2`）。本实现完全遵守，但不满足于
 * 「口头承诺」，而是把确定性落成**可机械验证**的形式：
 *
 *   - 排序键全部显式：`(score desc, statusRank asc, createdSeq desc, addr asc)`；
 *   - 返回值携带 `digest = sha256(canonicalJson({hits, missKeys, tier, model, dim}))`；
 *   - 调用方两次调用比对 `digest` 即可验证确定性，无需读代码审计。
 *
 * **显式偏离**：向量档的确定性是**有条件的**——同一模型版本 + 同一维度下
 * 才可复跑。因此 `digest` 的输入刻意包含 `embeddingModel` 与 `dim`：换模型
 * 即 digest 变化，**不会静默给出「看起来一样」的结果**。这比假装确定更诚实。
 *
 * ## 三个接口
 *
 *   recall  纯读，确定性，可复跑
 *   store   写，rev 由系统分配，内容寻址，幂等
 *   forget  标 tombstone（**不是**物理删除，见 B7）
 *
 * @module
 */

/** 检索档位。`hybrid` 表示向量与 FTS 同时生效。 */
export const RecallTier = /** @type {const} */ ({
  FTS: 'fts',
  API: 'api',
  LOCAL: 'local',
  HYBRID: 'hybrid',
})

/**
 * 召回查询。
 *
 * `asOf` 必须**显式取值**：缺省时取「当前写入水位」（`MAX(rev)`），而**不是**
 * 挂钟时间。这是 B6 P3「`as_of` 显式传入，不许取当前时间」的落法。它保证
 * 「重放到第 N 次写入时的召回结果」是稳定可比的。
 *
 * @typedef {object} RecallQuery
 * @property {string} query 查询文本。
 * @property {string[]} [keys] 要求命中的结构化键（`kind` 值或 `mem://` 地址）。
 *   未命中的键进入结果的 `missKeys`——这是 B6 要求的「缺什么」可见性。
 * @property {typeof import('./status.js').MEMORY_SCOPES[number]} scope 主作用域。
 * @property {string} scopeKey 作用域键（session 用 sessionId，workspace 用路径，global 用 ''）。
 * @property {number} k 返回条数上限（1..100）。
 * @property {number} [asOf] 逻辑时间点（`rev` 水位）；缺省取当前水位。
 * @property {number} [timeoutMs] 硬截止；超时返回已有结果并标记 `timedOut`。
 * @property {string} [sessionKey] 用于展开更内层作用域（可选）。
 * @property {string} [workspaceKey] 用于展开更内层作用域（可选）。
 */

/**
 * 一条召回命中的记忆。
 *
 * `score` 是**该方法自己的可比分数**（bm25 / cosine / 混合），只用于同一
 * 次查询内的排序，**不承诺跨查询可比**。这一点必须写在契约里，否则上层会
 * 拿两次不同查询的 score 做比较，得出错误结论。
 *
 * @typedef {object} MemoryHit
 * @property {string} addr `mem://dsh-plugin/<16hex>`
 * @property {string} kind 记忆类型。
 * @property {string} body 正文原文。
 * @property {number} rev 写入序号（全局单调）。
 * @property {string} status 记忆状态。
 * @property {number} score 本次查询的分数（仅本次查询内可比）。
 * @property {number} weight 衰减后权重（decay 关闭时恒为 1）。
 * @property {Record<string, unknown>} source 出处（`{turn,seq,sessionId}` 或 `{kind:'user'}`）。
 * @property {string} scope 记忆作用域。
 * @property {string} scopeKey 作用域键。
 * @property {string} [snippet] 命中片段（FTS 档提供，可高亮）。
 */

/**
 * 召回结果。
 *
 * @typedef {object} RecallResult
 * @property {MemoryHit[]} hits 命中列表（已按确定性规则排序）。
 * @property {string[]} missKeys 请求了但没命中的键。
 * @property {string} digest `sha256(canonicalJson({hits, missKeys, tier, model, dim}))`。
 * @property {typeof RecallTier[keyof typeof RecallTier]} tier
 *   **实际生效**的检索档（不是配置里写的档——配置写 `api` 但降级到 `fts`
 *   时，这里是 `fts`）。这是三态纪律在召回上的落法。
 * @property {boolean} timedOut 是否触到硬截止。
 * @property {number} asOf 本次查询实际使用的逻辑时间点。
 */

/**
 * 写入一条记忆。
 *
 * `rev` 由 store 分配、**不接受调用方给值**（B6.6）。`addr` 由
 * `addrOf(kind, normBody)` 计算，调用方不可指定——这是内容寻址的必然结果，
 * 也让去重天然成立（重复写入返回 `deduplicated: true` 而不是报错）。
 *
 * `readset` 是 W2 的「显式读集声明」：写下这条记忆时读过哪些地址。它让
 * 「这条记忆是怎么来的」可追溯，也是 harness R1–R5 判定的输入。
 *
 * @typedef {object} StoreEntry
 * @property {string} body 正文（原文；内部归一化后计算地址）。
 * @property {typeof import('./kind.js').MEMORY_KINDS[number]} kind 记忆类型。
 * @property {typeof import('./status.js').MEMORY_SCOPES[number]} [scope]
 *   作用域，缺省取 `KIND_POLICY[kind].defaultScope`。
 * @property {string} [scopeKey] 作用域键，缺省由调用方上下文推导。
 * @property {Record<string, unknown>} [source] 出处，缺省 `{kind:'user'}`。
 * @property {number} [confidence] 置信度 0..1，缺省 1.0。
 * @property {string[]} [readset] 读取过哪些地址才写下这条（W2）。
 * @property {number} [turn] 写入时的轮次（用于衰减与排序，缺省 0）。
 * @property {number} [seq] 写入时的会话 seq（用于排序，缺省 0）。
 */

/**
 * 写入结果。
 *
 * `inverse()` 是**幂等**的回滚：把这条记忆标为 `tombstoned`。提供它是为了
 * 让上层（审计回放、失败补偿）可以安全地撤销一次写入。幂等很关键：补偿逻辑
 * 在异常路径上可能执行多次。
 *
 * @typedef {object} StoreResult
 * @property {number} rev 本次写入分配的 rev。
 * @property {string} addr 记忆地址。
 * @property {string} digest `sha256(canonicalJson(entry))`（B6 要求的写后摘要）。
 * @property {boolean} deduplicated 是否命中了已存在的同内容记忆。
 * @property {string[]} superseded 本次被取代掉的旧地址列表（有序）。
 * @property {() => Promise<void>} inverse 幂等回滚。
 */

/**
 * 遗忘目标：按地址，或按（类型 + 作用域）批量。
 *
 * B6 的语义是「**遗忘后检索不到**」，**不是**物理删除（B7）。本实现标
 * `tombstoned`，原文保留在库里（原则 11：会话历史与记忆长期保留）。
 *
 * 为什么不做物理删除：物理删除会破坏审计链（I8），而「证明真的删干净了」
 * 在本地文件系统层面本来就不可证（B7 原文）。**与其假装做到了，不如明确
 * 只做到「检索不到」。**
 *
 * @typedef {{ addr: string } | { kind: typeof import('./kind.js').MEMORY_KINDS[number], scope: typeof import('./status.js').MEMORY_SCOPES[number], scopeKey: string }} ForgetTarget
 */

/**
 * 遗忘结果。
 *
 * @typedef {object} ForgetResult
 * @property {number} forgotten 被标 tombstone 的条数。
 * @property {string[]} addrs 被标 tombstone 的地址（有序）。
 * @property {string} digest `sha256(canonicalJson({addrs}))`，用于「忘了什么」的可验证见证。
 */

export {}
