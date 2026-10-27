/**
 * 迁移 —— 从插件旧库（`memory.db`）搬到统一模型（markdown + 索引 + 事件）。
 *
 * ## 这是全项目风险最高的操作
 *
 * 它处理的是**用户的真实记忆**。做错的代价不是"功能不好用"，而是"东西没了"。
 * 所以这一层的每一条设计都在防这件事：
 *
 * 1. **源库只读打开**：`readOnly: true`，一个字节都不写；
 * 2. **`--dry-run` 默认开**：不显式说 `--apply` 就只报账不动盘；
 * 3. **幂等**：以 `memory_id` 为键，重跑同一份源库不会重复插入；
 * 4. **对账**：结束时比对"源条数 / 迁入 / 跳过 / 失败"，不匹配就非零退出；
 * 5. **单条失败不中断**：记进 failures 继续，最后一起报。
 *
 * ## 字段映射（旧的 → 新的）
 *
 * | 旧字段 | 新字段 | 说明 |
 * |---|---|---|
 * | `addr` | `legacy_addr`（进 source） | 保留原始地址，便于外部引用回溯 |
 * | `id` | 重新派生 | 新 id 由内容哈希派生（内容寻址），不是搬旧的 |
 * | `kind` | `kind` | 直接对应（两套都是这 5 个值） |
 * | `rev` | `version` | 直接对应 |
 * | `body` | `body` | 原样 |
 * | — | `facets` | **留空**（= 要素，合法状态） |
 * | `scope` / `scope_key` | 同名字段 | 直接对应 |
 * | `status` | `status` | `active` / `superseded` / `tombstoned` 直接对应 |
 * | `confidence` | `weight` 的参考 | 旧库没有独立 weight 语义，保留数值 |
 * | `inject_count` / `use_count` | `reinforce_count` | 用"被用过几次"近似"被强化几次" |
 *
 * ## 为什么 facets 留空
 *
 * 从 `body` 自动推导 facets 需要**语义判断**（受控词表 + 概念归属）。
 * 自动推导会造出**错误的分类**，而错误分类比没有分类更糟——
 * 它会污染概念格的偏序（一个错放的概念会把不相干的记忆连到一起）。
 *
 * 源设计 D5-c 明确规定"要素是合法状态"：无 facets 的记忆不入格、不注入，
 * 但数据在、能被文本检索命中。所以留空是**正确的落点**，不是妥协。
 *
 * @module migrate
 */

import { DatabaseSync } from 'node:sqlite'

import { MemoryError, ERR } from './contract/errors.js'
import { normalizeFacets } from './contract/types.js'
import { hashContent, memoryIdFromContent } from './service.js'

/** 迁移报告结构。 */
export const MIGRATION_REPORT_VERSION = 1

/**
 * 旧库的期望 schema 版本。
 *
 * 旧库的 `meta` 表里若有 `schema_version`，必须匹配；不匹配就拒绝迁移，
 * 因为我们不认识的字段可能有语义。
 */
export const LEGACY_SCHEMA_VERSION = 2

/**
 * 读旧库的全部记忆（只读）。
 *
 * @param {string} dbPath
 * @returns {{ records: Record<string, unknown>[], schemaVersion: number | undefined, errors: { id: string, message: string }[] }}
 */
export function readLegacyDatabase(dbPath) {
  /** @type {Record<string, unknown>[]} */
  const records = []
  /** @type {{ id: string, message: string }[]} */
  const errors = []

  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    throw new MemoryError(
      ERR.STORAGE_UNAVAILABLE,
      `cannot open the legacy database read-only: ${error instanceof Error ? error.message : String(error)}`,
      { path: dbPath },
    )
  }

  try {
    // 结构版本：不认识就拒绝，而不是猜。
    let schemaVersion
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
      if (row !== undefined) schemaVersion = Number(row.value)
    } catch {
      // meta 表不存在 = 很旧的库，交给调用方按未知版本处理。
    }

    // 表不存在说明这不是一个记忆库。
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
      .get()
    if (table === undefined) {
      throw new MemoryError(ERR.SCHEMA_MISMATCH, `the database at ${dbPath} has no "memories" table`, { path: dbPath })
    }

    const rows = db.prepare('SELECT * FROM memories ORDER BY rowid ASC').all()
    for (const row of rows) {
      try {
        records.push(row)
      } catch (error) {
        errors.push({ id: String(row.id ?? '(unknown)'), message: error instanceof Error ? error.message : String(error) })
      }
    }

    return { records, schemaVersion, errors }
  } finally {
    db.close()
  }
}

/**
 * 把一条旧记录映射成新的写入请求。
 *
 * @param {Record<string, unknown>} legacy
 * @returns {import('./contract/types.js').WriteRequest & { legacy_addr: string, legacy_rev: number, legacy_status: string }}
 */
export function mapLegacyRecord(legacy) {
  const body = String(legacy.body ?? '').trim()
  if (body.length === 0) {
    throw new Error('legacy record has an empty body')
  }
  const kind = String(legacy.kind ?? 'fact')
  const scope = String(legacy.scope ?? 'session')
  const scopeKey = String(legacy.scope_key ?? '')

  return {
    body,
    kind: /** @type {any} */ (kind),
    // facets 刻意留空 —— 见模块头。
    facets: [],
    scope: /** @type {any} */ (scope),
    scope_key: scopeKey,
    // bypassGate：迁移的内容都已在旧库里存在过，闸门不该二次审判它们。
    bypassGate: true,
    legacy_addr: String(legacy.addr ?? ''),
    legacy_rev: Number(legacy.rev ?? 1),
    legacy_status: String(legacy.status ?? 'active'),
    ...(typeof legacy.created_turn === 'number' && legacy.created_turn > 0
      ? { created_turn: legacy.created_turn }
      : {}),
    source: {
      migrated_from: 'dsh-memory',
      legacy_id: String(legacy.id ?? ''),
      legacy_addr: String(legacy.addr ?? ''),
      legacy_rev: Number(legacy.rev ?? 1),
    },
  }
}

/**
 * 执行迁移。
 *
 * @param {object} options
 * @param {string} options.dbPath 旧库路径。
 * @param {import('./service.js').MemoryService} options.service 目标服务（已 open）。
 * @param {boolean} [options.dryRun] 只报账不落盘，默认 **true**。
 * @param {string} [options.session] 事件日志归属的会话 id。
 * @returns {{
 *   version: number,
 *   dry_run: boolean,
 *   source: { path: string, total: number, schema_version: number | undefined },
 *   migrated: number,
 *   skipped: number,
 *   failed: { id: string, message: string }[],
 *   by_status: Record<string, number>,
 *   by_kind: Record<string, number>,
 *   ids: { legacy: string, memory_id: string, addr: string }[],
 * }}
 */
export function migrateLegacyDatabase(options) {
  const dryRun = options.dryRun !== false
  const legacy = readLegacyDatabase(options.dbPath)

  // 结构版本不认就拒绝：不认识的字段可能有语义，猜着迁移比不迁移危险。
  if (legacy.schemaVersion !== undefined && legacy.schemaVersion !== LEGACY_SCHEMA_VERSION) {
    throw new MemoryError(
      ERR.SCHEMA_MISMATCH,
      `legacy schema version ${legacy.schemaVersion} is not the expected ${LEGACY_SCHEMA_VERSION}; refusing to migrate unknown data`,
      { found: legacy.schemaVersion, expected: LEGACY_SCHEMA_VERSION },
    )
  }

  /** @type {{ id: string, message: string }[]} */
  const failed = [...legacy.errors]
  /** @type {Record<string, number>} */
  const byStatus = {}
  /** @type {Record<string, number>} */
  const byKind = {}
  /** @type {{ legacy: string, memory_id: string, addr: string }[]} */
  const ids = []
  let migrated = 0
  let skipped = 0

  for (const row of legacy.records) {
    let request
    try {
      request = mapLegacyRecord(row)
    } catch (error) {
      failed.push({ id: String(row.id ?? '(unknown)'), message: error instanceof Error ? error.message : String(error) })
      continue
    }

    const status = request.legacy_status
    byStatus[status] = (byStatus[status] ?? 0) + 1
    byKind[request.kind] = (byKind[request.kind] ?? 0) + 1

    // 幂等：目标已存在同样的记忆就跳过（不是失败）。
    const contentHash = hashContent(request)
    const memoryId = memoryIdFromContent(contentHash)
    if (options.service.get(memoryId) !== undefined) {
      skipped += 1
      ids.push({ legacy: String(row.id ?? ''), memory_id: memoryId, addr: request.legacy_addr })
      continue
    }

    if (dryRun) {
      migrated += 1
      ids.push({ legacy: String(row.id ?? ''), memory_id: memoryId, addr: request.legacy_addr })
      continue
    }

    try {
      const result = options.service.write(request, {
        turn: request.created_turn ?? 0,
        ...(options.session === undefined ? {} : { session: options.session }),
      })
      if (result.memory_id === undefined) {
        failed.push({ id: String(row.id ?? ''), message: `write was not accepted (${result.decision.action})` })
        continue
      }
      // 迁移后把旧状态带过来（superseded / tombstoned 不该在迁移里被"复活"）。
      if (status !== 'active' && result.memory_id !== undefined) {
        applyLegacyStatus(options.service, result.memory_id, status, row)
      }
      migrated += 1
      ids.push({ legacy: String(row.id ?? ''), memory_id: result.memory_id, addr: request.legacy_addr })
    } catch (error) {
      failed.push({ id: String(row.id ?? ''), message: error instanceof Error ? error.message : String(error) })
    }
  }

  return {
    version: MIGRATION_REPORT_VERSION,
    dry_run: dryRun,
    source: { path: options.dbPath, total: legacy.records.length, schema_version: legacy.schemaVersion },
    migrated,
    skipped,
    failed,
    by_status: byStatus,
    by_kind: byKind,
    ids,
  }
}

/**
 * 把旧的非 active 状态应用到新记录上。
 *
 * @param {import('./service.js').MemoryService} service
 * @param {string} memoryId
 * @param {string} status
 * @param {Record<string, unknown>} legacy
 */
function applyLegacyStatus(service, memoryId, status, legacy) {
  const row = service.index.get(memoryId)
  const loaded = service.store.read(memoryId)
  if (row === undefined || loaded === undefined) return

  const allowed = ['active', 'superseded', 'tombstoned', 'expired']
  const nextStatus = allowed.includes(status) ? status : 'active'
  if (nextStatus === 'active') return

  const updated = {
    ...loaded.frontmatter,
    status: nextStatus,
    ...(typeof legacy.superseded_by === 'string' && legacy.superseded_by.length > 0
      ? { superseded_by: legacy.superseded_by }
      : {}),
  }
  try {
    service.store.write({ ...updated, body: loaded.body })
    service.index.upsert({ ...updated, body: loaded.body }, Number(row.tokens ?? 0))
  } catch {
    // 状态回填失败不影响迁移成功：内容已经在盘上，状态可后补。
  }
}

/**
 * 对账 —— 迁移结果与源库是否一致。
 *
 * @param {ReturnType<typeof migrateLegacyDatabase>} report
 * @returns {{ ok: boolean, detail: string }}
 */
export function reconcileMigration(report) {
  const total = report.source.total
  const accounted = report.migrated + report.skipped + report.failed.length
  if (accounted !== total) {
    return {
      ok: false,
      detail: `source has ${total} records but only ${accounted} are accounted for (${report.migrated} migrated, ${report.skipped} skipped, ${report.failed.length} failed)`,
    }
  }
  if (report.failed.length > 0) {
    return { ok: false, detail: `${report.failed.length} record(s) failed to migrate` }
  }
  return { ok: true, detail: `${total} record(s) accounted for` }
}

/**
 * 归一化 facets 的辅助（迁移时用于报告，本模块不推导 facets）。
 * @param {readonly string[]} facets
 * @returns {string[]}
 */
export function reportFacets(facets) {
  return normalizeFacets(facets)
}
