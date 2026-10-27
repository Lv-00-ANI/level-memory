/**
 * SQLite 后端 —— 记忆的持久化与检索。
 *
 * ## 为什么用 `node:sqlite` 而不是 better-sqlite3
 *
 * `node:sqlite` 是 **Node 24 内置**模块，零依赖、零编译脚本。这一点对本插件
 * 是决定性的：DSH 的插件安装器遇到未审核的构建脚本会 fail closed，任何
 * 需要编译的原生模块都会让安装流程变成一道人工审批。默认档要"纯本地零依赖"，
 * 就只能用内置的。
 *
 * 代价：`node:sqlite` 在 Node 24 上仍是实验性 API，行为可能在未来版本微调。
 * 因此本文件把所有 SQL 收敛在这一层，上层不直接接触 SQL——真要迁移到
 * better-sqlite3，只改这里。
 *
 * ## 中文检索的关键问题
 *
 * FTS5 的 `unicode61` 分词器对中文按**连续 CJK 串**切词：一句
 * "用户偏好中文回答" 会被当成一个 token，搜"中文"搜不到。
 *
 * 解决方案是 **bigram**：把 CJK 文本预切成相邻两字一组
 * （"用户偏好" → "用户 户偏 偏好"），存进单独的 FTS 列。查询时同样切
 * bigram，就能命中。
 *
 * 为什么是 bigram 而不是单字：
 *   - 单字索引体积小但**几乎没有区分度**（"的""是"到处都有），召回噪音巨大；
 *   - 三字及以上的 n-gram 召回率下降，且索引膨胀；
 *   - bigram 是中文信息检索里长期验证过的折中，且 2 是一个阈值：它恰好能
 *     表达大部分中文双字词。
 *
 * **必须诚实地说明边界**：bigram + BM25 仍然只是**词形匹配**，不是语义匹配。
 * 搜"怎么处理缓存失效"不会命中一条写着"避免前缀被改写"的记忆——除非两者
 * 共享 bigram。真正的语义召回需要向量（`embeddingApi` / `embeddingLocal`）。
 * `memory_stats` 会明确显示当前档位，不让用户误以为这是语义检索。
 *
 * @module
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { addrOf, normalizeBody } from '../contracts/index.js'

/**
 * 数据库 schema 版本。任何 schema 变更都必须递增并写迁移。
 */
/**
 * 判断一张表是否有某一列。
 *
 * 迁移代码用它做幂等检查：`ALTER TABLE ... ADD COLUMN` 不是幂等的，
 * 重复执行会抛 `duplicate column name`，而迁移抛错意味着库打不开。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} table
 * @param {string} column
 * @returns {boolean}
 */
function hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  for (const row of rows) {
    if (/** @type {{ name?: unknown }} */ (row).name === column) return true
  }
  return false
}

export const SCHEMA_VERSION = 2

/**
 * CJK 字符范围（含扩展 A 与基本区）。
 *
 * 不含扩展 B 及以后（U+20000+）：那些是罕见字，用 `\u{...}` 处理会让切分
 * 逻辑复杂化，而收益极小。若将来确实要支持，扩展这里的字符类即可。
 */
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/

/**
 * 把文本切成检索用的 token 序列。
 *
 * 规则：
 *   - CJK 字符：相邻两字组成一个 bigram（单字落单时保留单字）
 *   - 非 CJK：按空白与非字母数字切分，保留长度 ≥ 1 的片段（小写化）
 *
 * 为什么非 CJK 也要处理：记忆正文里必然混有英文标识符（`pnpm`、`mem://`）。
 * 这些用 unicode61 就能正确分词，但因为我们要把 CJK 手工拆开，就必须
 * 自己产出一份完整的 token 序列，否则英文部分会丢。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  /** @type {string[]} */
  const tokens = []
  let latinRun = ''
  /** @type {string[]} */
  let cjkRun = []

  /** 冲刷当前英文片段。 */
  const flushLatin = () => {
    if (latinRun.length > 0) {
      tokens.push(latinRun.toLowerCase())
      latinRun = ''
    }
  }
  /** 冲刷当前 CJK 片段，产出 bigram。 */
  const flushCjk = () => {
    if (cjkRun.length === 0) return
    if (cjkRun.length === 1) {
      tokens.push(cjkRun[0])
    } else {
      for (let index = 0; index + 1 < cjkRun.length; index += 1) {
        tokens.push(cjkRun[index] + cjkRun[index + 1])
      }
    }
    cjkRun = []
  }

  for (const char of text) {
    if (CJK_RE.test(char)) {
      flushLatin()
      cjkRun.push(char)
      if (cjkRun.length > 64) flushCjk()
      continue
    }
    flushCjk()
    if (/[A-Za-z0-9_]/.test(char)) {
      latinRun += char
      if (latinRun.length > 64) flushLatin()
    } else {
      flushLatin()
    }
  }
  flushLatin()
  flushCjk()
  return tokens
}

/**
 * 把 token 序列拼成 FTS5 的 MATCH 表达式。
 *
 * 每个 token 都加双引号转义：FTS5 的查询语法里 `OR`、`NEAR`、`*`、`^` 等
 * 都是操作符，用户输入里出现这些字符会让查询变成**语法**而不是**数据**。
 * 引号把它们锁成字面量。
 *
 * 用 `OR` 连接而不是 `AND`：AND 要求全部 token 都命中，在长查询下几乎总是
 * 返回空；OR 配合 bm25 排序，命中越多的文档分数越好，这是更合适的召回策略。
 *
 * @param {readonly string[]} tokens
 * @returns {string}
 */
export function buildMatchExpression(tokens) {
  const unique = [...new Set(tokens)].filter((token) => token.length > 0)
  if (unique.length === 0) return ''
  return unique.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ')
}

/**
 * SQLite 记忆存储。
 */
export class SqliteStore {
  /**
   * @param {object} options
   * @param {string} options.path 数据库文件路径，或 `:memory:`。
   */
  constructor(options) {
    /** @type {string} */
    this.path = options.path
    /** @type {import('node:sqlite').DatabaseSync | null} */
    this.db = null
  }

  /**
   * 打开数据库并建立 schema。
   *
   * 用 WAL 而不是默认的 rollback journal：WAL 允许读写并发，且崩溃恢复更快。
   * 对于"每轮都要写一条记忆、同时还要并发召回"的用法，这是合适的。
   *
   * @returns {this}
   */
  open() {
    this.db = new DatabaseSync(this.path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
    return this
  }

  /** 关闭数据库（幂等）。 */
  close() {
    if (this.db === null) return
    try {
      this.db.close()
    } finally {
      this.db = null
    }
  }

  /**
   * 建立或迁移 schema。
   *
   * 用 `user_version` 做版本标记：这是 SQLite 的原生机制，比自建版本表
   * 少一次查询、少一张表、少一处可能不一致的状态。
   */
  migrate() {
    const db = this.requireDb()
    const row = db.prepare('PRAGMA user_version').get()
    const current = typeof row?.user_version === 'number' ? row.user_version : 0
    if (current >= SCHEMA_VERSION) return
    if (current === 0) {
      db.exec(`
        CREATE TABLE memories (          id            TEXT PRIMARY KEY,
          addr          TEXT NOT NULL UNIQUE,
          kind          TEXT NOT NULL,
          body          TEXT NOT NULL,
          norm_body     TEXT NOT NULL,
          tokens        TEXT NOT NULL,
          rev           INTEGER NOT NULL,
          scope         TEXT NOT NULL,
          scope_key     TEXT NOT NULL,
          source        TEXT NOT NULL,
          created_turn  INTEGER NOT NULL DEFAULT 0,
          created_seq   INTEGER NOT NULL DEFAULT 0,
          created_at    INTEGER NOT NULL DEFAULT 0,
          status        TEXT NOT NULL DEFAULT 'active',
          superseded_by TEXT,
          confidence    REAL NOT NULL DEFAULT 1.0,
          weight        REAL NOT NULL DEFAULT 1.0,
          inject_count  INTEGER NOT NULL DEFAULT 0,
          use_count     INTEGER NOT NULL DEFAULT 0,
          last_inject_turn INTEGER,
          readset       TEXT NOT NULL DEFAULT '[]'
        );
        CREATE INDEX ix_memories_scope ON memories(scope, scope_key, status);
        CREATE INDEX ix_memories_kind ON memories(kind, status);
        CREATE INDEX ix_memories_rev ON memories(rev);

        CREATE VIRTUAL TABLE memories_fts USING fts5(
          tokens,
          content='',
          tokenize='unicode61'
        );

        CREATE TABLE recall_log (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          turn          INTEGER NOT NULL,
          snapshot_id   TEXT NOT NULL,
          addr          TEXT NOT NULL,
          rank          INTEGER NOT NULL,
          score         REAL NOT NULL,
          injected      INTEGER NOT NULL,
          reject_reason TEXT
        );
        CREATE INDEX ix_recall_snapshot ON recall_log(snapshot_id);

        CREATE TABLE meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)
    }

    // ── v1 → v2：写入闸门所需的列与候选表 ─────────────────────────
    //
    // 加列为的是**强化**语义：同一条内容重复写入时，不新增行而是把
    // `reinforce_count` 加一。这是"多提几次就更重要"的可观测证据，
    // 也让检索排序有依据（高频被提到的偏好该排在前面）。
    //
    // ## 迁移必须可重入
    //
    // 用 `PRAGMA table_info` 先查列是否存在，而不是直接 `ALTER TABLE`。
    // 理由是真实会遇到的两种情形：上次迁移中途失败（列加上了但
    // `user_version` 没写入）、以及库被别的版本以不同顺序创建过。
    // 直接 ALTER 会报 `duplicate column name`，而迁移出错的代价是
    // **用户的数据打不开**——宁可多查一次。
    if (current < 2) {
      if (!hasColumn(db, 'memories', 'reinforce_count')) {
        db.exec('ALTER TABLE memories ADD COLUMN reinforce_count INTEGER NOT NULL DEFAULT 0')
      }
      if (!hasColumn(db, 'memories', 'last_reinforced_turn')) {
        db.exec('ALTER TABLE memories ADD COLUMN last_reinforced_turn INTEGER')
      }
      // 候选表：`DEFER` 的落点。
      //
      // 它不是"待审批队列"（我们没有审批界面），而是**有期限的观察期**：
      // 同一条内容再出现一次就转正；超过 TTL 没再出现就清理并留审计。
      // 没有出口的 DEFER 等于带额外步骤的静默丢弃。
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_candidates (
          addr           TEXT NOT NULL,
          kind           TEXT NOT NULL,
          body           TEXT NOT NULL,
          scope          TEXT NOT NULL,
          scope_key      TEXT NOT NULL,
          confidence     REAL NOT NULL,
          first_turn     INTEGER NOT NULL,
          last_turn      INTEGER NOT NULL,
          sightings      INTEGER NOT NULL DEFAULT 1,
          source         TEXT NOT NULL DEFAULT '{}',
          PRIMARY KEY (addr, kind)
        );
        CREATE INDEX IF NOT EXISTS ix_candidates_turn ON memory_candidates(last_turn);
      `)
    }

    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  }

  /**
   * 取数据库句柄，未打开时抛错。
   *
   * 为什么抛错而不是自动打开：自动打开会把"生命周期错误"变成"能跑但资源
   * 泄漏"。调用方必须显式管理 open/close。
   *
   * @returns {import('node:sqlite').DatabaseSync}
   */
  requireDb() {
    if (this.db === null) throw new Error('SqliteStore is not open; call open() first')
    return this.db
  }

  /**
   * 取当前 rev 水位（下一个可用 rev 减一）。
   * @returns {number}
   */
  currentRev() {
    const row = this.requireDb().prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM memories').get()
    return typeof row?.rev === 'number' ? row.rev : 0
  }

  /**
   * 写入一条记忆。
   *
   * 去重语义：内容寻址让"同一条记忆重复写入"得到同一个 addr。此时**不新增
   * 行**，而是返回既有 rev 并标记 `deduplicated: true`。这比"报错"温和，
   * 比"插入重复行"正确——记忆系统里同一条偏好多提几次是常态。
   *
   * @param {object} entry
   * @param {string} entry.body
   * @param {string} entry.kind
   * @param {string} entry.scope
   * @param {string} entry.scopeKey
   * @param {Record<string, unknown>} entry.source
   * @param {number} [entry.confidence]
   * @param {number} [entry.turn]
   * @param {number} [entry.seq]
   * @param {readonly string[]} [entry.readset]
   * @param {(kind: string) => boolean} isSupersedable 判断某类型是否允许自动取代
   * @returns {{ rev: number, addr: string, deduplicated: boolean, superseded: string[] }}
   */
  insert(entry, isSupersedable) {
    const db = this.requireDb()
    const normBody = normalizeBody(entry.body)
    const addr = addrOf(entry.kind, normBody)
    const id = addr.slice(addr.lastIndexOf('/') + 1)

    const existing = db.prepare('SELECT rev, status FROM memories WHERE addr = ?').get(addr)
    if (existing !== undefined) {
      return {
        rev: /** @type {number} */ (existing.rev),
        addr,
        deduplicated: true,
        superseded: [],
      }
    }

    const rev = this.currentRev() + 1
    const tokens = tokenize(normBody).join(' ')

    db.exec('BEGIN')
    try {
      db.prepare(`
        INSERT INTO memories (
          id, addr, kind, body, norm_body, tokens, rev, scope, scope_key, source,
          created_turn, created_seq, created_at, confidence, readset
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        addr,
        entry.kind,
        entry.body,
        normBody,
        tokens,
        rev,
        entry.scope,
        entry.scopeKey,
        JSON.stringify(entry.source),
        entry.turn ?? 0,
        entry.seq ?? 0,
        Date.now(),
        entry.confidence ?? 1.0,
        JSON.stringify(entry.readset ?? []),
      )
      db.prepare('INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)').run(rev, tokens)

      // 取代链：同 kind + 同 scope + active，且该类型允许取代时，把旧条目标 superseded。
      /** @type {string[]} */
      const superseded = []
      if (isSupersedable(entry.kind)) {
        const olds = db.prepare(`
          SELECT addr FROM memories
          WHERE kind = ? AND scope = ? AND scope_key = ? AND status = 'active' AND addr != ?
          ORDER BY rev ASC
        `).all(entry.kind, entry.scope, entry.scopeKey, addr)
        for (const old of olds) {
          const oldAddr = String(old.addr)
          db.prepare('UPDATE memories SET status = ?, superseded_by = ? WHERE addr = ?').run('superseded', addr, oldAddr)
          superseded.push(oldAddr)
        }
      }
      db.exec('COMMIT')
      return { rev, addr, deduplicated: false, superseded }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * 全文检索。
   *
   * 排序键刻意显式：`bm25 asc`（FTS5 里 bm25 是负数，越小越相关）→
   * `statusRank asc` → `rev desc` → `addr asc`。最后用 addr 收尾保证全序，
   * 因此同一查询在任意两次调用中顺序一致（确定性契约）。
   *
   * @param {object} params
   * @param {string} params.matchExpression FTS5 MATCH 表达式；空串表示不做全文过滤。
   * @param {Array<{ scope: string, scopeKey: string }>} params.scopes
   * @param {readonly string[]} params.statuses
   * @param {number} params.asOf rev 水位上限。
   * @param {number} params.limit
   * @returns {Array<Record<string, unknown>>}
   */
  search(params) {
    const db = this.requireDb()
    const scopeClause = params.scopes.map(() => '(scope = ? AND scope_key = ?)').join(' OR ')
    const scopeParams = []
    for (const scope of params.scopes) scopeParams.push(scope.scope, scope.scopeKey)
    const statusPlaceholders = params.statuses.map(() => '?').join(', ')

    if (params.matchExpression.length === 0) {
      const sql = `
        SELECT addr, kind, body, rev, status, scope, scope_key, source, weight, confidence,
               0 AS score
        FROM memories
        WHERE (${scopeClause}) AND status IN (${statusPlaceholders}) AND rev <= ?
        -- 无全文匹配时按"会话位置"倒序（最近的优先），再按 addr 定序。
        -- 不用 rev：rev 是全局写入序号，跨会话比较没有语义，且依赖写入时序。
        ORDER BY created_seq DESC, addr ASC
        LIMIT ?
      `
      return db.prepare(sql).all(...scopeParams, ...params.statuses, params.asOf, params.limit).map(toHit)
    }

    const sql = `
      SELECT m.addr, m.kind, m.body, m.rev, m.status, m.scope, m.scope_key, m.source,
             m.weight, m.confidence, bm25(memories_fts) AS score
      FROM memories_fts
      JOIN memories m ON m.rev = memories_fts.rowid
      WHERE memories_fts MATCH ?
        AND (${scopeClause}) AND m.status IN (${statusPlaceholders}) AND m.rev <= ?
      -- 排序键只用内容派生量，不用 rev。
      -- 为什么：rev 是插入序号，取决于写入顺序。若 score 并列时用 rev 兜底，
      -- 那么"同一批记忆以不同顺序写入"会得到不同的召回顺序——确定性契约
      -- 就此破裂。addr 是内容哈希，与写入顺序无关，才能保证可复跑。
      ORDER BY score ASC, m.kind ASC, m.addr ASC
      LIMIT ?
    `
    return db
      .prepare(sql)
      .all(params.matchExpression, ...scopeParams, ...params.statuses, params.asOf, params.limit)
      .map(toHit)
  }

  /**
   * 列出可参与衰减计算的条目。
   *
   * 只取**可召回**状态（`active` / `superseded`）：已遗忘与已过期的条目
   * 不参与召回，衰减它们没有意义，还会白白消耗写回带宽。
   *
   * 按 `rev DESC` 取最新的一批：新记忆对排序的影响更大，旧的即使权重
   * 略有偏差也不影响结果。
   *
   * @param {number} [limit]
   * @returns {{ addr: string, kind: string, createdTurn: number, weight: number }[]}
   */
  listDecayCandidates(limit = 1000) {
    const rows = this.requireDb()
      .prepare(
        `SELECT addr, kind, created_turn, weight FROM memories
         WHERE status IN ('active', 'superseded')
         ORDER BY rev DESC LIMIT ?`,
      )
      .all(limit)
    return rows.map((row) => ({
      addr: String(row.addr),
      kind: String(row.kind),
      createdTurn: Number(row.created_turn ?? 0),
      weight: Number(row.weight ?? 1),
    }))
  }

  /**
   * 批量写回权重。
   *
   * 单事务：部分成功会让权重处于"一半已衰减一半没衰减"的中间态，而衰减是
   * 基于 age 的绝对计算——中间态不会自我修复，只会让下次计算结果对不上。
   *
   * @param {readonly { addr: string, weight: number }[]} updates
   * @returns {number} 实际更新的行数。
   */
  applyWeights(updates) {
    if (updates.length === 0) return 0
    const db = this.requireDb()
    const statement = db.prepare('UPDATE memories SET weight = ? WHERE addr = ?')
    db.exec('BEGIN')
    try {
      let changed = 0
      for (const update of updates) {
        const result = statement.run(update.weight, update.addr)
        changed += Number(result.changes ?? 0)
      }
      db.exec('COMMIT')
      return changed
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * 按地址读取。
   * @param {string} addr
   * @returns {Record<string, unknown> | undefined}
   */
  getByAddr(addr) {
    const row = this.requireDb()
      .prepare(
        'SELECT addr, kind, body, rev, status, scope, scope_key, source, weight, confidence, ' +
          'superseded_by, reinforce_count, 0 AS score FROM memories WHERE addr = ?',
      )
      .get(addr)
    return row === undefined ? undefined : toHit(row)
  }

  /**
   * 按类型 + 作用域列出（用于 forget 的批量形式）。
   * @param {string} kind
   * @param {string} scope
   * @param {string} scopeKey
   * @returns {string[]}
   */
  listAddrs(kind, scope, scopeKey) {
    const rows = this.requireDb()
      .prepare('SELECT addr FROM memories WHERE kind = ? AND scope = ? AND scope_key = ? AND status = ? ORDER BY addr ASC')
      .all(kind, scope, scopeKey, 'active')
    return rows.map((row) => String(row.addr))
  }

  /**
   * 标 tombstone（**不物理删除**）。
   * @param {readonly string[]} addrs
   * @returns {number} 实际被标记的行数。
   */
  /**
   * 把一组地址标记为 `superseded`，指向同一个后继。
   *
   * 用于记忆库整理（把同一件事的多种说法合并成一条）。与 `tombstone`
   * 的区别：这里**保留可追溯的取代链**——被合并的旧条目仍能查到"它被哪条
   * 取代了"。tombstone 表示"遗忘"，语义不同。
   *
   * 保护：`byAddr` 自己不会被标掉（否则新记忆一写就被自己废弃）。
   *
   * @param {readonly string[]} addrs
   * @param {string} byAddr 后继地址。
   * @returns {number} 实际被标记的行数。
   */
  supersedeBy(addrs, byAddr) {
    if (addrs.length === 0) return 0
    const db = this.requireDb()
    const statement = db.prepare(
      'UPDATE memories SET status = ?, superseded_by = ? WHERE addr = ? AND status = ? AND addr != ?',
    )
    db.exec('BEGIN')
    try {
      let changed = 0
      for (const addr of addrs) {
        const result = statement.run('superseded', byAddr, addr, 'active', byAddr)
        changed += Number(result.changes ?? 0)
      }
      db.exec('COMMIT')
      return changed
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * 强化一条已有记忆（同一内容被再次提到）。
   *
   * ## 为什么不只是"忽略重复"
   *
   * 用户第二次说"构建用 pnpm"是一个信号：这条偏好比只说过一次的那些更
   * 重要。忽略它等于把所有记忆当成同等强度，也让"用户反复强调的约束"和
   * "偶然提过一次的细节"在检索里无法区分。
   *
   * 强化做三件事：
   *   - `reinforce_count + 1`：可观测的"被提到次数"
   *   - `last_reinforced_turn`：最近一次被提到
   *   - `weight` 小幅上调（有上限）：让它在注入排序里靠前
   *
   * 权重上调刻意**保守**（每次 +0.05，上限 1.0）：权重还承担衰减语义，
   * 大幅上调会让"被提过两次"压过"内容更相关"。
   *
   * @param {string} addr
   * @param {number} turn
   * @returns {{ found: boolean, reinforceCount: number, weight: number }}
   */
  reinforce(addr, turn) {
    const db = this.requireDb()
    const row = db.prepare('SELECT reinforce_count, weight FROM memories WHERE addr = ?').get(addr)
    if (row === undefined) return { found: false, reinforceCount: 0, weight: 0 }
    const reinforceCount = Number(row.reinforce_count ?? 0) + 1
    const weight = Math.min(1, Number(row.weight ?? 1) + 0.05)
    db.prepare('UPDATE memories SET reinforce_count = ?, last_reinforced_turn = ?, weight = ? WHERE addr = ?')
      .run(reinforceCount, turn, weight, addr)
    return { found: true, reinforceCount, weight }
  }

  /**
   * 写入或更新一条候选（`DEFER` 的落点）。
   *
   * 已存在时只把 `sightings + 1` 并刷新 `last_turn`——**不改正文**。
   * 正文变了就是另一条候选（内容寻址保证 addr 不同）。
   *
   * @param {object} entry
   * @returns {{ sightings: number }}
   */
  upsertCandidate(entry) {
    const db = this.requireDb()
    const existing = db
      .prepare('SELECT sightings FROM memory_candidates WHERE addr = ? AND kind = ?')
      .get(entry.addr, entry.kind)
    if (existing !== undefined) {
      const sightings = Number(existing.sightings ?? 1) + 1
      db.prepare('UPDATE memory_candidates SET sightings = ?, last_turn = ?, confidence = ? WHERE addr = ? AND kind = ?')
        .run(sightings, entry.turn, entry.confidence, entry.addr, entry.kind)
      return { sightings }
    }
    db.prepare(
      `INSERT INTO memory_candidates
         (addr, kind, body, scope, scope_key, confidence, first_turn, last_turn, sightings, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      entry.addr,
      entry.kind,
      entry.body,
      entry.scope,
      entry.scopeKey,
      entry.confidence,
      entry.turn,
      entry.turn,
      JSON.stringify(entry.source ?? {}),
    )
    return { sightings: 1 }
  }

  /**
   * 取一条候选（用于判断"这是第几次见到"）。
   * @param {string} addr
   * @param {string} kind
   * @returns {{ addr: string, kind: string, body: string, sightings: number, firstTurn: number } | undefined}
   */
  getCandidate(addr, kind) {
    const row = this.requireDb()
      .prepare('SELECT addr, kind, body, sightings, first_turn FROM memory_candidates WHERE addr = ? AND kind = ?')
      .get(addr, kind)
    if (row === undefined) return undefined
    return {
      addr: String(row.addr),
      kind: String(row.kind),
      body: String(row.body),
      sightings: Number(row.sightings ?? 1),
      firstTurn: Number(row.first_turn ?? 0),
    }
  }

  /**
   * 删掉一条候选（转正之后调用）。
   * @param {string} addr
   * @param {string} kind
   * @returns {number}
   */
  dropCandidate(addr, kind) {
    const result = this.requireDb().prepare('DELETE FROM memory_candidates WHERE addr = ? AND kind = ?').run(addr, kind)
    return Number(result.changes ?? 0)
  }

  /**
   * 列出候选（诊断用）。
   * @param {number} [limit]
   * @returns {Array<Record<string, unknown>>}
   */
  listCandidates(limit = 20) {
    const rows = this.requireDb()
      .prepare(
        `SELECT addr, kind, body, scope, scope_key, confidence, first_turn, last_turn, sightings
           FROM memory_candidates ORDER BY last_turn DESC, addr ASC LIMIT ?`,
      )
      .all(limit)
    return rows.map((row) => ({
      addr: String(row.addr),
      kind: String(row.kind),
      body: String(row.body),
      scope: String(row.scope),
      scopeKey: String(row.scope_key),
      confidence: Number(row.confidence),
      firstTurn: Number(row.first_turn),
      lastTurn: Number(row.last_turn),
      sightings: Number(row.sightings),
    }))
  }

  /**
   * 清理超过保留期仍未复现的候选。
   *
   * **返回被清理的行**，让调用方可以写审计：一条"从未复现"的记录也是信息
   * ——它说明我们当初的判断偏宽松。
   *
   * @param {number} currentTurn
   * @param {number} ttlTurns
   * @returns {Array<{ addr: string, kind: string, body: string, sightings: number }>}
   */
  purgeCandidates(currentTurn, ttlTurns) {
    const db = this.requireDb()
    const cutoff = currentTurn - ttlTurns
    const rows = db
      .prepare('SELECT addr, kind, body, sightings FROM memory_candidates WHERE last_turn < ?')
      .all(cutoff)
    if (rows.length === 0) return []
    db.prepare('DELETE FROM memory_candidates WHERE last_turn < ?').run(cutoff)
    return rows.map((row) => ({
      addr: String(row.addr),
      kind: String(row.kind),
      body: String(row.body),
      sightings: Number(row.sightings),
    }))
  }

  /**
   * **只看不删**：列出会因超期被清理的候选（U-P2-04）。
   *
   * ## 为什么需要它
   *
   * 清理是**不可逆**的。原来的顺序是「先删、后审计」——审计写不进去时，
   * 内容已经没了，且没有任何痕迹。
   *
   * 正确顺序是「先看清要删什么 → 写审计 → 确认写成功 → 再删」。
   * 所以需要一个只读的预读方法。
   *
   * @param {number} currentTurn
   * @param {number} ttlTurns
   * @returns {Array<{ addr: string, kind: string, body: string, sightings: number }>}
   */
  expiredCandidates(currentTurn, ttlTurns) {
    const cutoff = currentTurn - ttlTurns
    const rows = this.requireDb()
      .prepare('SELECT addr, kind, body, sightings FROM memory_candidates WHERE last_turn < ?')
      .all(cutoff)
    return rows.map((row) => ({
      addr: String(row.addr),
      kind: String(row.kind),
      body: String(row.body),
      sightings: Number(row.sightings),
    }))
  }

  /**
   * 候选表统计。
   * @returns {{ pending: number, oldestTurn: number | null }}
   */
  candidateStats() {
    const row = this.requireDb()
      .prepare('SELECT COUNT(*) AS n, MIN(first_turn) AS oldest FROM memory_candidates')
      .get()
    const pending = Number(row?.n ?? 0)
    const oldest = row?.oldest
    return { pending, oldestTurn: oldest === null || oldest === undefined ? null : Number(oldest) }
  }

  tombstone(addrs) {
    if (addrs.length === 0) return 0
    const db = this.requireDb()
    const statement = db.prepare('UPDATE memories SET status = ? WHERE addr = ? AND status != ?')
    db.exec('BEGIN')
    try {
      let changed = 0
      for (const addr of addrs) {
        const result = statement.run('tombstoned', addr, 'tombstoned')
        changed += Number(result.changes ?? 0)
      }
      db.exec('COMMIT')
      return changed
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * 记录一次召回（供 feedback 与价值回流使用）。
   * @param {object} record
   * @param {number} record.turn
   * @param {string} record.snapshotId
   * @param {string} record.addr
   * @param {number} record.rank
   * @param {number} record.score
   * @param {boolean} record.injected
   * @param {string} [record.rejectReason]
   */
  logRecall(record) {
    this.requireDb()
      .prepare('INSERT INTO recall_log (turn, snapshot_id, addr, rank, score, injected, reject_reason) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(record.turn, record.snapshotId, record.addr, record.rank, record.score, record.injected ? 1 : 0, record.rejectReason ?? null)
  }

  /**
   * 统计信息（供 `memory_stats` 展示）。
   * @returns {Record<string, unknown>}
   */
  stats() {
    const db = this.requireDb()
    const byKind = db.prepare('SELECT kind, status, COUNT(*) AS n FROM memories GROUP BY kind, status ORDER BY kind ASC, status ASC').all()
    const byStatus = db.prepare('SELECT status, COUNT(*) AS n FROM memories GROUP BY status ORDER BY status ASC').all()
    return {
      rev: this.currentRev(),
      byKind,
      byStatus,
    }
  }

  /**
   * 设置一个 meta 值。
   * @param {string} key
   * @param {string} value
   */
  setMeta(key, value) {
    this.requireDb()
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  /**
   * 读取一个 meta 值。
   * @param {string} key
   * @returns {string | undefined}
   */
  getMeta(key) {
    const row = this.requireDb().prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row === undefined ? undefined : String(row.value)
  }
}

/**
 * 把数据库行转换成对外的命中结构。
 *
 * `source` 存的是 JSON 字符串；解析失败时退回 `{}` 而不是抛错——一条记忆的
 * 出处坏了不该让整个召回失败。
 *
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
function toHit(row) {
  let source = {}
  try {
    const parsed = JSON.parse(String(row.source ?? '{}'))
    if (parsed !== null && typeof parsed === 'object') source = parsed
  } catch {
    source = { parseError: true }
  }
  return {
    addr: String(row.addr),
    kind: String(row.kind),
    body: String(row.body),
    rev: Number(row.rev),
    status: String(row.status),
    scope: String(row.scope),
    scopeKey: String(row.scope_key),
    source,
    weight: Number(row.weight),
    confidence: Number(row.confidence),
    score: Number(row.score ?? 0),
    // 取代链：被合并/被取代的条目仍能查出"它被哪条取代了"。
    // 缺这一列会让"记忆长期保留、可追溯"变成只有结论没有证据。
    supersededBy: typeof row.superseded_by === 'string' && row.superseded_by.length > 0
      ? String(row.superseded_by)
      : null,
    // 同一内容被再次提到的次数（写入闸门的 MERGE 结果）。
    reinforceCount: Number(row.reinforce_count ?? 0),
  }
}

/**
 * 计算一个对象的 sha256（用于 digest）。
 * @param {string} value
 * @returns {string}
 */
export function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
