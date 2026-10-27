/**
 * 桥接层测试 —— 验证 core 可以被插件当作后端使用（双轨的 next 路径）。
 *
 * 这些测试只在 core 可解析时跑；不可解析时**显式跳过并说明原因**，
 * 而不是安静地通过（那样等于伪造覆盖）。
 *
 * @module test/host/bridge.spec
 */

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CoreBackedService, addrOfCoreId, coreIdOfAddr, decisionOf, resolveCoreModule } from '../../src/backend/bridge.js'

/** @type {any} */
let coreModule
/** @type {string | undefined} */
let resolveError

before(async () => {
  const resolved = await resolveCoreModule()
  if ('error' in resolved) resolveError = resolved.error
  else coreModule = resolved.module
})

describe('core 解析', () => {
  test('memory-core 可被解析（开发期走相对路径）', () => {
    assert.ok(coreModule !== undefined, `memory-core could not be resolved: ${resolveError ?? '(no reason recorded)'}`)
    assert.equal(typeof coreModule.MemoryService, 'function')
  })
})

describe('地址翻译', () => {
  test('memory_id → 插件地址', () => {
    assert.equal(addrOfCoreId('mem_abc123'), 'mem://dsh-plugin/abc123')
  })

  test('插件地址 → memory_id', () => {
    assert.equal(coreIdOfAddr('mem://dsh-plugin/abc123'), 'mem_abc123')
  })

  test('往返一致', () => {
    const id = 'mem_499d0fc79a0cfe3f9f46b3026b'
    assert.equal(coreIdOfAddr(addrOfCoreId(id)), id)
  })

  test('非法地址返回 undefined（不猜）', () => {
    assert.equal(coreIdOfAddr('mem://other/abc'), undefined)
    assert.equal(coreIdOfAddr('garbage'), undefined)
  })
})

describe('决定翻译', () => {
  test('小写 → 大写四态', () => {
    assert.equal(decisionOf('accept'), 'ACCEPT')
    assert.equal(decisionOf('merge'), 'MERGE')
    assert.equal(decisionOf('defer'), 'DEFER')
    assert.equal(decisionOf('drop'), 'DROP')
  })

  test('未知决定抛错，不返回假值', () => {
    assert.throws(() => decisionOf('maybe'), /unknown write action/)
  })
})

describe('CoreBackedService：插件接口形状', () => {
  /** @type {string} */
  let home
  /** @type {any} */
  let service

  before(() => {
    if (coreModule === undefined) return
    home = mkdtempSync(join(tmpdir(), 'mc-bridge-'))
    service = new CoreBackedService({
      home,
      CoreModule: coreModule,
      now: () => '2026-10-27T00:00:00.000Z',
    })
    service.open()
  })

  after(() => {
    if (service !== undefined) service.close()
    if (home !== undefined) {
      try {
        rmSync(home, { recursive: true, force: true })
      } catch {
        // Windows 句柄释放偶发延迟。
      }
    }
  })

  test('store_memory 返回插件形状的 StoreResult', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    const result = service.store_memory({
      kind: 'fact',
      body: '构建一律使用 pnpm 而不是 npm',
      scope: 'session',
      scopeKey: 'sess-1',
      turn: 1,
    })

    assert.equal(result.decision, 'ACCEPT')
    assert.equal(result.created, true)
    assert.match(String(result.addr), /^mem:\/\/dsh-plugin\/[0-9a-z]+$/)
    assert.equal(typeof result.rev, 'number')
    assert.equal(typeof result.inverse, 'function')
  })

  test('同样内容再写一次 ⇒ MERGE 且不新增', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    const entry = { kind: 'fact', body: '测试一律使用 vitest 而不是 jest', scope: 'session', scopeKey: 'sess-1' }
    const first = service.store_memory({ ...entry, turn: 1 })
    const second = service.store_memory({ ...entry, turn: 2 })
    assert.equal(second.decision, 'MERGE')
    assert.equal(second.addr, first.addr, 'the same content must land on the same addr')
    assert.equal(second.deduplicated, true)
  })

  test('DROP 不产生 created', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    const result = service.store_memory({ kind: 'fact', body: '好的', scope: 'session', scopeKey: 'sess-1' })
    assert.equal(result.decision, 'DROP')
    assert.equal(result.created, false)
  })

  test('recall 返回插件形状的 hits', async (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    service.store_memory({
      kind: 'decision',
      body: '发布流程走 GitHub Actions 而不是手工',
      scope: 'session',
      scopeKey: 'sess-1',
      turn: 5,
    })
    const result = await service.recall({ query: '发布', scope: 'session', scopeKey: 'sess-1' })
    assert.ok(Array.isArray(result.hits))
    assert.ok(result.hits.length > 0)
    assert.match(String(result.hits[0].addr), /^mem:\/\/dsh-plugin\//)
    assert.equal(typeof result.tier, 'string')
  })

  test('get 按地址读回正文', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    const written = service.store_memory({
      kind: 'pitfall',
      body: '不要在 CI 里跑交互式命令，会挂住流水线',
      scope: 'session',
      scopeKey: 'sess-1',
      turn: 6,
    })
    const loaded = service.get(String(written.addr))
    assert.ok(loaded !== undefined)
    assert.match(String(loaded.body), /交互式命令/)
    assert.equal(loaded.kind, 'pitfall')
  })

  test('gateStats 键用大写四态（与插件一致）', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    const stats = service.gateStats()
    for (const key of ['ACCEPT', 'MERGE', 'DEFER', 'DROP']) {
      assert.equal(typeof stats.counts[key], 'number', `${key} must be counted`)
    }
  })

  test('inverse 把记忆移出索引（墓碑语义，不删文件）', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    const written = service.store_memory({
      kind: 'fact',
      body: '这条记忆稍后会被撤销掉',
      scope: 'session',
      scopeKey: 'sess-1',
      turn: 7,
    })
    const memoryId = coreIdOfAddr(String(written.addr))
    assert.ok(memoryId !== undefined)
    assert.ok(service.core.index.get(memoryId) !== undefined)

    void written.inverse()
    return written.inverse().then(() => {
      assert.equal(service.core.index.get(memoryId), undefined, 'index row must be gone')
      // 内容层的文件仍在 —— 遗忘不等于删除。
      assert.ok(service.core.store.read(memoryId) !== undefined, 'the markdown file must survive')
    })
  })

  test('stats 标出当前走的是 next 后端', (t) => {
    if (service === undefined) return t.skip('memory-core unavailable')
    assert.equal(service.stats().backend, 'next')
  })
})
