/**
 * 派生索引 —— `node:sqlite` + FTS5，**可丢弃、可重建**。
 *
 * ## 这一层的定位
 *
 * 索引里存的每一样东西都能从 markdown 重新算出来（K1）。所以它的所有
 * 设计选择都应该围绕一个问题：**重建一次要多快？**
 *
 * 由此推出三条：
 * 1. 表结构扁平，不做多表连接（重建时逐条插入最快）；
 * 2. 中文检索用 **bigram** 而不是词典分词（不需要词表，能随索引一起重建）；
 * 3. 任何索引异常都只降级、不阻断——内容已经落盘了，索引坏了重建就是。
 *
 * ## 中文为什么要 bigram
 *
 * SQLite 自带的 `unicode61` 分词器把中文按"一段连续汉字"当一个词，
 * 于是"构建脚本"只能整词匹配，`"构建"` 搜不到它。而 `porter` 是英文词干，
 * 对中文毫无作用（MCP 实验用的就是 `porter unicode61`，中文召回因此很差）。
 *
 * bigram 的做法：把中文切成相邻二字组合，"构建脚本" → `构建` `建脚` `脚本`。
 * 查询时同样切，于是"构建"能命中。代价是索引变大、短查询可能过度匹配，
 * 但它是**无需词典、可以纯算法重建**的方案，符合零依赖约束。
 *
 * @module index/sqlite
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { ERR, MemoryError } from '../contract/errors.js'
import { LENGTH_TIERS, STRUCTURE_TIERS, classifyShape } from '../shape/classify.js'

/** 索引结构版本。改了表结构就升，`ensureSchema` 会据此重建。 */
export const INDEX_SCHEMA_VERSION = 1

/**
 * 中文/日文/韩文判断。
 *
 * @param {number} code 码位。
 * @returns {boolean}
 */
function isCjk(code) {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK 统一表意
    (code >= 0x3400 && code <= 0x4dbf) || // 扩展 A
    (code >= 0xf900 && code <= 0xfaff) || // 兼容表意
    (code >= 0x3040 && code <= 0x30ff) || // 日文假名
    (code >= 0xac00 && code <= 0xd7af) // 韩文音节
  )
}

/**
 * 把文本切成检索词元（token）。
 *
 * 规则：
 * - **CJK 连续段**：切成相邻二字组合（单字段则保留单字）；
 * - **其他部分**：按非字母数字切成小块，丢弃长度 < 2 的块（单字母噪声太大），
 *   保留原文小写形式。
 *
 * 同一套规则用于**建索引**和**查询**，所以匹配是自洽的。
 *
 * @param {string} text
 * @returns {string[]} 词元（可能重复；调用方按需去重）。
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  /** @type {string[]} */
  const tokens = []
  let cjkRun = ''
  let asciiRun = ''

  /** 冲刷当前的 ASCII 段。 */
  const flushAscii = () => {
    if (asciiRun.length >= 2) tokens.push(asciiRun.toLowerCase())
    asciiRun = ''
  }
  /** 冲刷当前的 CJK 段，切成 bigram。 */
  const flushCjk = () => {
    if (cjkRun.length === 0) return
    if (cjkRun.length === 1) {
      tokens.push(cjkRun)
    } else {
      for (let i = 0; i + 1 < cjkRun.length; i += 1) {
        tokens.push(cjkRun.slice(i, i + 2))
      }
    }
    cjkRun = ''
  }

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (isCjk(code)) {
      flushAscii()
      cjkRun += ch
      continue
    }
    flushCjk()
    if (/[\p{L}\p{N}_]/u.test(ch)) {
      asciiRun += ch
    } else {
      flushAscii()
    }
  }
  flushCjk()
  flushAscii()
  return tokens
}

/**
 * 把词元拼成 FTS5 的 `MATCH` 表达式。
 *
 * 用 `OR` 而不是 `AND`：记忆检索要的是"命中越多越相关"，不是"必须全中"。
 * BM25 会把命中多条的排在前面，这正好是我们要的排序。
 *
 * 每个词元都加双引号，避免 `-` `:` `*` 等字符被 FTS5 当成语法。
 *
 * @param {string} query
 * @returns {string | undefined} `undefined` 表示没有可用词元。
 */
export function buildMatchExpression(query) {
  const tokens = [...new Set(tokenize(query))]
  if (tokens.length === 0) return undefined
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ')
}

/**
 * 派生索引。
 */
export class MemoryIndex {
  /**
   * @param {object} options
   * @param {string} options.path sqlite 文件路径（`:memory:` 用于测试）。
   */
  constructor(options) {
    /** @type {string} */
    this.path = options.path
    /** @type {DatabaseSync | undefined} */
    this.db = undefined
    /** @type {boolean} 是否已建表。 */
    this.ready = false
    /** @type {string[]} 建表/写入过程中收集的降级说明。 */
    this.warnings = []
  }

  /**
   * 打开数据库并确保表结构存在。
   *
   * 结构版本不符时**直接重建**——因为索引是可丢弃的，迁移它的价值低于重建。
   *
   * @returns {this}
   */
  open() {
    if (this.db !== undefined) return this

    // 父目录必须先存在。
    //
    // `new DatabaseSync(path)` 不会替我们建目录，父目录缺失时抛
    // `unable to open database file`（errcode 14）。首次启动的场景里
    // 这个目录本来就不存在 —— 不做这一步，服务层的第一步就失败。
    if (this.path !== ':memory:') {
      try {
        mkdirSync(dirname(this.path), { recursive: true })
      } catch (error) {
        this.warnings.push(`cannot create the index directory: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const db = new DatabaseSync(this.path)
    // WAL 让读写不互相阻塞；内容层与索引层可能来自不同进程（两个前端）。
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
    } catch {
      this.warnings.push('could not enable WAL; falling back to the default journal mode')
    }
    this.db = db
    this.#ensureSchema()
    this.ready = true
    return this
  }

  /** 关闭数据库。 */
  close() {
    if (this.db === undefined) return
    try {
      this.db.close()
    } catch {
      // 关闭失败不该让调用方崩。
    }
    this.db = undefined
    this.ready = false
  }

  /** 取数据库句柄，未打开则抛错。 */
  #handle() {
    if (this.db === undefined) {
      throw new MemoryError(ERR.INDEX_CORRUPT, 'index is not open')
    }
    return this.db
  }

  /** 建表（幂等）。 */
  #ensureSchema() {
    const db = this.#handle()

    // 元信息表：记录结构版本与策略版本。
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `)

    const stored = this.#readMeta('index_schema_version')
    if (stored !== undefined && Number(stored) !== INDEX_SCHEMA_VERSION) {
      // 索引是可丢弃的：版本不符就整个重建，比写迁移脚本划算。
      this.warnings.push(`index schema ${stored} != ${INDEX_SCHEMA_VERSION}; rebuilding from scratch`)
      this.#dropAll()
    }

    // 主表：一条记忆一行（只存派生的检索所需字段，正文不存——正文在 markdown）。
    //
    // 三个形态档字段（`length_tier` / `structure_tier` / `body_tokens`）：
    // - `length_tier` 用于**注入预算分配**（长文本按比例给，不吃掉整段配额）
    //   与**检索过滤**（"只要短的"）；
    // - `structure_tier` 用于渲染策略（清单 vs 段落）；
    // - `body_tokens` 是 `length_tier` 的原始依据，保留下来便于调边界。
    //
    // 它们**刻意不参与 FCA**：`domain:build, short` 与 `domain:build, long`
    // 若成为两个概念，概念数会按长度档翻倍。
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory (
        memory_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        concept_id TEXT,
        scope TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1,
        reinforce_count INTEGER NOT NULL DEFAULT 0,
        pin INTEGER NOT NULL DEFAULT 0,
        sensitive INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        created_turn INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        length_tier TEXT NOT NULL DEFAULT 'short',
        structure_tier TEXT NOT NULL DEFAULT 'unformatted',
        body_tokens INTEGER NOT NULL DEFAULT 0,
        -- 时间维度（U-P2-08）：事实何时为真 与 系统何时知道 是两件事。
        -- 两者都是 ISO 日期串或 NULL；NULL 表示"未声明"，不是"未知"的委婉说法。
        valid_from TEXT,
        valid_until TEXT,
        believed_at TEXT
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS memory_scope ON memory(scope, scope_key)')
    db.exec('CREATE INDEX IF NOT EXISTS memory_concept ON memory(concept_id)')
    db.exec('CREATE INDEX IF NOT EXISTS memory_turn ON memory(created_turn)')
    db.exec('CREATE INDEX IF NOT EXISTS memory_shape ON memory(length_tier, structure_tier)')
    db.exec('CREATE INDEX IF NOT EXISTS memory_validity ON memory(valid_from, valid_until)')
    // 按内容哈希判重的查询索引（见 `findByContentHash`）。
    //
    // **为什么需要它**：服务层过去用「内容派生的 id」当查询键去 `get(id)`，
    // 那依赖一个隐含假设 —— `memory_id === memoryIdFromContent(content_hash)`。
    // 一旦某条记忆的 id 不再等于这个派生值（内容被改写、或从别处迁入），
    // 那个查法就**找不到它**，于是同样的内容会被当成新记忆再建一条：
    // 去重语义静默失效，而且没有任何报错。
    //
    // 索引带上 `scope` 与 `scope_key`：判重只在**同一作用域**内成立，
    // 不同会话/工作区的同样内容应当各记各的。把作用域放进索引也顺带让这个
    // 查询走索引而不是全表扫。
    //
    // **不是 UNIQUE**：同一条内容可能同时存在于不同状态（例如墓碑化后又被重写），
    // 唯一约束会把一条合法的写入变成一个报错。
    db.exec('CREATE INDEX IF NOT EXISTS memory_content_hash ON memory(scope, scope_key, content_hash)')

    // ── 加列迁移（U-P2-08）──
    //
    // CREATE TABLE IF NOT EXISTS 不会给**已存在**的表加列，所以老库升级
    // 后那三列不存在，任何引用它们的语句都会报 "no such column"。
    //
    // 这里做一次幂等的"确保列存在"：读 PRAGMA table_info 再按需
    // ALTER TABLE ADD COLUMN。加列是纯增量操作，不需要重写数据，
    // 也不需要事务。
    //
    // believed_at 的回填值取 updated_at（老数据里它就是"我们最后一次
    // 确认这条事实"的时刻）。**不能**取当前时间——那会让所有老记忆看起来
    // 都是今天才学会的。
    ensureColumn(db, 'memory', 'valid_from', 'TEXT')
    ensureColumn(db, 'memory', 'valid_until', 'TEXT')
    ensureColumn(db, 'memory', 'believed_at', 'TEXT')

    db.exec('UPDATE memory SET believed_at = updated_at WHERE believed_at IS NULL')

    // 属性表：facets 展开成行，供 FCA 概念查询与"按属性过滤"。
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_facet (
        memory_id TEXT NOT NULL,
        facet TEXT NOT NULL,
        PRIMARY KEY (memory_id, facet)
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS memory_facet_by_facet ON memory_facet(facet)')

    // 正文全文索引：单独一张 FTS5 表，行内容由 tokenize() 预先切好。
    //
    // 用 `content=''`（外部内容表不需要）会让 FTS 存一份词元副本，
    // 这是我们要的：bigram 已经是我们自己的切法，不需要 FTS 再分词。
    // 所以用 `tokenize='unicode61'` 但**喂进去的已经是 bigram 词元**。
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        memory_id UNINDEXED,
        tokens,
        tokenize='unicode61'
      )
    `)

    // 候选（观察期）：DEFER 的落点。
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_candidate (
        memory_id TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        kind TEXT NOT NULL,
        confidence REAL NOT NULL,
        sightings INTEGER NOT NULL DEFAULT 0,
        first_turn INTEGER NOT NULL DEFAULT 0,
        last_turn INTEGER NOT NULL DEFAULT 0,
        expires_turn INTEGER NOT NULL DEFAULT 0
      )
    `)

    // 审计指针：记录每轮注入了哪些 memory_id@version。
    db.exec(`
      CREATE TABLE IF NOT EXISTS injection_log (
        injection_id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        turn INTEGER NOT NULL,
        session TEXT NOT NULL,
        tokens INTEGER NOT NULL,
        memory_refs TEXT NOT NULL,
        -- 归因指纹（R-ATTR-01 的可行部分）：我们**实际追加**的那段文字的
        -- 哈希与字节数。没有它，"审计说注入了、模型说没看到"无从核对 ——
        -- 因为没有一个可比对的目标。
        payload_hash TEXT,
        payload_bytes INTEGER,
        payload_segments TEXT
      )
    `)

    // injection_log 的列要在**建表之后**补 —— 老库升级时表可能还没有。
    //
    // 我第一版把这三行放在 `memory` 的补列旁边（那在建表之前），于是每次
    // `open()` 都报 `no such table: injection_log`，203 条测试一起红。
    // 补列的调用点必须晚于它所属的 `CREATE TABLE`。
    ensureColumn(db, 'injection_log', 'payload_hash', 'TEXT')
    ensureColumn(db, 'injection_log', 'payload_bytes', 'INTEGER')
    ensureColumn(db, 'injection_log', 'payload_segments', 'TEXT')

    this.#writeMeta('index_schema_version', String(INDEX_SCHEMA_VERSION))
  }

  /**
   * 读元信息。
   * @param {string} key
   * @returns {string | undefined}
   */
  #readMeta(key) {
    const db = this.#handle()
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
      return row === undefined ? undefined : String(row.value)
    } catch {
      return undefined
    }
  }

  /**
   * 写元信息。
   * @param {string} key
   * @param {string} value
   */
  #writeMeta(key, value) {
    const db = this.#handle()
    db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      key,
      value,
    )
  }

  /** 丢弃全部索引表（重建的前置）。 */
  #dropAll() {
    const db = this.#handle()
    for (const name of ['memory_fts', 'memory_facet', 'memory', 'memory_candidate', 'injection_log', 'meta']) {
      db.exec(`DROP TABLE IF EXISTS ${name}`)
    }
  }

  /**
   * 清空全部索引数据（保留表结构）。
   *
   * 供 `rebuild()` 用：先清空，再从内容层全量重灌。
   */
  clear() {
    const db = this.#handle()
    db.exec('DELETE FROM memory_fts')
    db.exec('DELETE FROM memory_facet')
    db.exec('DELETE FROM memory')
    db.exec('DELETE FROM memory_candidate')
    db.exec('DELETE FROM injection_log')
  }

  /**
   * 插入或更新一条记忆。
   *
   * @param {Record<string, unknown>} record 必须含 `memory_id` / `version` / `kind` / `status` / `body`。
   * @param {number} [tokens] 正文 token 估算（缺省现算）。
   */
  upsert(record, tokens) {
    const db = this.#handle()
    const memoryId = String(record.memory_id)
    const body = String(record.body ?? '')
    // 形态档：记录里没带就现算（旧数据、旧调用方都能兼容）。
    const shape = record.length_tier === undefined
      ? classifyShape(body)
      : {
          length: String(record.length_tier),
          structure: String(record.structure_tier ?? 'unformatted'),
          tokens: Number(record.body_tokens ?? classifyShape(body).tokens),
        }

    db.prepare(
      `INSERT INTO memory(
         memory_id, version, kind, status, content_hash, concept_id, scope, scope_key,
         weight, reinforce_count, pin, sensitive, tokens, created_turn, updated_at,
         length_tier, structure_tier, body_tokens,
         valid_from, valid_until, believed_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(memory_id) DO UPDATE SET
         version = excluded.version,
         kind = excluded.kind,
         status = excluded.status,
         content_hash = excluded.content_hash,
         concept_id = excluded.concept_id,
         scope = excluded.scope,
         scope_key = excluded.scope_key,
         weight = excluded.weight,
         reinforce_count = excluded.reinforce_count,
         pin = excluded.pin,
         sensitive = excluded.sensitive,
         tokens = excluded.tokens,
         created_turn = excluded.created_turn,
         updated_at = excluded.updated_at,
         length_tier = excluded.length_tier,
         structure_tier = excluded.structure_tier,
         body_tokens = excluded.body_tokens,
         valid_from = excluded.valid_from,
         valid_until = excluded.valid_until,
         -- believed_at 不跟着更新：它记的是"我们第一次确信这条"，
         -- 不是"最后一次改它"。改一次就刷新会让它退化成 updated_at。
         believed_at = COALESCE(memory.believed_at, excluded.believed_at)`,
    ).run(
      memoryId,
      Number(record.version ?? 1),
      String(record.kind ?? 'fact'),
      String(record.status ?? 'active'),
      String(record.content_hash ?? ''),
      record.concept_id === undefined ? null : String(record.concept_id),
      String(record.scope ?? 'session'),
      String(record.scope_key ?? ''),
      Number(record.weight ?? 1),
      Number(record.reinforce_count ?? 0),
      record.pin === true ? 1 : 0,
      record.sensitive === true ? 1 : 0,
      typeof tokens === 'number' ? tokens : 0,
      Number(record.created_turn ?? 0),
      String(record.updated_at ?? new Date().toISOString()),
      shape.length,
      shape.structure,
      shape.tokens,
      nullableText(record.valid_from),
      nullableText(record.valid_until),
      nullableText(record.believed_at) ?? String(record.updated_at ?? new Date().toISOString()),
    )

    // 属性：先删后插（facets 是整体替换语义，不是增量）。
    db.prepare('DELETE FROM memory_facet WHERE memory_id = ?').run(memoryId)
    const facets = Array.isArray(record.facets) ? record.facets : []
    const insertFacet = db.prepare('INSERT OR IGNORE INTO memory_facet(memory_id, facet) VALUES(?, ?)')
    for (const facet of facets) insertFacet.run(memoryId, String(facet))

    // 全文：同样先删后插。喂进 tokenize() 切好的 bigram。
    db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId)
    db.prepare('INSERT INTO memory_fts(memory_id, tokens) VALUES(?, ?)').run(memoryId, tokenize(body).join(' '))
  }

  /**
   * 删除一条记忆的索引行（用于墓碑化后的可见性控制，不删 markdown）。
   * @param {string} memoryId
   */
  remove(memoryId) {
    const db = this.#handle()
    db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId)
    db.prepare('DELETE FROM memory_facet WHERE memory_id = ?').run(memoryId)
    db.prepare('DELETE FROM memory WHERE memory_id = ?').run(memoryId)
  }

  /**
   * 关键词检索（`lexical` 通道）。
   *
   * @param {string} query
   * @param {object} [options]
   * @param {number} [options.limit] 最多返回几条，默认 20。
   * @param {{ scope: string, scope_key: string }[]} [options.scopes] 作用域过滤。
   * @param {boolean} [options.includeSensitive] 是否包含敏感项（默认否）。
   * @param {string} [options.asOf] 事实在该时刻必须为真（见 `validityFilter`）。
   * @param {string} [options.believedBy] 我们必须在那个时刻**已经**知道它。
   * @returns {{ memory_id: string, rank: number, bm25: number }[]}
   */
  searchLexical(query, options = {}) {
    const db = this.#handle()
    const match = buildMatchExpression(query)
    if (match === undefined) return []

    const limit = Math.max(1, Math.min(200, options.limit ?? 20))
    const includeSensitive = options.includeSensitive === true

    // 作用域过滤在 SQL 层做（用 EXISTS 比 JOIN 去重便宜）。
    const scopeClause =
      Array.isArray(options.scopes) && options.scopes.length > 0
        ? `AND EXISTS (SELECT 1 FROM memory m WHERE m.memory_id = f.memory_id AND (${options.scopes
            .map(() => '(m.scope = ? AND m.scope_key = ?)')
            .join(' OR ')}))`
        : ''
    const scopeArgs = Array.isArray(options.scopes) && options.scopes.length > 0
      ? options.scopes.flatMap((scope) => [scope.scope, scope.scope_key])
      : []

    // 形态过滤：只保留指定长度档/结构档的条目。
    //
    // 用途举例："给我一条简短的约定"就用 `length: ['short']` 过滤掉长文本；
    // 反之查完整配置时只要 `long`。这是形态档在检索侧的主要价值。
    const { clause: shapeClause, args: shapeArgs } = shapeFilter(options.shape)

    // 时间过滤（U-CAP-05）。**必须在 SQL 层**：若在拿到 top-k 之后过滤，
    // 前 k 条全被滤掉时后面还有合规的却拿不到 —— 那会静默少返回。
    const { clause: timeClause, args: timeArgs } = validityFilter('m3', options)

    const sql = `
      SELECT f.memory_id AS memory_id, bm25(memory_fts) AS score
      FROM memory_fts f
      -- 时间过滤要读 memory 表的 valid_* 列，所以把行 JOIN 进来。
      -- 主键 1:1 连接，不会放大行数。
      JOIN memory m3 ON m3.memory_id = f.memory_id
      WHERE memory_fts MATCH ? ${scopeClause}
      ${includeSensitive ? '' : 'AND EXISTS (SELECT 1 FROM memory m2 WHERE m2.memory_id = f.memory_id AND m2.sensitive = 0)'}
      ${timeClause}
      ${shapeClause}
      ORDER BY score
      LIMIT ?
    `

    const rows = db.prepare(sql).all(match, ...scopeArgs, ...timeArgs, ...shapeArgs, limit)
    return rows.map((row, index) => ({
      memory_id: String(row.memory_id),
      rank: index + 1,
      // bm25() 返回负数（越小越相关），取反成"越大越相关"便于阅读。
      bm25: -Number(row.score),
    }))
  }

  /**
   * 词面通道的**资格诊断**（U-P2-09）。
   *
   * ## 它回答什么问题
   *
   * 资格（`status` / `scope` / `sensitive`）是 SQL 里的 `WHERE`，
   * 所以不合格的行**根本进不了候选集** —— 正确，但不可见。
   *
   * 于是排障时最常撞上的一种困惑没有答案：「我明明记过这件事，为什么搜不到？」
   * 是排名太靠后，还是资格把它挡在外面了？两者该查的地方完全不同。
   *
   * 这个方法把同一批命中按**被排除的原因**分组计数，于是那个问题有答案了。
   *
   * ## 为什么按需调用
   *
   * 它要多跑一条聚合查询（同样的 MATCH，但不算 LIMIT）。放在默认路径上
   * 就是给每一次召回加一次全匹配扫描 —— 为了一个平时不看的读数付这个代价
   * 不划算。所以只在 `diagnostics: true` 时调。
   *
   * @param {string} query
   * @param {object} [options]
   * @param {{ scope: string, scope_key: string }[]} [options.scopes]
   * @returns {{ matched: number, eligible: number, out_of_scope: number, sensitive: number }}
   */
  lexicalEligibility(query, options = {}) {
    const db = this.#handle()
    const match = buildMatchExpression(query)
    if (match === undefined) {
      return { matched: 0, eligible: 0, out_of_scope: 0, sensitive: 0 }
    }

    const hasScopes = Array.isArray(options.scopes) && options.scopes.length > 0
    const scopeTrue = hasScopes
      ? `(${options.scopes.map(() => '(m.scope = ? AND m.scope_key = ?)').join(' OR ')})`
      : '1'
    const scopeArgs = hasScopes ? options.scopes.flatMap((scope) => [scope.scope, scope.scope_key]) : []

    // ## 为什么这里**没有**「状态」这一类
    //
    // 状态（tombstoned / superseded）是在**索引维护时**生效的：
    // `forget()` 直接 `index.remove()`，supersede 时旧行的 FTS 条目也一起没了。
    // 所以失效记忆**根本不在 FTS 里** —— 它们不是"被排除"，是"不存在"。
    //
    // 一开始我确实加了一个 `inactive` 计数，然后发现它结构上永远为 0。
    // 报一个恒为 0 的字段比不报更糟：读的人会以为"状态过滤没生效过"，
    // 而真相是那一层根本不在这里。
    //
    // fca 通道确实在 SQL 里过滤 `status = {active}`，但那里没有等价的诊断需求
    // （概念查询本来就只关心"当前属于这个概念的记忆"）。
    const row = db
      .prepare(
        `SELECT
           COUNT(*) AS matched,
           SUM(CASE WHEN m.sensitive = 0 AND ${scopeTrue} THEN 1 ELSE 0 END) AS eligible,
           SUM(CASE WHEN NOT ${scopeTrue} THEN 1 ELSE 0 END) AS out_of_scope,
           SUM(CASE WHEN m.sensitive = 1 THEN 1 ELSE 0 END) AS sensitive
         FROM memory_fts f
         JOIN memory m ON m.memory_id = f.memory_id
         WHERE memory_fts MATCH ?`,
      )
      .get(...scopeArgs, ...scopeArgs, match)

    return {
      matched: Number(row?.matched ?? 0),
      eligible: Number(row?.eligible ?? 0),
      out_of_scope: Number(row?.out_of_scope ?? 0),
      sensitive: Number(row?.sensitive ?? 0),
    }
  }

  /**
   * 按概念检索（`fca` 通道）。
   *
   * @param {string[]} conceptIds
   * @param {object} [options]
   * @param {number} [options.limit]
   * @param {{ scope: string, scope_key: string }[]} [options.scopes]
   * @param {boolean} [options.includeSensitive]
   * @param {string} [options.asOf] 事实在该时刻必须为真。
   * @param {string} [options.believedBy] 我们必须在那个时刻**已经**知道它。
   * @returns {{ memory_id: string, rank: number }[]}
   */
  searchConcepts(conceptIds, options = {}) {
    const db = this.#handle()
    const ids = conceptIds.filter((id) => typeof id === 'string' && id.length > 0)
    if (ids.length === 0) return []

    const limit = Math.max(1, Math.min(200, options.limit ?? 20))
    const placeholders = ids.map(() => '?').join(', ')
    const scopeClause =
      Array.isArray(options.scopes) && options.scopes.length > 0
        ? `AND (${options.scopes.map(() => '(scope = ? AND scope_key = ?)').join(' OR ')})`
        : ''
    const scopeArgs = Array.isArray(options.scopes) && options.scopes.length > 0
      ? options.scopes.flatMap((scope) => [scope.scope, scope.scope_key])
      : []

    const { clause: timeClause, args: timeArgs } = validityFilter('memory', options)

    const rows = db
      .prepare(
        `SELECT memory_id FROM memory
         WHERE concept_id IN (${placeholders})
           AND status = 'active'
           ${options.includeSensitive === true ? '' : 'AND sensitive = 0'}
           ${scopeClause}
           ${timeClause}
         ORDER BY weight DESC, memory_id ASC
         LIMIT ?`,
      )
      .all(...ids, ...scopeArgs, ...timeArgs, limit)

    return rows.map((row, index) => ({ memory_id: String(row.memory_id), rank: index + 1 }))
  }

  /**
   * 取一条记忆的索引行（不回 markdown）。
   *
   * @param {string} memoryId
   * @returns {Record<string, unknown> | undefined}
   */
  get(memoryId) {
    const db = this.#handle()
    const row = db.prepare('SELECT * FROM memory WHERE memory_id = ?').get(memoryId)
    if (row === undefined) return undefined
    return {
      ...row,
      pin: Number(row.pin) === 1,
      sensitive: Number(row.sensitive) === 1,
      facets: this.facetsOf(memoryId),
    }
  }

  /**
   * 按 `content_hash` + 作用域查一行（不回 markdown）。
   *
   * ## 它补的是什么
   *
   * 早先判重靠「内容派生的 id」：`get(memoryIdFromContent(hash))`。那等于把
   * **两个不同的概念**（身份 / 内容指纹）当成同一个，只要它们的派生关系一变，
   * 判重就静默失效。这个方法让判重回到它本来的依据：**内容哈希本身**。
   *
   * ## 多条命中时怎么选
   *
   * 同一 `(scope, scope_key, content_hash)` 理论上应当只有一条，但下列情况会
   * 出现多条，所以必须有**确定性**的取舍 —— 不确定的取舍会让同一份数据在两次
   * 运行里给出不同结果，那比选错更难查：
   *
   * 1. `status = 'active'` 优先：要合并的是"活着的那条"，不是历史残留；
   * 2. 版本号大者优先：同一内容被反复确认过时，版本高的记录更完整；
   * 3. 更新时间晚者优先；
   * 4. 最后按 `memory_id` 升序兜底 —— 保证**任何**输入下结果唯一。
   *
   * @param {string} hash 内容哈希。
   * @param {{ scope?: string, scope_key?: string }} [options] 作用域（判重只在同一作用域内成立）。
   * @returns {Record<string, unknown> | undefined}
   */
  findByContentHash(hash, options = {}) {
    const db = this.#handle()
    const row = db
      .prepare(
        `SELECT * FROM memory
          WHERE content_hash = ? AND scope = ? AND scope_key = ?
          ORDER BY (status = 'active') DESC, version DESC, updated_at DESC, memory_id ASC
          LIMIT 1`,
      )
      .get(String(hash ?? ''), String(options.scope ?? ''), String(options.scope_key ?? ''))
    if (row === undefined) return undefined
    // 与 `get()` 返回同一形状：布尔字段归一、facets 一起带上。
    // 两处形状必须一致 —— 调用方会把它当"一条记忆"直接用。
    return {
      ...row,
      pin: Number(row.pin) === 1,
      sensitive: Number(row.sensitive) === 1,
      facets: this.facetsOf(String(row.memory_id)),
    }
  }

  /**
   * 取一条记忆的 facets（升序）。
   * @param {string} memoryId
   * @returns {string[]}
   */
  facetsOf(memoryId) {
    const db = this.#handle()
    const rows = db.prepare('SELECT facet FROM memory_facet WHERE memory_id = ? ORDER BY facet ASC').all(memoryId)
    return rows.map((row) => String(row.facet))
  }

  /**
   * 索引里的记忆条数。
   * @param {string} [status] 只数某个状态。
   * @returns {number}
   */
  count(status) {
    const db = this.#handle()
    const row =
      status === undefined
        ? db.prepare('SELECT COUNT(*) AS n FROM memory').get()
        : db.prepare('SELECT COUNT(*) AS n FROM memory WHERE status = ?').get(status)
    return Number(row.n)
  }

  // ══════════════════════════════════════════════════════════════
  // 候选（观察期）
  // ══════════════════════════════════════════════════════════════

  /**
   * 记一次观察期候选。已存在则 `sightings` +1（复现计数）。
   *
   * @param {object} candidate
   * @param {string} candidate.body
   * @param {string} candidate.kind
   * @param {number} candidate.confidence
   * @param {number} candidate.turn
   * @param {number} candidate.ttlTurns
   * @returns {{ memory_id: string, sightings: number }}
   */
  upsertCandidate(candidate) {
    const db = this.#handle()
    // 候选的 id 由内容派生：同样的内容再次出现要落到同一行，才能累计 sightings。
    const memoryId = candidateIdFor(candidate.body, candidate.kind)
    const existing = db.prepare('SELECT sightings FROM memory_candidate WHERE memory_id = ?').get(memoryId)
    const sightings = existing === undefined ? 1 : Number(existing.sightings) + 1

    db.prepare(
      `INSERT INTO memory_candidate(memory_id, body, kind, confidence, sightings, first_turn, last_turn, expires_turn)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(memory_id) DO UPDATE SET
         confidence = excluded.confidence,
         sightings = excluded.sightings,
         last_turn = excluded.last_turn,
         expires_turn = excluded.expires_turn`,
    ).run(
      memoryId,
      candidate.body,
      candidate.kind,
      candidate.confidence,
      sightings,
      candidate.turn,
      candidate.turn,
      candidate.turn + candidate.ttlTurns,
    )

    return { memory_id: memoryId, sightings }
  }

  /**
   * 取一个候选。
   * @param {string} memoryId
   */
  getCandidate(memoryId) {
    const db = this.#handle()
    return db.prepare('SELECT * FROM memory_candidate WHERE memory_id = ?').get(memoryId)
  }

  /**
   * 列出已过期、但还没被清理的候选。
   *
   * 与 `purgeExpiredCandidates` 分开：先查再删，才能**在删除前**把
   * 每一条的下场写进审计（`gate-drop-defer-expired`）。直接 DELETE 的
   * 话，一条候选无声消失，事后没人能回答"那条为什么没转正"。
   *
   * @param {number} currentTurn
   * @returns {{ memory_id: string, body: string, kind: string, sightings: number, first_turn: number, last_turn: number, expires_turn: number }[]}
   */
  expiredCandidates(currentTurn) {
    const db = this.#handle()
    return db
      .prepare('SELECT * FROM memory_candidate WHERE expires_turn < ? ORDER BY expires_turn')
      .all(currentTurn)
  }

  /**
   * 删掉**一个**候选（转正之后用）。
   *
   * 为什么需要这个：早先转正后调用的是 `purgeExpiredCandidates(MAX_SAFE_INTEGER)`，
   * 那会删掉**全部**候选 —— 转正一条 A，就把同时还在观察期的 B、C、D 一起
   * 抹掉。于是那些内容要重新观察两轮才能再进候选，而用户完全不知道。
   * 这是个静默的、影响所有并发观察项的缺陷。
   *
   * @param {string} memoryId
   * @returns {number} 删除条数（0 或 1）。
   */
  removeCandidate(memoryId) {
    const db = this.#handle()
    const result = db.prepare('DELETE FROM memory_candidate WHERE memory_id = ?').run(memoryId)
    return Number(result.changes ?? 0)
  }

  /**
   * 清理过期的候选。
   * @param {number} currentTurn
   * @returns {number} 清理条数。
   */
  purgeExpiredCandidates(currentTurn) {
    const db = this.#handle()
    const result = db.prepare('DELETE FROM memory_candidate WHERE expires_turn < ?').run(currentTurn)
    return Number(result.changes ?? 0)
  }

  /**
   * 候选统计。
   * @returns {{ total: number }}
   */
  candidateStats() {
    const db = this.#handle()
    const row = db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get()
    return { total: Number(row.n) }
  }

  // ══════════════════════════════════════════════════════════════
  // 审计
  // ══════════════════════════════════════════════════════════════

  /**
   * 记录一次注入（审计可回放的落点）。
   *
   * 只存 `memory_id@version` 引用，**不存正文副本**：正文在 markdown，
   * 回放时重新渲染，保证"审计看到的就是模型当时看到的"。
   *
   * @param {object} entry
   * @param {string} entry.injection_id
   * @param {number} entry.turn
   * @param {string} entry.session
   * @param {number} entry.tokens
   * @param {{ memory_id: string, version: number }[]} entry.refs
   */
  recordInjection(entry) {
    const db = this.#handle()
    db.prepare(
      `INSERT OR REPLACE INTO injection_log(
         injection_id, at, turn, session, tokens, memory_refs,
         payload_hash, payload_bytes, payload_segments
       ) VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      entry.injection_id,
      new Date().toISOString(),
      entry.turn,
      entry.session,
      entry.tokens,
      JSON.stringify(entry.refs),
      entry.payloadHash ?? null,
      entry.payloadBytes ?? null,
      entry.payloadSegments === undefined ? null : JSON.stringify(entry.payloadSegments),
    )
  }

  /**
   * 读一次注入记录。
   * @param {string} injectionId
   */
  getInjection(injectionId) {
    const db = this.#handle()
    const row = db.prepare('SELECT * FROM injection_log WHERE injection_id = ?').get(injectionId)
    if (row === undefined) return undefined
    return {
      ...row,
      refs: JSON.parse(String(row.memory_refs)),
      payloadSegments:
        typeof row.payload_segments === 'string' ? JSON.parse(row.payload_segments) : undefined,
    }
  }

  /**
   * 索引统计（给 `memory_stats` 用）。
   * @returns {Record<string, unknown>}
   */
  stats() {
    const db = this.#handle()
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM memory').get().n)
    const active = Number(db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active'").get().n)
    const facets = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_facet').get().n)
    const candidates = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n)
    return { total, active, facets, candidates, schema_version: INDEX_SCHEMA_VERSION, path: this.path }
  }
}

/**
 * 造时间过滤的 SQL 片段（U-CAP-05）。
 *
 * ## 两个维度，必须分开
 *
 * | 选项 | 问的是 | SQL |
 * |---|---|---|
 * | `asOf` | 这条**事实**在那一刻为真吗 | `valid_from <= asOf AND (valid_until 空 或 >= asOf)` |
 * | `believedBy` | 我们那一刻**已经知道**它吗 | `believed_at <= believedBy` |
 *
 * 两者语义不同，用错会得到"技术上说得过去但意思全错"的结果：
 *
 * - 只给 `asOf`：「2026-01 的构建方式是什么」—— 允许今天才知道的答案
 * - 加上 `believedBy`：「2026-01 时我们**以为**构建方式是什么」—— 只许当时的认知
 *
 * ## 「未声明」与「永久有效」的区别就落在这里
 *
 * `valid_from` 为空表示**我们不知道它从什么时候开始为真**。此时：
 *
 * - 不能当成"从时间起点就为真"（那会让过滤永远通过，等于没做）
 * - 但也不能直接排除（那会把绝大多数老记忆永远挡在时间查询之外）
 *
 * 这里选择**放行**：不知道不等于不满足；在时间查询里宁可多给一条，
 * 也不愿让用户以为"那时候没有这件事"。这是个**判断**，不是显然的事实，
 * 所以写在这里而不是只写在文档里。
 *
 * `valid_until` 为空才是真正的"没有终点"。
 *
 * ## 为什么必须在 SQL 层
 *
 * 后置过滤会让 top-k **欠返回**：前 k 条全被滤掉时，后面还有合规的却拿不到，
 * 而调用方会以为"只有这么多"。SQL 层的 `WHERE` 先缩集合再排序取前 k，才对。
 *
 * @param {string} alias 表别名（`memory` 或 `m3`）。
 * @param {{ asOf?: string, believedBy?: string }} options
 * @returns {{ clause: string, args: string[] }}
 */
function validityFilter(alias, options) {
  /** @type {string[]} */
  const clauses = []
  /** @type {string[]} */
  const args = []

  if (typeof options.asOf === 'string' && options.asOf.length > 0) {
    clauses.push(
      `AND (${alias}.valid_from IS NULL OR ${alias}.valid_from <= ?)`,
      `AND (${alias}.valid_until IS NULL OR ${alias}.valid_until >= ?)`,
    )
    args.push(options.asOf, options.asOf)
  }

  if (typeof options.believedBy === 'string' && options.believedBy.length > 0) {
    // `believed_at` 缺省时索引层用 `updated_at` 填，所以它总是有值；
    // 仍留 `IS NULL` 分支以防老库回填失败。
    clauses.push(`AND (${alias}.believed_at IS NULL OR ${alias}.believed_at <= ?)`)
    args.push(options.believedBy)
  }

  return { clause: clauses.join('\n           '), args }
}

/**
 * 造形态过滤的 SQL 片段。
 *
 * @param {{ length?: string | string[], structure?: string | string[] } | undefined} shape
 * @returns {{ clause: string, args: string[] }}
 */
function shapeFilter(shape) {
  if (shape === undefined || shape === null) return { clause: '', args: [] }
  /** @type {string[]} */
  const clauses = []
  /** @type {string[]} */
  const args = []

  const lengths = shape.length === undefined
    ? []
    : Array.isArray(shape.length) ? shape.length : [shape.length]
  /** @type {string[]} */
  const validLengths = []
  for (const tier of lengths) {
    if (!LENGTH_TIERS.includes(tier)) {
      throw new MemoryError(ERR.INVALID_ENUM, `unknown length tier ${JSON.stringify(tier)}; expected ${LENGTH_TIERS.join(', ')}`)
    }
    validLengths.push(tier)
  }
  if (validLengths.length > 0) {
    clauses.push(`AND EXISTS (SELECT 1 FROM memory ms WHERE ms.memory_id = f.memory_id AND ms.length_tier IN (${validLengths.map(() => '?').join(', ')}))`)
    args.push(...validLengths)
  }

  const structures = shape.structure === undefined
    ? []
    : Array.isArray(shape.structure) ? shape.structure : [shape.structure]
  /** @type {string[]} */
  const validStructures = []
  for (const tier of structures) {
    if (!STRUCTURE_TIERS.includes(tier)) {
      throw new MemoryError(ERR.INVALID_ENUM, `unknown structure tier ${JSON.stringify(tier)}; expected ${STRUCTURE_TIERS.join(', ')}`)
    }
    validStructures.push(tier)
  }
  if (validStructures.length > 0) {
    clauses.push(`AND EXISTS (SELECT 1 FROM memory ms WHERE ms.memory_id = f.memory_id AND ms.structure_tier IN (${validStructures.map(() => '?').join(', ')}))`)
    args.push(...validStructures)
  }

  return { clause: clauses.join('\n      '), args }
}
/**
 * 候选内容 → 稳定短哈希。
 *
 * 只用于候选行的主键，不需要抗碰撞（碰撞的后果是同一条候选被强化，
 * 而不是数据损坏）。
 *
 * ## 为什么导出
 *
 * 服务层在写入前要**先查观察期里有没有这条候选**（以决定要不要转正）。
 * 如果服务层自己算一遍 id，就会和 `upsertCandidate` 内部的算法不一致——
 * 那样 DEFER 永远查不到、永远转不了正，观察期变成只进不出的漏斗。
 * 这类"两处各自派生同一个键"的 bug 不会报错，只会让功能静默失效，
 * 所以派生只留这一份实现。
 *
 * @param {string} body
 * @param {string} kind
 * @returns {string} 完整的候选 id（含 `mem_cand_` 前缀）。
 */
export function candidateIdFor(body, kind) {
  let hash = 2166136261
  const text = `${kind}\u0000${body.trim()}`
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `mem_cand_${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * 幂等地确保某张表有某一列（U-P2-08）。
 *
 * SQLite 没有 "ADD COLUMN IF NOT EXISTS"，所以要先读 `PRAGMA table_info`。
 * 这件小事值得一个函数，因为**每一步都要做对**：
 *
 * - 先查再加，不是"catch 掉 ALTER 的错误"——吞掉错误就分不清
 *   "列已存在"与"数据库只读"
 * - 加列是纯增量操作，不需要事务，也不会重写已有行
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} table
 * @param {string} column
 * @param {string} type
 * @returns {boolean} 是否真的加了（false = 本来就有）
 */
function ensureColumn(db, table, column, type) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all()
  if (columns.some((row) => String(row.name) === column)) return false
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  return true
}

/**
 * 把"可能是 undefined / 空串 / 非字符串"的值规范化成 `string | null`。
 *
 * 时间字段的语义是"未声明就是 null"，而不是空串——空串会在比较里
 * 变成"比任何日期都小"，那会让 `valid_from <= asOf` 永远为真。
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function nullableText(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}
