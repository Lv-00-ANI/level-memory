/**
 * 迁移测试 —— 这是全项目风险最高的操作，测试必须钉住"不丢数据"。
 *
 * 三类用例：
 * 1. 映射正确（旧字段 → 新字段，facets 留空是**有意**的）；
 * 2. 幂等与对账（重跑不重复、账目对得上）；
 * 3. 拒绝不认识的数据（宁可不迁移，也不猜）。
 *
 * @module test/contract/migrate.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { MemoryService } from '../../src/service.js'
import { mapLegacyRecord, migrateLegacyDatabase, readLegacyDatabase, reconcileMigration } from '../../src/migrate.js'

/** @type {string} */
let dir
/** @type {string} */
let legacyPath
/** @type {MemoryService} */
let service

/**
 * 造一个旧库（只用于测试，schema 与真实旧库对齐）。
 *
 * @param {object[]} rows
 * @param {{ schemaVersion?: number }} [options]
 */
function createLegacyDb(rows, options = {}) {
  const db = new DatabaseSync(legacyPath)
  db.exec(`
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      addr TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      norm_body TEXT NOT NULL,
      tokens TEXT NOT NULL,
      rev INTEGER NOT NULL,
      scope TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      source TEXT NOT NULL,
      created_turn INTEGER NOT NULL DEFAULT 0,
      created_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by TEXT,
      confidence REAL NOT NULL DEFAULT 1.0,
      weight REAL NOT NULL DEFAULT 1.0,
      inject_count INTEGER NOT NULL DEFAULT 0,
      use_count INTEGER NOT NULL DEFAULT 0,
      last_inject_turn INTEGER,
      readset TEXT NOT NULL DEFAULT '[]'
    )
  `)
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  if (options.schemaVersion !== undefined) {
    db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run('schema_version', String(options.schemaVersion))
  }
  const insert = db.prepare(
    `INSERT INTO memories(id, addr, kind, body, norm_body, tokens, rev, scope, scope_key, source, created_turn, status, superseded_by, confidence, weight, inject_count, use_count)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  rows.forEach((row, index) => {
    insert.run(
      row.id ?? `m${index}`,
      row.addr ?? `mem://dsh-plugin/${String(index).padStart(16, '0')}`,
      row.kind ?? 'fact',
      row.body ?? '构建用 pnpm',
      row.norm_body ?? String(row.body ?? '构建用 pnpm').toLowerCase(),
      row.tokens ?? '[]',
      row.rev ?? 1,
      row.scope ?? 'session',
      row.scope_key ?? 'sess-1',
      row.source ?? 'llm',
      row.created_turn ?? 1,
      row.status ?? 'active',
      row.superseded_by ?? null,
      row.confidence ?? 1,
      row.weight ?? 1,
      row.inject_count ?? 0,
      row.use_count ?? 0,
    )
  })
  db.close()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-mig-'))
  legacyPath = join(dir, 'memory.db')
  service = new MemoryService({ home: join(dir, 'new'), now: () => '2026-10-27T00:00:00.000Z' })
  service.open()
})

afterEach(() => {
  service.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 句柄释放偶发延迟。
  }
})

// ══════════════════════════════════════════════════════════════════
// 映射
// ══════════════════════════════════════════════════════════════════

describe('mapLegacyRecord：字段映射', () => {
  test('kind / rev / body / scope 直接对应', () => {
    const mapped = mapLegacyRecord({
      addr: 'mem://dsh-plugin/abc',
      kind: 'decision',
      body: '构建用 pnpm',
      rev: 3,
      scope: 'workspace',
      scope_key: 'C:/repo',
    })
    assert.equal(mapped.kind, 'decision')
    assert.equal(mapped.body, '构建用 pnpm')
    assert.equal(mapped.scope, 'workspace')
    assert.equal(mapped.scope_key, 'C:/repo')
    assert.equal(mapped.legacy_rev, 3)
    assert.equal(mapped.legacy_addr, 'mem://dsh-plugin/abc')
  })

  test('facets 留空 —— 这是有意的（自动推导会污染概念格）', () => {
    const mapped = mapLegacyRecord({ body: '构建用 pnpm', kind: 'fact' })
    assert.deepEqual(mapped.facets, [])
  })

  test('bypassGate 开 —— 已在旧库里的内容不该被闸门二次审判', () => {
    const mapped = mapLegacyRecord({ body: '好的', kind: 'fact' })
    assert.equal(mapped.bypassGate, true, 'migrated content already existed; the gate must not re-judge it')
  })

  test('来源被记录，便于回溯', () => {
    const mapped = mapLegacyRecord({ id: 'm1', addr: 'a', body: 'x', rev: 2 })
    assert.equal(/** @type {any} */ (mapped.source).migrated_from, 'dsh-memory')
    assert.equal(/** @type {any} */ (mapped.source).legacy_id, 'm1')
  })

  test('空正文被拒', () => {
    assert.throws(() => mapLegacyRecord({ body: '   ' }), /empty body/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 只读与拒绝
// ══════════════════════════════════════════════════════════════════

describe('源库只读', () => {
  test('读取不修改源库（行数不变）', () => {
    createLegacyDb([{ body: '构建用 pnpm' }], { schemaVersion: 2 })
    const before = readLegacyDatabase(legacyPath)
    const after = readLegacyDatabase(legacyPath)
    assert.equal(before.records.length, 1)
    assert.equal(after.records.length, 1)
  })

  test('结构版本不认就拒绝迁移（宁可不迁，也不猜）', () => {
    createLegacyDb([{ body: 'x' }], { schemaVersion: 99 })
    assert.throws(
      () => migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: true }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_FATAL_SCHEMA')
        assert.match(/** @type {any} */ (error).message, /refusing to migrate unknown data/)
        return true
      },
    )
  })

  test('不是记忆库时给出明确错误', () => {
    const db = new DatabaseSync(legacyPath)
    db.exec('CREATE TABLE unrelated (x)')
    db.close()
    assert.throws(() => readLegacyDatabase(legacyPath), /no "memories" table/)
  })
})

// ══════════════════════════════════════════════════════════════════
// dry-run
// ══════════════════════════════════════════════════════════════════

describe('dry-run 默认开', () => {
  test('不显式说 apply 就不落盘', () => {
    createLegacyDb([{ body: '构建用 pnpm' }, { body: '测试用 vitest' }], { schemaVersion: 2 })
    const report = migrateLegacyDatabase({ dbPath: legacyPath, service })
    assert.equal(report.dry_run, true)
    assert.equal(report.migrated, 2, 'the report must show what WOULD happen')
    assert.equal(service.index.count(), 0, 'but nothing may be written')
  })

  test('显式 apply 才真的写', () => {
    createLegacyDb([{ body: '构建用 pnpm' }], { schemaVersion: 2 })
    const report = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    assert.equal(report.dry_run, false)
    assert.equal(report.migrated, 1)
    assert.equal(service.index.count(), 1)
  })
})

// ══════════════════════════════════════════════════════════════════
// 幂等
// ══════════════════════════════════════════════════════════════════

describe('幂等：重跑不重复插入', () => {
  test('同一份源库迁两次，条数不变', () => {
    createLegacyDb([{ body: '构建用 pnpm' }, { body: '测试用 vitest' }], { schemaVersion: 2 })
    const first = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    assert.equal(first.migrated, 2)

    const second = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    assert.equal(second.migrated, 0)
    assert.equal(second.skipped, 2)
    assert.equal(service.index.count(), 2)
  })
})

// ══════════════════════════════════════════════════════════════════
// 状态保持
// ══════════════════════════════════════════════════════════════════

describe('状态保持：迁移不该复活已遗忘的记忆', () => {
  test('tombstoned 迁过去仍是 tombstoned', () => {
    createLegacyDb([{ body: '这条已经被遗忘了', status: 'tombstoned' }], { schemaVersion: 2 })
    migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    const rows = service.store.scan().records
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'tombstoned')
  })

  test('superseded 迁过去仍是 superseded，并保留指向', () => {
    createLegacyDb(
      [{ body: '旧的决定', status: 'superseded', superseded_by: 'mem_other' }],
      { schemaVersion: 2 },
    )
    migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    const rows = service.store.scan().records
    assert.equal(rows[0].status, 'superseded')
    assert.equal(rows[0].superseded_by, 'mem_other')
  })

  test('报告按状态与 kind 分组', () => {
    createLegacyDb(
      [
        { body: 'a 内容', kind: 'fact', status: 'active' },
        { body: 'b 内容', kind: 'preference', status: 'active' },
        { body: 'c 内容', kind: 'fact', status: 'tombstoned' },
      ],
      { schemaVersion: 2 },
    )
    const report = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: true })
    assert.equal(report.by_status.active, 2)
    assert.equal(report.by_status.tombstoned, 1)
    assert.equal(report.by_kind.fact, 2)
    assert.equal(report.by_kind.preference, 1)
  })
})

// ══════════════════════════════════════════════════════════════════
// 对账
// ══════════════════════════════════════════════════════════════════

describe('对账：账目必须对得上', () => {
  test('全部成功时对账通过', () => {
    createLegacyDb([{ body: '构建用 pnpm' }, { body: '测试用 vitest' }], { schemaVersion: 2 })
    const report = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    const check = reconcileMigration(report)
    assert.equal(check.ok, true, check.detail)
  })

  test('有失败时对账不通过', () => {
    createLegacyDb([{ body: '构建用 pnpm' }, { body: '   ' }], { schemaVersion: 2 })
    const report = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    const check = reconcileMigration(report)
    assert.equal(check.ok, false)
    assert.match(check.detail, /failed/)
  })

  test('账目缺项时对账不通过（防止静默丢条）', () => {
    const fake = {
      version: 1,
      dry_run: false,
      source: { path: 'x', total: 10, schema_version: 2 },
      migrated: 3,
      skipped: 0,
      failed: [],
      by_status: {},
      by_kind: {},
      ids: [],
    }
    const check = reconcileMigration(/** @type {any} */ (fake))
    assert.equal(check.ok, false)
    assert.match(check.detail, /only 3 are accounted for/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 真实形态：空库
// ══════════════════════════════════════════════════════════════════

describe('空库：迁移是安全的空操作', () => {
  test('0 条记录时报告全零，对账通过', () => {
    createLegacyDb([], { schemaVersion: 2 })
    const report = migrateLegacyDatabase({ dbPath: legacyPath, service, dryRun: false })
    assert.equal(report.source.total, 0)
    assert.equal(report.migrated, 0)
    assert.equal(reconcileMigration(report).ok, true)
  })
})
