/**
 * 索引的 `content_hash` 查询（补的是 `U-DOC-04` 的前置欠账）。
 *
 * ## 这条欠账是什么
 *
 * `service.js#findByContentHash` 过去用**内容派生的 id** 当查询键：
 *
 * ```js
 * const id = memoryIdFromContent(contentHash)
 * const row = this.index.get(id)
 * ```
 *
 * 那依赖一个隐含假设：`memory_id === memoryIdFromContent(content_hash)`。
 * 一旦等式不成立（内容被改写、记录从别处迁入、将来的 `purge` 重写正文），
 * 同样的内容就**查不到**已有那条，于是被当成新记忆再建一条 ——
 * 去重语义静默失效，且没有任何报错。
 *
 * ## 那个"静默"为什么是这条测试存在的理由
 *
 * 去重失效**不会**让任何东西报错：数据照样写进去、检索照样能搜到、用户只是
 * 慢慢地得到两份同样的记忆。所以这里必须**主动构造**出"id 与内容哈希不匹配"
 * 的状态，否则测不到 —— 正常路径下两者永远相等，测试会假绿。
 *
 * @module test/contract/content-hash-index
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService, hashContent, memoryIdFromContent } from '../../src/service.js'

/** @type {string} */
let home

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-chash-'))
})

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/**
 * 造一个**已打开索引**的服务。
 *
 * 索引层测试直接碰 `service.index`，而 `MemoryIndex` 在 `open()` 之前
 * 任何操作都抛 `index is not open` —— 服务层的 `write()` 会惰性打开，
 * 所以只有绕过服务层时才需要显式打开。
 *
 * @returns {MemoryService}
 */
function openService() {
  const service = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
  service.open()
  return service
}

/**
 * 造一条最小可用的索引行。
 *
 * 刻意**不**经过闸门与服务层：这里要测的是索引查询本身。
 *
 * @param {object} overrides
 * @returns {Record<string, unknown>}
 */
function indexRow(overrides) {
  return {
    memory_id: 'mem_fixture',
    version: 1,
    kind: 'fact',
    status: 'active',
    content_hash: 'h0',
    scope: 'global',
    scope_key: '',
    weight: 1,
    reinforce_count: 0,
    pin: 0,
    sensitive: 0,
    tokens: 8,
    created_turn: 0,
    updated_at: '2026-10-28T00:00:00.000Z',
    body: '正文',
    ...overrides,
  }
}

describe('索引层：findByContentHash', () => {
  test('同 content_hash + 同作用域能查到', () => {
    const service = openService()
    try {
      service.index.upsert(indexRow({ memory_id: 'mem_a', content_hash: 'ha' }))

      const found = service.index.findByContentHash('ha', { scope: 'global', scope_key: '' })
      assert.ok(found !== undefined)
      assert.equal(found.memory_id, 'mem_a')
    } finally {
      service.close()
    }
  })

  test('**跨作用域查不到**（判重只在同一作用域内成立）', () => {
    const service = openService()
    try {
      service.index.upsert(indexRow({ memory_id: 'mem_a', content_hash: 'ha', scope: 'session', scope_key: 's1' }))

      assert.equal(service.index.findByContentHash('ha', { scope: 'session', scope_key: 's2' }), undefined)
      assert.equal(service.index.findByContentHash('ha', { scope: 'global', scope_key: '' }), undefined)
      assert.ok(service.index.findByContentHash('ha', { scope: 'session', scope_key: 's1' }) !== undefined)
    } finally {
      service.close()
    }
  })

  test('哈希不存在 → undefined（不抛）', () => {
    const service = openService()
    try {
      assert.equal(service.index.findByContentHash('nope', { scope: 'global', scope_key: '' }), undefined)
    } finally {
      service.close()
    }
  })

  test('返回形状与 `get()` 一致（pin/sensitive 归一为布尔，带 facets）', () => {
    const service = openService()
    try {
      // `upsert` 的约定是布尔（它自己 `=== true ? 1 : 0`），不是 0/1。
      service.index.upsert(indexRow({ memory_id: 'mem_a', content_hash: 'ha', pin: true, sensitive: true }))

      const found = /** @type {any} */ (service.index.findByContentHash('ha', { scope: 'global', scope_key: '' }))
      assert.equal(found.pin, true)
      assert.equal(found.sensitive, true)
      assert.deepEqual(found.facets, [])
    } finally {
      service.close()
    }
  })

  test('多条命中时**优先活着的**（墓碑化残留不该被合并）', () => {
    const service = openService()
    try {
      service.index.upsert(indexRow({ memory_id: 'mem_dead', content_hash: 'ha', status: 'tombstoned', version: 5 }))
      service.index.upsert(indexRow({ memory_id: 'mem_live', content_hash: 'ha', status: 'active', version: 2 }))

      const found = /** @type {any} */ (service.index.findByContentHash('ha', { scope: 'global', scope_key: '' }))
      assert.equal(found.memory_id, 'mem_live', 'status=active must win over a higher-version tombstone')
    } finally {
      service.close()
    }
  })

  test('并列时按 memory_id 兜底，结果**确定**（同数据两次不给出不同答案）', () => {
    const service = openService()
    try {
      service.index.upsert(indexRow({ memory_id: 'mem_b', content_hash: 'ha' }))
      service.index.upsert(indexRow({ memory_id: 'mem_a', content_hash: 'ha' }))

      const first = /** @type {any} */ (service.index.findByContentHash('ha', { scope: 'global', scope_key: '' }))
      const second = /** @type {any} */ (service.index.findByContentHash('ha', { scope: 'global', scope_key: '' }))
      assert.equal(first.memory_id, 'mem_a')
      assert.equal(second.memory_id, 'mem_a')
    } finally {
      service.close()
    }
  })
})

describe('服务层：id 不再等于内容派生值时的判重', () => {
  test('**同样的内容必须合并成一条，不新建第二条**（欠账已补的判据）', () => {
    const service = openService()
    const body = '构建一律使用 pnpm，不要用 npm。'
    try {
      // ① 正常写一条，拿到它的真实内容哈希。
      const created = service.write({ body, kind: 'fact', scope: 'global', bypassGate: true })
      assert.equal(created.decision.action, 'accept')
      const originId = String(created.memory_id)
      const loaded = /** @type {any} */ (service.store.read(originId))
      const contentHash = String(loaded.frontmatter.content_hash)

      // 前提校验：这个 hash 与 id 的派生关系**确实**成立（否则这条测试测不到东西）。
      assert.equal(memoryIdFromContent(contentHash), originId, 'fixture precondition: id is content-derived')

      // ② 把这条记录搬到**一个与内容哈希无关的 id** 上：
      //    这就是"内容被改写/记录迁入"之后的样子。
      const foreignId = 'mem_manual_not_content_derived'
      assert.notEqual(foreignId, memoryIdFromContent(contentHash), 'fixture precondition: id is NOT content-derived')
      service.store.write({ ...loaded.frontmatter, memory_id: foreignId, body: loaded.body })
      service.index.upsert({ ...loaded.frontmatter, memory_id: foreignId, body: loaded.body }, 0)
      service.index.remove(originId)

      assert.equal(service.index.count(), 1, 'fixture precondition: only the foreign-id row is indexed')
      assert.equal(service.index.get(originId), undefined, 'fixture precondition: the derived-id row is gone')

      // ③ 再写同样的内容。旧实现会在这里新建一条（因为 get(派生 id) 查不到），
      //    正确实现必须合并到既有那条上。
      const again = service.write({ body, kind: 'fact', scope: 'global' })
      assert.equal(
        again.decision.action,
        'merge',
        `expected merge, got ${again.decision.action} (${again.decision.code}); ` +
          'the content hash lookup must not depend on the id being content-derived',
      )
      assert.equal(again.memory_id, foreignId, 'the merge must land on the existing row, not a new one')
      assert.equal(service.index.count(), 1, 'no duplicate row may be created')
    } finally {
      service.close()
    }
  })

  test('内容确实不同的两条 → 各自独立，不会因为索引存在而误合并', () => {
    const service = openService()
    try {
      const first = service.write({ body: '构建一律使用 pnpm。', kind: 'fact', scope: 'global', bypassGate: true })
      const second = service.write({ body: '测试用 node --test 跑。', kind: 'fact', scope: 'global', bypassGate: true })

      assert.equal(first.decision.action, 'accept')
      assert.equal(second.decision.action, 'accept')
      assert.notEqual(first.memory_id, second.memory_id)
      assert.equal(service.index.count(), 2)
    } finally {
      service.close()
    }
  })

  test('同一内容在**不同作用域** → 各记各的，不合并', () => {
    const service = openService()
    const body = '构建一律使用 pnpm。'
    try {
      const global = service.write({ body, kind: 'fact', scope: 'global', bypassGate: true })
      // `session` 作用域必须给 `scope_key`（服务端契约），否则 `write()` 直接抛。
      const session = service.write({ body, kind: 'fact', scope: 'session', scope_key: 's-1', bypassGate: true })

      assert.equal(global.decision.action, 'accept')
      assert.equal(session.decision.action, 'accept')
      // 同一内容确实产生同一个 content_hash（哈希不含状态与时间），
      // 但作用域不同 → 必须是两条。
      assert.equal(service.index.count(), 2)
    } finally {
      service.close()
    }
  })

  test('`hashContent` 的哈希与实际落库的 `content_hash` 一致（钉住 fixture 的前提）', () => {
    const service = openService()
    const body = '构建一律使用 pnpm。'
    try {
      const created = service.write({ body, kind: 'fact', scope: 'global', bypassGate: true })
      const loaded = /** @type {any} */ (service.store.read(String(created.memory_id)))
      const expected = hashContent({ body, kind: 'fact', scope: 'global', scope_key: '', facets: [] })
      assert.equal(String(loaded.frontmatter.content_hash), expected)
    } finally {
      service.close()
    }
  })
})