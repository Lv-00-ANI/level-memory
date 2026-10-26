/**
 * 记忆后端的测试 —— 钉住三段式接口的语义（harness B6 / B7）。
 *
 * 重点验证的不是"能存能查"，而是三件**契约级**的事：
 *   1. `recall` 确定可复跑（同一查询两次调用 digest 相同）；
 *   2. `store` 内容寻址、幂等去重、rev 由系统分配；
 *   3. `forget` 只让"检索不到"，不物理删除，且返回可验证见证。
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { SqliteStore, tokenize, buildMatchExpression } from '../../src/backend/sqlite.js'
import { MemoryService } from '../../src/backend/service.js'

/** @type {SqliteStore} */
let store
/** @type {MemoryService} */
let service

beforeEach(() => {
  store = new SqliteStore({ path: ':memory:' }).open()
  service = new MemoryService({ store })
})

afterEach(() => {
  store.close()
})

describe('tokenize：中文 bigram', () => {
  test('中文切成相邻两字', () => {
    assert.deepEqual(tokenize('用户偏好'), ['用户', '户偏', '偏好'])
  })

  test('单个中文字保留单字', () => {
    assert.deepEqual(tokenize('好'), ['好'])
  })

  test('混合中英文按各自的规则切分', () => {
    assert.deepEqual(tokenize('构建命令是 pnpm build'), ['构建', '建命', '命令', '令是', 'pnpm', 'build'])
  })

  test('标点作为分隔符', () => {
    assert.deepEqual(tokenize('a，b'), ['a', 'b'])
  })

  test('空输入返回空数组', () => {
    assert.deepEqual(tokenize(''), [])
    assert.deepEqual(tokenize('   '), [])
  })
})

describe('buildMatchExpression：FTS5 注入防御', () => {
  test('每个 token 被引号包裹', () => {
    assert.equal(buildMatchExpression(['a', 'b']), '"a" OR "b"')
  })

  test('FTS5 操作符被锁成字面量', () => {
    assert.equal(buildMatchExpression(['OR', 'NEAR', '*']), '"OR" OR "NEAR" OR "*"')
  })

  test('token 内的双引号被转义', () => {
    assert.equal(buildMatchExpression(['a"b']), '"a""b"')
  })

  test('空 token 列表返回空串（调用方据此走非全文路径）', () => {
    assert.equal(buildMatchExpression([]), '')
  })

  test('去重', () => {
    assert.equal(buildMatchExpression(['a', 'a', 'b']), '"a" OR "b"')
  })
})

describe('store：内容寻址与幂等', () => {
  test('同内容重复写入被去重，rev 不变', () => {
    const first = service.store_memory({ body: '用户偏好中文', kind: 'preference' })
    const second = service.store_memory({ body: '用户偏好中文', kind: 'preference' })
    assert.equal(second.deduplicated, true)
    assert.equal(second.rev, first.rev)
    assert.equal(second.addr, first.addr)
  })

  test('空白差异被归一化后视为同一条', () => {
    const first = service.store_memory({ body: '用户偏好中文', kind: 'preference' })
    const second = service.store_memory({ body: '  用户偏好中文  ', kind: 'preference' })
    assert.equal(second.addr, first.addr)
  })

  test('不同类型即便正文相同也是两条', () => {
    const fact = service.store_memory({ body: '使用 pnpm', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const preference = service.store_memory({ body: '使用 pnpm', kind: 'preference' })
    assert.notEqual(fact.addr, preference.addr)
  })

  test('rev 由系统分配并单调递增', () => {
    const a = service.store_memory({ body: '一', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const b = service.store_memory({ body: '二', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    assert.equal(b.rev, a.rev + 1)
  })

  test('地址符合 B6 格式', () => {
    const result = service.store_memory({ body: '测试', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    assert.match(result.addr, /^mem:\/\/dsh-plugin\/[0-9a-f]{16}$/)
  })

  test('非法 kind 被拒绝', () => {
    assert.throws(() => service.store_memory({ body: 'x', kind: 'nonsense' }), /unknown memory kind/)
  })

  test('空正文被拒绝', () => {
    assert.throws(() => service.store_memory({ body: '   ', kind: 'fact', scope: 'workspace', scopeKey: '/w' }), /non-empty/)
  })

  test('非 global 作用域必须给出 scopeKey', () => {
    assert.throws(() => service.store_memory({ body: 'x', kind: 'task_state', scope: 'session' }), Error)
  })

  test('inverse 是可用的幂等回滚', async () => {
    const result = service.store_memory({ body: '待撤销', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    await result.inverse()
    await result.inverse()
    const hit = service.get(result.addr)
    assert.equal(hit?.status, 'tombstoned')
  })
})

describe('store：取代链', () => {
  test('可取代类型的新写入把旧条目标 superseded', () => {
    const old = service.store_memory({ body: '决定用 A 方案', kind: 'decision', scope: 'workspace', scopeKey: '/w' })
    const next = service.store_memory({ body: '决定改用 B 方案', kind: 'decision', scope: 'workspace', scopeKey: '/w' })
    assert.deepEqual(next.superseded, [old.addr])
    assert.equal(service.get(old.addr)?.status, 'superseded')
  })

  test('不可取代类型不产生取代链', () => {
    service.store_memory({ body: '事实一', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const second = service.store_memory({ body: '事实二', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    assert.deepEqual(second.superseded, [])
  })

  test('不同作用域之间不互相取代', () => {
    service.store_memory({ body: '决定 X', kind: 'decision', scope: 'workspace', scopeKey: '/w1' })
    const other = service.store_memory({ body: '决定 Y', kind: 'decision', scope: 'workspace', scopeKey: '/w2' })
    assert.deepEqual(other.superseded, [])
  })
})

describe('recall：确定性与作用域', () => {
  test('同一查询两次调用 digest 相同（可复跑）', async () => {
    service.store_memory({ body: '缓存前缀的稳定性很重要', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const first = await service.recall({ query: '缓存', scope: 'workspace', scopeKey: '/w', k: 5 })
    const second = await service.recall({ query: '缓存', scope: 'workspace', scopeKey: '/w', k: 5 })
    assert.equal(first.digest, second.digest)
    assert.deepEqual(first.hits.map((hit) => hit.addr), second.hits.map((hit) => hit.addr))
  })

  test('结果不受写入顺序影响（同一集合，不同插入次序）', async () => {
    const bodies = ['记忆甲关于缓存', '记忆乙关于缓存', '记忆丙关于缓存']
    for (const body of bodies) service.store_memory({ body, kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const forward = await service.recall({ query: '缓存', scope: 'workspace', scopeKey: '/w', k: 10 })

    const otherStore = new SqliteStore({ path: ':memory:' }).open()
    const otherService = new MemoryService({ store: otherStore })
    for (const body of [...bodies].reverse()) {
      otherService.store_memory({ body, kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    }
    const backward = await otherService.recall({ query: '缓存', scope: 'workspace', scopeKey: '/w', k: 10 })
    otherStore.close()

    assert.deepEqual(forward.hits.map((hit) => hit.body), backward.hits.map((hit) => hit.body))
  })

  test('中文查询能命中', async () => {
    service.store_memory({ body: '用户偏好用中文回答', kind: 'preference' })
    const result = await service.recall({ query: '中文', scope: 'global', scopeKey: '', k: 5 })
    assert.equal(result.hits.length, 1)
    assert.equal(result.hits[0].body, '用户偏好用中文回答')
  })

  test('英文标识符能命中', async () => {
    service.store_memory({ body: '构建命令是 pnpm build', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const result = await service.recall({ query: 'pnpm', scope: 'workspace', scopeKey: '/w', k: 5 })
    assert.equal(result.hits.length, 1)
  })

  test('作用域隔离：别的会话看不到本会话记忆', async () => {
    service.store_memory({ body: '会话内临时状态', kind: 'task_state', scope: 'session', scopeKey: 's1' })
    const other = await service.recall({ query: '临时状态', scope: 'session', scopeKey: 's2', k: 5 })
    assert.equal(other.hits.length, 0)
  })

  test('global 作用域对所有会话可见', async () => {
    service.store_memory({ body: '全局偏好', kind: 'preference' })
    const result = await service.recall({ query: '全局偏好', scope: 'session', scopeKey: 'any', k: 5 })
    assert.equal(result.hits.length, 1)
  })

  test('tombstoned 不再被召回', async () => {
    const result = service.store_memory({ body: '要被忘掉的内容', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    service.forget({ addr: result.addr })
    const recall = await service.recall({ query: '忘掉', scope: 'workspace', scopeKey: '/w', k: 5 })
    assert.equal(recall.hits.length, 0)
  })

  test('superseded 仍可召回（保留历史价值）', async () => {
    const old = service.store_memory({ body: '旧决定关于缓存策略', kind: 'decision', scope: 'workspace', scopeKey: '/w' })
    service.store_memory({ body: '新决定关于缓存策略', kind: 'decision', scope: 'workspace', scopeKey: '/w' })
    const recall = await service.recall({ query: '缓存策略', scope: 'workspace', scopeKey: '/w', k: 10 })
    const addrs = recall.hits.map((hit) => hit.addr)
    assert.ok(addrs.includes(old.addr), 'superseded memories must remain recallable')
  })

  test('asOf 过滤掉水位之后的写入', async () => {
    const first = service.store_memory({ body: '早期记忆', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    service.store_memory({ body: '晚期记忆', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const early = await service.recall({ query: '记忆', scope: 'workspace', scopeKey: '/w', k: 10, asOf: first.rev })
    assert.equal(early.hits.length, 1)
    assert.equal(early.hits[0].body, '早期记忆')
  })

  test('k 被钳到合法区间', async () => {
    for (let index = 0; index < 30; index += 1) {
      service.store_memory({ body: `批量记忆 ${index} 缓存`, kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    }
    // 括号是必须的：`await f().x` 会在 Promise 上取 `.x`，得到 undefined。
    const clampedLow = await service.recall({ query: '缓存', scope: 'workspace', scopeKey: '/w', k: 0 })
    assert.equal(clampedLow.hits.length, 1)
    const clampedHigh = await service.recall({ query: '缓存', scope: 'workspace', scopeKey: '/w', k: 500 })
    assert.ok(clampedHigh.hits.length <= 100)
  })

  test('missKeys 报告未命中的键', async () => {
    const result = await service.recall({
      query: '缓存',
      keys: ['pitfall', 'mem://dsh-plugin/0000000000000000'],
      scope: 'workspace',
      scopeKey: '/w',
      k: 5,
    })
    assert.deepEqual(result.missKeys, ['mem://dsh-plugin/0000000000000000', 'pitfall'])
  })
})

describe('forget：B7 语义（检索不到，非物理删除）', () => {
  test('按地址遗忘', () => {
    const result = service.store_memory({ body: '要忘的', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const forgotten = service.forget({ addr: result.addr })
    assert.equal(forgotten.forgotten, 1)
    assert.deepEqual(forgotten.addrs, [result.addr])
  })

  test('原文仍然在库里（只是检索不到）', () => {
    const result = service.store_memory({ body: '原文保留', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    service.forget({ addr: result.addr })
    const row = service.get(result.addr)
    assert.ok(row !== undefined, 'the row must still exist')
    assert.equal(row.body, '原文保留', 'the body must be preserved verbatim')
    assert.equal(row.status, 'tombstoned')
  })

    test('按类型 + 作用域批量遗忘', () => {
    // 用不可取代类型（pitfall）验证批量语义：task_state 属于可取代类型，
    // 第二条会把第一条标 superseded，而 listAddrs 只返回 active。
    service.store_memory({ body: '坑一', kind: 'pitfall', scope: 'workspace', scopeKey: '/w' })
    service.store_memory({ body: '坑二', kind: 'pitfall', scope: 'workspace', scopeKey: '/w' })
    const forgotten = service.forget({ kind: 'pitfall', scope: 'workspace', scopeKey: '/w' })
    assert.equal(forgotten.forgotten, 2)
  })

  test('批量遗忘只作用于 active 条目', () => {
    service.store_memory({ body: '状态一', kind: 'task_state', scope: 'session', scopeKey: 's1' })
    service.store_memory({ body: '状态二', kind: 'task_state', scope: 'session', scopeKey: 's1' })
    const forgotten = service.forget({ kind: 'task_state', scope: 'session', scopeKey: 's1' })
    assert.equal(forgotten.forgotten, 1)
  })

  test('digest 是「忘了什么」的可验证见证', () => {
    const result = service.store_memory({ body: '见证', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    const forgotten = service.forget({ addr: result.addr })
    assert.match(forgotten.digest, /^[0-9a-f]{64}$/)
  })

  test('重复遗忘不报错（幂等）', () => {
    const result = service.store_memory({ body: '重复忘', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    service.forget({ addr: result.addr })
    assert.doesNotThrow(() => service.forget({ addr: result.addr }))
  })
})

describe('stats', () => {
  test('计数正确', () => {
    service.store_memory({ body: '甲', kind: 'fact', scope: 'workspace', scopeKey: '/w' })
    service.store_memory({ body: '乙', kind: 'preference' })
    const stats = service.stats()
    assert.equal(stats.counts.total, 2)
    assert.equal(stats.counts.active, 2)
    assert.equal(stats.kinds.fact, 1)
    assert.equal(stats.kinds.preference, 1)
  })
})
