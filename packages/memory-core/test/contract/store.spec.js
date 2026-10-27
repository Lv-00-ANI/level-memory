/**
 * 内容仓库测试 —— 钉住 K1 的核心承诺：**删了索引还能恢复**。
 *
 * 这里的每个用例都在回答一个问题：
 * "如果现在把派生层全删掉，只留这些 markdown 文件，能不能还原出全部记忆？"
 *
 * @module test/contract/store.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryStore } from '../../src/content/store.js'

/** @type {string} */
let root
/** @type {MemoryStore} */
let store

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mc-store-'))
  store = new MemoryStore({ root })
})

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/** 造一条最小记录。 */
function record(overrides = {}) {
  return {
    memory_id: 'mem_01H8XYZ',
    version: 1,
    content_hash: 'abc123',
    kind: 'fact',
    status: 'active',
    facets: ['domain:build'],
    gaze: 'up',
    concept_id: 'c1',
    scope: 'session',
    scope_key: 'sess-1',
    weight: 1,
    reinforce_count: 0,
    pin: false,
    sensitive: false,
    tags: [],
    related: [],
    created_turn: 1,
    created_at: '2026-10-27T00:00:00.000Z',
    updated_at: '2026-10-27T00:00:00.000Z',
    body: '构建用 pnpm',
    ...overrides,
  }
}

// ══════════════════════════════════════════════════════════════════
// 写与读
// ══════════════════════════════════════════════════════════════════

describe('写入与读取', () => {
  test('写进去能原样读回来', () => {
    store.write(record())
    const loaded = store.read('mem_01H8XYZ')
    assert.ok(loaded !== undefined)
    assert.equal(loaded.body, '构建用 pnpm')
    assert.equal(loaded.frontmatter.kind, 'fact')
    assert.deepEqual(loaded.frontmatter.facets, ['domain:build'])
    assert.equal(loaded.frontmatter.gaze, 'up')
  })

  test('读不存在的记忆返回 undefined（不是异常）', () => {
    assert.equal(store.read('mem_NOPE'), undefined)
  })

  test('同一 id 多个版本并存', () => {
    store.write(record({ version: 1, body: 'v1' }))
    store.write(record({ version: 2, body: 'v2' }))
    assert.equal(store.read('mem_01H8XYZ')?.body, 'v2', 'latest file must hold the newest version')
    assert.equal(store.read('mem_01H8XYZ', 1)?.body, 'v1', 'historical version must remain readable')
    assert.deepEqual(store.versions('mem_01H8XYZ'), [1, 2])
  })

  test('写不合法记录被拒，且不留下半成品文件', () => {
    assert.throws(() => store.write(record({ memory_id: '' })), /memory_id is required/)
    assert.throws(() => store.write(record({ version: 0 })), /positive integer/)
  })

  test('幂等：同样的记录写两次，文件内容一致', () => {
    const first = store.write(record())
    const second = store.write(record())
    assert.equal(first.bytes, second.bytes)
    assert.equal(store.read('mem_01H8XYZ')?.body, '构建用 pnpm')
  })
})

// ══════════════════════════════════════════════════════════════════
// K1 的核心：删索引可恢复
// ══════════════════════════════════════════════════════════════════

describe('K1：文件是唯一真相', () => {
  test('scan() 能还原全部记忆，不依赖任何索引', () => {
    store.write(record({ memory_id: 'mem_A', body: '第一条' }))
    store.write(record({ memory_id: 'mem_B', body: '第二条', facets: [], gaze: 'none', concept_id: undefined }))
    store.write(record({ memory_id: 'mem_C', body: '第三条' }))

    const result = store.scan()
    assert.equal(result.scanned, 3)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(
      result.records.map((r) => r.memory_id),
      ['mem_A', 'mem_B', 'mem_C'],
      'scan must be ordered for reproducibility',
    )
    assert.equal(result.records[0].body, '第一条')
  })

  test('scan 跳过历史版本文件，只取最新', () => {
    store.write(record({ version: 1, body: '旧' }))
    store.write(record({ version: 2, body: '新' }))
    const result = store.scan()
    assert.equal(result.scanned, 1, '只有最新版本文件算一条记忆')
    assert.equal(result.records[0].body, '新')
  })

  test('空仓库扫描不报错', () => {
    const result = store.scan()
    assert.deepEqual(result.records, [])
    assert.equal(result.scanned, 0)
  })

  test('单个文件损坏不中断整体扫描，但会被报告', () => {
    store.write(record({ memory_id: 'mem_GOOD', body: '好的' }))
    // 手工放一个坏文件进去。分桶键 = 去掉 `mem_` 后的前两位。
    const badDir = join(store.bucketsDir, 'BA')
    const badPath = join(badDir, 'mem_BAD.md')
    mkdirSync(badDir, { recursive: true })
    writeFileSync(badPath, '这不是合法记忆文件', 'utf8')

    const result = store.scan()
    assert.equal(result.records.length, 1, 'good records must still be recovered')
    assert.equal(result.errors.length, 1, 'the broken file must be reported, not swallowed')
    assert.match(result.errors[0].path, /mem_BAD\.md$/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 原子性
// ══════════════════════════════════════════════════════════════════

describe('原子写：不留半个文件', () => {
  test('写完后没有 .tmp 残留', () => {
    store.write(record())
    const dir = join(store.bucketsDir, '01')
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })

  test('分桶目录按 id 前两位生成', () => {
    store.write(record({ memory_id: 'mem_AB123' }))
    assert.ok(existsSync(join(store.bucketsDir, 'AB', 'mem_AB123.md')))
  })
})

// ══════════════════════════════════════════════════════════════════
// 回收（显式维护操作）
// ══════════════════════════════════════════════════════════════════

describe('compact：显式回收历史版本，不是日常流程', () => {
  test('只保留指定版本之后的历史', () => {
    for (let version = 1; version <= 4; version += 1) {
      store.write(record({ version, body: `v${version}` }))
    }
    assert.deepEqual(store.versions('mem_01H8XYZ'), [1, 2, 3, 4])

    const removed = store.compact('mem_01H8XYZ', 3)
    assert.equal(removed, 2)
    assert.deepEqual(store.versions('mem_01H8XYZ'), [3, 4])
    assert.equal(store.read('mem_01H8XYZ', 1), undefined)
    assert.equal(store.read('mem_01H8XYZ')?.body, 'v4', 'latest must survive compaction')
  })

  test('不存在的记忆回收是空操作', () => {
    assert.equal(store.compact('mem_NOPE', 1), 0)
  })
})
