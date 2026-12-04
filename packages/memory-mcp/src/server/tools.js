/**
 * 工具表 —— 模型能调用的 11 个工具。
 *
 * ## 为什么工具表是这样设计的
 *
 * 三条原则（与设计 §7 一致）：
 *
 * 1. **参数校验在工具内做，不靠 schema**。schema 只用于让模型知道有什么参数；
 *    真正的校验在这里，因为 MCP 客户端的 schema 校验能力参差不齐。
 * 2. **业务错误抛 `MemoryError`**，由协议层转成 `isError: true` 的结果给模型看。
 * 3. **工具表冻结**（ADR-04）：不动态增删，否则 prompt 前缀从第一个变化的
 *    schema token 起失效。
 *
 * ## 与实验项目的差异
 *
 * 实验有 11 个工具，这里也是 11 个，但**语义对齐我们的统一后端**：
 * - 写入用 `content`（我们的正文）、`facets`、`kind`（实验没有 kind 轴）；
 * - 增加 `memory_gaze` 与 `memory_forget` 的墓碑语义（不删数据）；
 * - `memory_context` 用我们的注入编译器（段 + 预算 + 降级）。
 *
 * @module server/tools
 */

import { createHash } from 'node:crypto'

import { sliceUtf8 } from './bytes.js'

/**
 * `memory_read` 单次返回的字节上限（P1-4）。
 *
 * 为什么必须有上限：一条 10 KB 的记忆原样返回会**吃满上下文**，而模型
 * 没有任何办法知道"还有多少没看到"。4 KB 约 1300 汉字，覆盖绝大多数
 * 单条记忆；超出的部分按 offset 续读。
 */
const MEMORY_READ_MAX_BYTES = 4096

/** 硬上限：再大就不是"读一条记忆"而是"导数据"了。 */
const MEMORY_READ_HARD_MAX_BYTES = 65536

/**
 * 本地错误码常量。
 *
 * ## 为什么复制而不是 import core 的
 *
 * 工具表必须能在 **core 尚未解析出来时** 就被构造——那是 `doctor` 与
 * 参数校验单测的前提（见下面 `ToolArgsError` 的说明）。所以这里不能
 * 静态依赖 `@lv-00-ani/memory-core`。
 *
 * ## 代价与守卫
 *
 * 代价是同一语义有两份定义。所以 `test/tools-contract.spec.js` 有一条
 * 断言：**本表的每个值必须与 core 的 `ERR` 对应项逐字相等**。
 * 那一份是真源，这一份是镜像；镜像漂移会被测试抓住。
 *
 * 这正是"同一语义两处实现"的标准处理方式：**允许复制，但必须有一条
 * 测试把两份钉在一起**（缺陷记录里那条教训）。
 */
export const LOCAL_ERROR_CODES = Object.freeze({
  INVALID_REQUEST: 'E_INVALID_REQUEST',
  NOT_FOUND: 'E_NOT_FOUND',
  // CONCEPT_NOT_FOUND 已移出本表：它现在由 core 的 `getConcept()` 抛，
  // 工具层不需要自己复制一份（U-ERR-02）。
  //
  // 这张表里**只剩**那些"工具层自己产生、core 不产生"的码 ——
  // 那才是需要本地副本的理由。
})

/**
 * 参数错误 —— 带稳定错误码，协议层会把它转成 `isError: true` 的结果。
 *
 * 这里不直接依赖 core 的 `MemoryError`：工具表要在 core 尚未解析出来时
 * 也能被构造（便于单测覆盖参数校验），解码逻辑由协议层统一处理。
 */
class ToolArgsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolArgsError'
    this.code = LOCAL_ERROR_CODES.INVALID_REQUEST
  }
}

/**
 * 造一个参数错误。
 * @param {string} message
 * @returns {ToolArgsError}
 */
function argError(message) {
  return new ToolArgsError(message)
}

/**
 * 造一个"找不到"错误。
 *
 * 与参数错误分开：参数错说明"你调用方式不对"，找不到说明"调用没问题，
 * 但东西不在" —— 模型对这两种的应对完全不同。
 *
 * @param {string} message
 * @param {string} [code]
 * @returns {ToolArgsError}
 */
/**
 * 造一个"东西不在"的错误。
 *
 * 默认码是 `E_NOT_FOUND`（记忆不存在）。第二个参数还在，但
 * **概念不存在不再走它** —— 那个由 core 的 `getConcept()` 抛，
 * 因为它需要带概念 id 的 details（U-ERR-02）。
 */
function notFound(message, code = LOCAL_ERROR_CODES.NOT_FOUND) {
  const error = new ToolArgsError(message)
  error.code = code
  return error
}

/**
 * 由原子集合算概念 id。
 *
 * **必须与 core 的 `conceptIdOf` 同一算法**，否则 `memory_search` 传概念
 * 会永远查不到。core 的定义是 `c_` + `sha256(sorted atoms joined by 0x00)` 前 16 位，
 * 这里照抄同一份算法（不 import core 的原因见模块头）。
 *
 * 这是**唯一一处刻意的重复**，并且有测试交叉验证两侧结果一致。
 *
 * @param {readonly string[]} atoms
 * @returns {string}
 */
function conceptIdOf(atoms) {
  const key = [...atoms].sort().join('\u0000')
  return `c_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)}`
}

/**
 * 取可选字符串。
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @returns {string | undefined}
 */
function optionalString(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw argError(`${key} must be a string`)
  return value
}

/**
 * 取必填非空字符串。
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @returns {string}
 */
function requiredString(args, key) {
  const value = optionalString(args, key)
  if (value === undefined || value === '') throw argError(`${key} is required`)
  return value
}

/**
 * 取可选数字。
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @returns {number | undefined}
 */
function optionalNumber(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw argError(`${key} must be a number`)
  return value
}

/**
 * 取可选布尔。
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @returns {boolean | undefined}
 */
function optionalBoolean(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw argError(`${key} must be a boolean`)
  return value
}

/**
 * 取可选字符串数组。
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @returns {string[] | undefined}
 */
function optionalStringArray(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw argError(`${key} must be an array of strings`)
  }
  return /** @type {string[]} */ (value)
}

/** schema 片段：字符串。 */
const STRING = (description) => ({ type: 'string', description })
/** schema 片段：字符串数组。 */
const STRING_ARRAY = (description) => ({ type: 'array', items: { type: 'string' }, description })
/** schema 片段：数字。 */
const NUMBER = (description) => ({ type: 'number', description })
/** schema 片段：布尔。 */
const BOOLEAN = (description) => ({ type: 'boolean', description })

/**
 * 构建工具表。
 *
 * @param {object} service 统一后端服务（`MemoryService`）。
 * @param {object} options
 * @param {string} options.instructionsHash P 段哈希（进 context 结果，便于审计对账）。
 * @param {() => string | undefined} [options.resolveSession] 当前会话 id（钩子绑定）。
 * @param {() => Record<string, unknown>} [options.capacity] 前端能力位。
 * @returns {readonly any[]}
 */
export function buildTools(service, options) {
  /** 取会话 id：显式参数优先，其次钩子绑定。 */
  const sessionOf = (args) => optionalString(args, 'session') ?? options.resolveSession?.()

  /** 所有工具共用的 session 参数。 */
  const SESSION = STRING('Explicit session id (overrides the hook binding)')

  return Object.freeze([
    {
      name: 'memory_write',
      description:
        'Store a memory. Provide 3-8 facet atoms (namespace:value) to classify it as a concept; omit facets to keep it as an unclassified element. ' +
        'kind describes what sort of statement it is: fact | preference | decision | pitfall | task_state.',
      inputSchema: {
        type: 'object',
        properties: {
          content: STRING('Markdown content of the memory'),
          kind: {
            type: 'string',
            enum: ['fact', 'preference', 'decision', 'pitfall', 'task_state'],
            description: 'What sort of statement this is (drives decay and supersede policy)',
          },
          facets: STRING_ARRAY('Attribute atoms such as domain:build, tool:pnpm (omit to keep it an element)'),
          label: STRING('Optional human name for the concept'),
          tags: STRING_ARRAY('Free-form tags (not used for classification)'),
          pin: BOOLEAN('Always include this memory in the stable segment'),
          sensitive: BOOLEAN('Never auto-inject; explicit read only'),
          valid_from: STRING(
            'When the FACT became true (YYYY-MM-DD or an ISO timestamp). This is about the world, not about ' +
              'when we learned it: a 2020 fact recorded today should say valid_from: 2020-01-01.',
          ),
          valid_until: STRING(
            'When the FACT stopped being true (same formats). Omit while it is still true — an omitted ' +
              'valid_until means "not declared", not "forever".',
          ),
          session: SESSION,
        },
        required: ['content', 'kind'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const session = sessionOf(args)
        const result = service.write(
          {
            body: requiredString(args, 'content'),
            kind: /** @type {any} */ (requiredString(args, 'kind')),
            ...(optionalStringArray(args, 'facets') === undefined
              ? {}
              : {
                  // 入口**严格**：拼错的 facet 当场报 `E_INVALID_ATOM`，
                  // 而不是让它落盘成一条永远匹配不上的死属性。
                  // 校验逻辑在 core（`service.validateFacets`），工具层只负责调用。
                  facets: service.validateFacets(optionalStringArray(args, 'facets'), { strict: true }).valid,
                }),
            ...(optionalString(args, 'label') === undefined ? {} : { label: optionalString(args, 'label') }),
            ...(optionalStringArray(args, 'tags') === undefined ? {} : { tags: optionalStringArray(args, 'tags') }),
            ...(optionalBoolean(args, 'pin') === undefined ? {} : { pin: optionalBoolean(args, 'pin') }),
            ...(optionalBoolean(args, 'sensitive') === undefined ? {} : { sensitive: optionalBoolean(args, 'sensitive') }),
            // 时间维度（U-P2-08）：传下去由 core 校验与持久化。
            // 这里**不做**格式检查 —— 单一权威在 `normalizeWriteRequest`，
            // 两处各验一遍只会让两边慢慢分叉。
            ...(optionalString(args, 'valid_from') === undefined ? {} : { valid_from: optionalString(args, 'valid_from') }),
            ...(optionalString(args, 'valid_until') === undefined ? {} : { valid_until: optionalString(args, 'valid_until') }),
            scope: session === undefined ? 'global' : 'session',
            ...(session === undefined ? { scope_key: '' } : { scope_key: session }),
          },
          { turn: 0, ...(session === undefined ? {} : { session }) },
        )

        if (result.memory_id === undefined) {
          // 闸门拒绝不是错误：如实告诉模型"没记"，并给出原因，它可以调整措辞重试。
          return {
            stored: false,
            decision: result.decision.action,
            code: result.decision.code,
            reason: result.decision.reason,
          }
        }
        return {
          stored: true,
          decision: result.decision.action,
          memory_id: result.memory_id,
          version: result.version,
          ...(result.record?.concept_id === undefined ? {} : { concept_id: result.record.concept_id }),
        }
      },
    },
    {
      name: 'memory_read',
      description:
        'Read one memory by id, including its body, kind, facets and status. ' +
        'The body is capped at max_bytes (default 4096) so one long memory cannot eat the context; ' +
        'when that happens the result carries truncated: true, body_bytes (the full size) and next_offset, ' +
        'so call again with that offset instead of assuming you saw everything.',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          offset: {
            type: 'integer',
            description: 'Byte offset to start from (default 0). Pass next_offset from a truncated result to continue.',
          },
          max_bytes: {
            type: 'integer',
            description: `Maximum bytes of body to return (default ${MEMORY_READ_MAX_BYTES}, hard max ${MEMORY_READ_HARD_MAX_BYTES}).`,
          },
          session: SESSION,
        },
        required: ['memory_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const memoryId = requiredString(args, 'memory_id')
        const record = service.get(memoryId)
        if (record === undefined) throw notFound(`no memory with id ${memoryId}`)
        const requested = optionalNumber(args, 'max_bytes')
        const limit =
          requested === undefined
            ? MEMORY_READ_MAX_BYTES
            : Math.max(1, Math.min(Math.floor(requested), MEMORY_READ_HARD_MAX_BYTES))
        const window = sliceUtf8(String(record.body ?? ''), optionalNumber(args, 'offset') ?? 0, limit)
        return {
          ...record,
          body: window.text,
          // **如实报告**：不能让模型以为看到的就是全部的（P1-4）。
          truncated: window.truncated,
          body_bytes: window.total_bytes,
          offset: window.offset,
          ...(window.next_offset === null ? {} : { next_offset: window.next_offset }),
        }
      },
    },
    {
      name: 'memory_search',
      description:
        'Search memories. Combines keyword matching (Chinese bigram + BM25) with classification (concept lookup), then fuses the ranks. ' +
        'Use it when you need a decision, fact, preference or pitfall that may have been recorded earlier.',
      inputSchema: {
        type: 'object',
        properties: {
          query: STRING('Free-text or identifier query'),
          concept: STRING('Concept id to restrict to'),
          k: NUMBER('Max candidates (1-50, default 8)'),
          include_sensitive: BOOLEAN('Include sensitive memories'),
          asOf: STRING(
            'Only memories whose FACT was true at this moment (YYYY-MM-DD or ISO timestamp). ' +
              "Use it to ask 'what was the answer back then'.",
          ),
          believedBy: STRING(
            'Only memories we ALREADY knew by this moment. Combine with asOf when you need ' +
              "'what did we believe then' rather than 'what was true then'.",
          ),
          session: SESSION,
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const session = sessionOf(args)
        const concept = optionalString(args, 'concept')
        // 概念可以是 id，也可以是内涵描述——这里两种都接受：
        // 传的是 `c_<hex>` 就直连，否则当作原子集合算概念 id。
        const conceptIds = concept === undefined
          ? undefined
          : concept.startsWith('c_')
            ? [concept]
            : [conceptIdOf(concept.split(',').map((atom) => atom.trim()).filter(Boolean))]

        const result = service.recall({
          ...(optionalString(args, 'query') === undefined ? {} : { query: optionalString(args, 'query') }),
          ...(conceptIds === undefined ? {} : { conceptIds }),
          k: optionalNumber(args, 'k') ?? 8,
          ...(optionalBoolean(args, 'include_sensitive') === undefined
            ? {}
            : { includeSensitive: optionalBoolean(args, 'include_sensitive') }),
          ...(session === undefined
            ? {}
            : { scopes: [{ scope: 'session', scope_key: session }, { scope: 'global', scope_key: '' }] }),
          // 时间过滤（U-CAP-05）：只传下去，格式由 core 的 `normalizeIsoDate` 校验。
          ...(optionalString(args, 'asOf') === undefined ? {} : { asOf: optionalString(args, 'asOf') }),
          ...(optionalString(args, 'believedBy') === undefined ? {} : { believedBy: optionalString(args, 'believedBy') }),
        })

        return {
          strategy_version: result.strategy_version,
          channels: result.channels,
          classified: result.classified,
          took_ms: result.took_ms,
          hits: result.candidates.map((candidate) => ({
            memory_id: candidate.memory_id,
            kind: candidate.kind,
            body: candidate.body,
            status: candidate.status,
            score: Number(candidate.score.toFixed(4)),
            channels: candidate.channels,
          })),
        }
      },
    },
    {
      name: 'memory_context',
      description:
        'Compile an injection block (preamble + stable + relevant + slot) under a token budget. ' +
        'The memory system calls this automatically on the native side; use it here when you need to pull context yourself.',
      inputSchema: {
        type: 'object',
        properties: {
          query: STRING('What the current turn is about (used to pick relevant memories)'),
          concept: STRING('Concept id to restrict to'),
          budget_tokens: NUMBER('Token budget for this injection (default 600)'),
          session: SESSION,
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const session = sessionOf(args)
        const concept = optionalString(args, 'concept')
        const capacity = options.capacity?.() ?? {
          tools: true,
          instructions: true,
          systemPromptSegment: false,
          runtimeContext: false,
          hookContext: false,
          usage: false,
          historyRewrite: false,
          replaceInPlace: false,
        }
        const plan = service.compile({
          ...(optionalString(args, 'query') === undefined ? {} : { query: optionalString(args, 'query') }),
          ...(concept === undefined
            ? {}
            : { conceptIds: concept.startsWith('c_') ? [concept] : [conceptIdOf(concept.split(',').map((a) => a.trim()).filter(Boolean))] }),
          budget: optionalNumber(args, 'budget_tokens') ?? 600,
          capacity,
          ...(session === undefined ? {} : { session }),
        })
        return {
          text: plan.text,
          tokens: plan.tokens,
          budget: plan.budget,
          delivery: plan.delivery,
          degraded: plan.degraded,
          injection_id: plan.injection_id,
          instructions_hash: options.instructionsHash,
        }
      },
    },
    {
      name: 'memory_forget',
      description:
        'Forget a memory: it leaves search and injection, but the file and its history stay (append-only audit). ' +
        'Nothing is ever physically deleted by this call.',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          reason: STRING('Why it is being forgotten'),
          session: SESSION,
        },
        required: ['memory_id', 'reason'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const memoryId = requiredString(args, 'memory_id')
        const reason = requiredString(args, 'reason')
        const record = service.get(memoryId)
        if (record === undefined) throw notFound(`no memory with id ${memoryId}`)

        // 墓碑：内容文件保留，索引行移除（不可检索/不可注入）。
        //
        // 走 `service.forget()` 而不是直接 `index.remove()`：后者只删索引行，
        // markdown 的 frontmatter 仍写着 `status: active` —— 于是任何
        // "从 markdown 重建索引"的动作都会把它**复活**。
        // 而"存储真相是 markdown"正是本项目的设计前提，所以重建不是假想路径。
        const result = service.forget(memoryId, { reason })
        return {
          forgotten: result.forgotten,
          memory_id: memoryId,
          version: result.version,
          reason,
          files_kept: true,
        }
      },
    },
    {
      name: 'memory_lattice',
      description:
        'Inspect the concept lattice. Without arguments: sizes. vocabulary: attribute atoms with object counts. ' +
        'concept: one concept with its parents, children and member memories.',
      inputSchema: {
        type: 'object',
        properties: {
          concept: STRING('Concept id'),
          vocabulary: BOOLEAN('List attribute atoms with their object counts'),
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const engine = service.classifierEngine?.()
        if (engine === undefined || engine === null) {
          return { available: false, reason: 'the classifier is not built yet' }
        }
        const concept = optionalString(args, 'concept')
        if (optionalBoolean(args, 'vocabulary') === true) {
          return { available: true, vocabulary: engine.context.atomFrequencies() }
        }
        if (concept !== undefined) {
          // 走 `service.getConcept()` 而不是自己拼返回形状（U-ERR-02 落地）。
          //
          // 早先这里是 `engine.get()` + 五个字段手工组装 —— 与 core 的
          // `getConcept()` 是**同一份语义的两处实现**，改一边忘了另一边
          // 就会让两个前端给出不同的 concept 形状。
          //
          // 现在它还会抛带码的 `CONCEPT_NOT_FOUND`（不是 `E_NOT_FOUND`）：
          // 模型点名了一个不存在的概念，与"这条记忆不存在"是两回事，
          // 它需要看到区别才知道该改概念名还是改 id。
          return { available: true, ...service.getConcept(concept) }
        }
        return { available: true, stats: engine.stats(), roots: engine.allIds().filter((id) => engine.parentsOf(id).length === 0) }
      },
    },
    {
      name: 'memory_audit',
      description:
        'Read the audit trail: a single injection by id, the write-gate decisions, or the most recent injections.',
      inputSchema: {
        type: 'object',
        properties: {
          injection_id: STRING('Injection id returned by memory_context'),
          limit: NUMBER('How many recent records (default 20)'),
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const injectionId = optionalString(args, 'injection_id')
        if (injectionId !== undefined) {
          const row = service.index.getInjection(injectionId)
          if (row === undefined) throw notFound(`no injection with id ${injectionId}`)
          return { injection: row }
        }
        const limit = optionalNumber(args, 'limit') ?? 20
        const gate = service.auditTail().slice(-limit)
        return { gate_decisions: gate, degradations: service.stats().degradations }
      },
    },
    {
      name: 'memory_stats',
      description:
        'Runtime counters: storage state, write-gate decisions, classification sizes, extraction status and degradations. ' +
        'Reports unavailable features honestly instead of claiming they work.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const base = service.stats()
        const engine = service.classifierEngine?.()
        return {
          ...base,
          classification: engine === undefined || engine === null ? { available: false } : { available: true, ...engine.stats() },
          // 通道权重直接从**已解析的** core 模块取，不再写 import：
          // 静态或动态的 `import('@lv-00-ani/memory-core')` 都会在
          // "没有 core" 的布局下让工具调用失败，而那正是我们想避免的形态。
          channel_weights: options.coreModule?.CHANNEL_WEIGHTS ?? null,
          retrieval_strategy_version: options.coreModule?.RETRIEVAL_STRATEGY_VERSION ?? null,
        }
      },
    },
    {
      name: 'memory_update',
      description: 'Update a memory body and/or its facets. Produces a new version; the old version file is kept.',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id'),
          content: STRING('New Markdown content'),
          facets: STRING_ARRAY('New facet atoms; omit to keep the existing facets'),
          kind: {
            type: 'string',
            enum: ['fact', 'preference', 'decision', 'pitfall', 'task_state'],
            description: 'New kind; omit to keep the existing one',
          },
          session: SESSION,
        },
        required: ['memory_id', 'content'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const memoryId = requiredString(args, 'memory_id')
        const current = service.get(memoryId)
        if (current === undefined) throw notFound(`no memory with id ${memoryId}`)
        const session = sessionOf(args)
        const result = service.write(
          {
            // 显式 id：更新必须保持 identity 不变，否则改内容会变成新增一条。
            memory_id: memoryId,
            body: requiredString(args, 'content'),
            kind: /** @type {any} */ (optionalString(args, 'kind') ?? current.kind),
            facets: optionalStringArray(args, 'facets') ?? current.facets,
            // 作用域必须跟随**有没有会话**：未绑定时用 global，
            // 否则 `scope: 'session'` + 空 `scope_key` 会被校验直接拒绝
            // （那是"session 作用域必须有 scope_key"的底线，是对的）。
            scope: session === undefined ? 'global' : 'session',
            scope_key: session ?? '',
            bypassGate: true,
          },
          { turn: 0, ...(session === undefined ? {} : { session }) },
        )
        return {
          memory_id: result.memory_id ?? memoryId,
          version: result.version ?? current.version + 1,
          decision: result.decision.action,
        }
      },
    },
    {
      name: 'memory_session',
      description:
        'Inspect or bind the session id used to attribute memories to a per-session log. ' +
        'Without binding, memories are stored in the global scope.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['bind', 'status'], description: 'bind a session id, or show the resolved one' },
          session: STRING('Session id to bind (required for action=bind)'),
        },
        required: ['action'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const action = requiredString(args, 'action')
        if (action !== 'bind' && action !== 'status') throw argError('action must be "bind" or "status"')
        if (action === 'status') {
          const current = options.resolveSession?.()
          return { session: current ?? null, source: current === undefined ? 'none' : 'bound' }
        }
        const session = optionalString(args, 'session')
        if (session === undefined || session.length === 0) throw argError('session is required when action=bind')
        options.bindSession?.(session)
        return { session, bound: true }
      },
    },

    // ══════════════════════════════════════════════════════════════
    // 文档层
    //
    // 记忆是文档的索引卡片：需要细节时翻文档。这几个工具是**主动路径**。
    // ══════════════════════════════════════════════════════════════
    {
      name: 'memory_docs',
      description:
        'List, read, or create documents. Documents hold structured knowledge; memories are index cards pointing into them. ' +
        'action=list shows every document; action=read returns the full text; action=create makes a new document.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'read', 'create'], description: 'what to do' },
          doc_id: STRING('Document id (required for action=read)'),
          title: STRING('Document title (required for action=create; ids are derived from it)'),
          body: STRING('Initial body in markdown (optional for action=create)'),
        },
        required: ['action'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const action = requiredString(args, 'action')
        const core = service
        if (action === 'list') return { documents: core.listDocs() }
        if (action === 'read') {
          const docId = requiredString(args, 'doc_id')
          const doc = core.readDoc(docId)
          if (doc === undefined) throw notFound(`no document with id ${docId}`)
          return doc
        }
        if (action === 'create') {
          const title = requiredString(args, 'title')
          const body = optionalString(args, 'body')
          return core.createDoc({ title, ...(body === undefined ? {} : { body }) })
        }
        throw argError('action must be "list", "read" or "create"')
      },
    },
    {
      name: 'memory_doc_append',
      description:
        'Append content to a document. This is one of only three modification operations (append / annotate / supersede); ' +
        'there is deliberately no delete or replace, so document content can never be silently removed.',
      inputSchema: {
        type: 'object',
        properties: {
          doc_id: STRING('Document id'),
          text: STRING('Markdown to append'),
          path: { type: 'array', items: { type: 'string' }, description: 'Heading path to append into; omit to append at the end' },
          actor: STRING('Who is making the change (for the audit trail)'),
          expected_version: {
            type: 'integer',
            description:
              'Optimistic concurrency guard: the document version you last read. If the document changed since ' +
              'then, the write is rejected with E_VERSION_CONFLICT instead of silently overwriting the other change.',
          },
        },
        required: ['doc_id', 'text'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const docId = requiredString(args, 'doc_id')
        const text = requiredString(args, 'text')
        const path = optionalStringArray(args, 'path')
        const actor = optionalString(args, 'actor')
        const expectedVersion = optionalNumber(args, 'expected_version')
        return service.mutateDoc({
          doc_id: docId,
          operation: 'append',
          payload: { text, ...(path === undefined ? {} : { path }) },
          ...(actor === undefined ? {} : { actor }),
          ...(expectedVersion === undefined ? {} : { expected_version: expectedVersion }),
        })
      },
    },
    {
      name: 'memory_doc_annotate',
      description:
        'Attach a note to a passage without touching its text. The original passage is preserved verbatim; the note is added after it.',
      inputSchema: {
        type: 'object',
        properties: {
          doc_id: STRING('Document id'),
          path: { type: 'array', items: { type: 'string' }, description: 'Heading path of the passage' },
          hash: STRING('Passage hash from a memory source anchor (16 hex chars); disambiguates within the same heading'),
          note: STRING('The note to attach'),
          actor: STRING('Who is making the change'),
          expected_version: {
            type: 'integer',
            description:
              'Optimistic concurrency guard: the document version you last read. If the document changed since ' +
              'then, the write is rejected with E_VERSION_CONFLICT instead of silently overwriting the other change.',
          },
        },
        required: ['doc_id', 'note'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const docId = requiredString(args, 'doc_id')
        const note = requiredString(args, 'note')
        const path = optionalStringArray(args, 'path')
        const hash = optionalString(args, 'hash')
        return service.mutateDoc({
          doc_id: docId,
          operation: 'annotate',
          payload: {
            note,
            ...(path === undefined ? {} : { path }),
            ...(hash === undefined ? {} : { hash }),
          },
          actor: optionalString(args, 'actor') ?? 'model',
          ...(() => {
            const expectedVersion = optionalNumber(args, 'expected_version')
            return expectedVersion === undefined ? {} : { expected_version: expectedVersion }
          })(),
        })
      },
    },
    {
      name: 'memory_doc_supersede',
      description:
        'Mark a passage as superseded and provide the replacement. The original passage stays in the document for traceability; ' +
        'a marker plus the new text is added after it. Memories anchored there will report state "superseded".',
      inputSchema: {
        type: 'object',
        properties: {
          doc_id: STRING('Document id'),
          path: { type: 'array', items: { type: 'string' }, description: 'Heading path of the passage' },
          hash: STRING('Passage hash (16 hex chars)'),
          replacement: STRING('The replacement text'),
          actor: STRING('Who is making the change'),
          expected_version: {
            type: 'integer',
            description:
              'Optimistic concurrency guard: the document version you last read. If the document changed since ' +
              'then, the write is rejected with E_VERSION_CONFLICT instead of silently overwriting the other change.',
          },
        },
        required: ['doc_id', 'replacement'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const docId = requiredString(args, 'doc_id')
        const replacement = requiredString(args, 'replacement')
        const path = optionalStringArray(args, 'path')
        const hash = optionalString(args, 'hash')
        return service.mutateDoc({
          doc_id: docId,
          operation: 'supersede',
          payload: {
            replacement,
            ...(path === undefined ? {} : { path }),
            ...(hash === undefined ? {} : { hash }),
          },
          actor: optionalString(args, 'actor') ?? 'model',
          ...(() => {
            const expectedVersion = optionalNumber(args, 'expected_version')
            return expectedVersion === undefined ? {} : { expected_version: expectedVersion }
          })(),
        })
      },
    },
    {
      name: 'memory_doc_source',
      description:
        'Resolve what a memory points at: the document passage behind it, plus an honest state. ' +
        'exact = unchanged; superseded = the passage was replaced (read the replacement); ' +
        'drifted = the text changed; missing = it can no longer be found; none = this memory has no document source.',
      inputSchema: {
        type: 'object',
        properties: {
          memory_id: STRING('Memory id to resolve'),
          doc_id: STRING('List every memory that indexes this document instead'),
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const docId = optionalString(args, 'doc_id')
        if (docId !== undefined) return { memories: service.memoriesForDoc(docId) }
        const memoryId = requiredString(args, 'memory_id')
        const resolved = service.resolveSource(memoryId)
        if (resolved === undefined) {
          return { state: 'none', memory_id: memoryId, detail: 'this memory has no document source' }
        }
        return resolved
      },
    },
    {
      name: 'memory_skill_list',
      description:
        'List skills in the three-layer store. Layers: 使用 (active, injected), 暂存 (staging, not injected), 归档 (archived, evidence only). ' +
        'Omit layer to list all three.',
      inputSchema: {
        type: 'object',
        properties: {
          layer: {
            type: 'string',
            enum: ['使用', '暂存', '归档'],
            description: 'Which layer to list (omit for all three)',
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const layer = optionalString(args, 'layer')
        return service.listSkills(layer === undefined ? {} : { layer })
      },
    },
    {
      name: 'memory_skill_read',
      description:
        'Read one skill. Only the body is usable as instructions; history and meta comments are bookkeeping.',
      inputSchema: {
        type: 'object',
        properties: {
          layer: { type: 'string', enum: ['使用', '暂存', '归档'], description: 'Layer holding the skill' },
          name: STRING('Skill name (kebab-case)'),
        },
        required: ['layer', 'name'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const layer = requiredString(args, 'layer')
        const name = requiredString(args, 'name')
        const found = service.readSkill({ layer, name })
        if (found === undefined) return { state: 'not-found', layer, name }
        return { state: 'ok', layer, name, summary: found.summary, body: found.body }
      },
    },
    {
      name: 'memory_skill_promote',
      description:
        'Promote a staged skill (暂存) into the active layer (使用). If an active skill with the same name exists, it is archived first — ' +
        'the old version is kept, never overwritten silently.',
      inputSchema: {
        type: 'object',
        properties: {
          name: STRING('Skill name to promote (kebab-case)'),
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const name = requiredString(args, 'name')
        return service.promoteSkill({ name })
      },
    },
    {
      name: 'memory_review',
      description:
        'Review a proposed change before it takes effect. Runs four deterministic checks first (frame injection, instruction injection, ' +
        'missing frontmatter fields, out of grant) and only then a model review. Returns pass | rework | revert with reasons. ' +
        'No grant supplied means the change is out of scope by default.',
      inputSchema: {
        type: 'object',
        properties: {
          text: STRING('The full proposed file content to review'),
          files: STRING_ARRAY('Files this change is authorised to touch (omit = unauthorised, which is rejected)'),
          sections: STRING_ARRAY('Sections this change is authorised to touch'),
        },
        required: ['text'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const text = requiredString(args, 'text')
        const files = Array.isArray(args.files) ? args.files.map(String) : []
        const sections = Array.isArray(args.sections) ? args.sections.map(String) : []
        const grant = files.length === 0 ? undefined : { files, sections }
        return service.reviewChange({ text, grant })
      },
    },
  ])
}
