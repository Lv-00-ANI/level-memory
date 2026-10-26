/**
 * `ctx.memory` 服务缝的测试。
 *
 * ## 测的是契约，不是实现
 *
 * 服务缝的消费者是**别的插件**，它们只知道接口形状。所以这里验证的是契约
 * 层面能观察到的东西：
 *
 *   - 返回值形状稳定（缺字段会让消费者崩）
 *   - `query` 与 `recall` 的语义**不同**且各自成立
 *   - 隔离对服务缝同样生效（否则它就成了一条绕过隔离的通道）
 *   - 变更订阅能真正收到事件，且释放函数幂等
 *   - 写入接口**不存在**（只读是刻意的设计约束）
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import {
  MAX_QUERY_LIMIT,
  SEAM_PROTOCOL,
  SEAM_PROVIDER,
  createSeam,
  provideSeam,
} from '../../src/host/seam.js'
import { defaultDataDir } from '../../src/index.js'

/** @type {MemoryFacade} */
let facade
/** @type {string} */
let dataDir

/** 建一个已启动的门面（direct：直接用 service 写，绕开闸门）。 */
async function makeFacade(options = {}) {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-seam-'))
  const instance = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
  instance.start()
  instance.sessionKey = options.sessionKey ?? 's1'
  instance.workspaceKey = '/proj'
  await new Promise((resolve) => setTimeout(resolve, 200))
  return instance
}

/** 直接写一条（绕开闸门，专注服务缝行为）。 */
const put = (body, extra = {}) =>
  facade.memory.store_memory({
    body,
    kind: 'fact',
    scope: 'session',
    scopeKey: facade.sessionKey,
    bypassGate: true,
    ...extra,
  })

afterEach(() => {
  try {
    facade?.stop()
  } catch {
    // 停止失败不影响断言。
  }
  facade = undefined
  if (dataDir !== undefined) {
    try {
      rmSync(dataDir, { recursive: true, force: true })
    } catch {
      // Windows 上 sqlite 文件可能仍被短暂持有。
    }
  }
})

describe('服务缝：契约元数据', () => {
  test('声明协议与 provider 身份', async () => {
    facade = await makeFacade()
    const seam = createSeam(facade)
    assert.equal(seam.protocol.id, SEAM_PROTOCOL.id)
    assert.equal(seam.protocol.version, 1)
    assert.equal(seam.provider.name, SEAM_PROVIDER.name)
    assert.equal(typeof seam.provider.schema, 'number')
  })

  test('接口方法齐全', async () => {
    facade = await makeFacade()
    const seam = createSeam(facade)
    for (const method of ['recall', 'query', 'budgets', 'stats', 'onChange']) {
      assert.equal(typeof seam[method], 'function', `${method} must be part of the seam`)
    }
  })

  test('**不暴露写入接口**（只读是刻意约束）', async () => {
    facade = await makeFacade()
    const seam = createSeam(facade)
    for (const forbidden of ['add', 'write', 'store', 'store_memory', 'forget', 'remove', 'consolidate']) {
      assert.equal(forbidden in seam, false, `the seam must stay read-only; found ${forbidden}`)
    }
  })
})

describe('服务缝：query（确定性）', () => {
  test('按子串返回匹配项', async () => {
    facade = await makeFacade()
    put('构建使用 pnpm')
    put('测试使用 node --test')
    const seam = createSeam(facade)
    const result = seam.query({ text: 'pnpm' })
    assert.equal(result.entries.length, 1)
    assert.match(String(result.entries[0].body), /pnpm/)
  })

  test('子串匹配大小写不敏感', async () => {
    facade = await makeFacade()
    put('构建使用 PNPM 工具')
    const seam = createSeam(facade)
    assert.equal(seam.query({ text: 'pnpm' }).entries.length, 1)
    assert.equal(seam.query({ text: 'PNPM' }).entries.length, 1)
  })

  test('顺序按 addr 升序，同一份数据恒得同一序列', async () => {
    facade = await makeFacade()
    put('第一条记忆内容')
    put('第二条记忆内容')
    put('第三条记忆内容')
    const seam = createSeam(facade)
    const first = seam.query({}).entries.map((entry) => entry.addr)
    const second = seam.query({}).entries.map((entry) => entry.addr)
    assert.deepEqual(first, second)
    assert.deepEqual([...first].sort(), first, 'results must be addr-sorted for diffability')
  })

  test('按 kind 过滤', async () => {
    facade = await makeFacade()
    put('一条事实内容', { kind: 'fact' })
    put('一条偏好内容', { kind: 'preference' })
    const seam = createSeam(facade)
    const onlyPrefs = seam.query({ kind: 'preference' }).entries
    assert.equal(onlyPrefs.length, 1)
    assert.equal(onlyPrefs[0].kind, 'preference')
  })

  test('limit 与硬上限', async () => {
    facade = await makeFacade()
    for (let index = 0; index < 5; index += 1) put(`第 ${index} 条记忆内容`)
    const seam = createSeam(facade)
    assert.equal(seam.query({ limit: 2 }).entries.length, 2)
    // 超过硬上限会被钳制而不是拒绝。
    const huge = seam.query({ limit: 10_000 })
    assert.ok(huge.entries.length <= MAX_QUERY_LIMIT)
  })

  test('返回 asOf 水位（供消费者做增量）', async () => {
    facade = await makeFacade()
    put('一条记忆内容在这里')
    const seam = createSeam(facade)
    const result = seam.query({})
    assert.ok(typeof result.asOf === 'number')
    assert.ok(result.asOf >= 1)
  })

  test('库不可用时返回空而不是抛错', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'dsh-seam-'))
    facade = new MemoryFacade({ dataDir, log: () => {}, env: () => undefined })
    // 故意不 start()：store 为 null。
    const seam = createSeam(facade)
    const result = seam.query({ text: 'x' })
    assert.deepEqual(result.entries, [])
    assert.equal(result.asOf, 0)
  })
})

describe('服务缝：recall（与模型同源）', () => {
  test('返回命中、档位与 digest', async () => {
    facade = await makeFacade()
    put('构建使用 pnpm 而不是 npm')
    const seam = createSeam(facade)
    const result = await seam.recall({ query: 'pnpm', k: 3 })
    assert.ok(Array.isArray(result.hits))
    assert.ok(result.hits.length >= 1)
    assert.equal(typeof result.tier, 'string')
    assert.equal(typeof result.digest, 'string')
  })

  test('空查询返回空命中（不扫全库）', async () => {
    facade = await makeFacade()
    put('构建使用 pnpm')
    const seam = createSeam(facade)
    const result = await seam.recall({ query: '   ' })
    assert.deepEqual(result.hits, [])
  })

  test('命中项字段齐全', async () => {
    facade = await makeFacade()
    put('构建使用 pnpm 工具链')
    const seam = createSeam(facade)
    const hit = (await seam.recall({ query: 'pnpm', k: 1 })).hits[0]
    for (const field of ['addr', 'kind', 'body', 'status', 'score']) {
      assert.ok(field in hit, `recall hit must carry ${field}`)
    }
  })
})

describe('服务缝：隔离同样生效', () => {
  test('会话 A 的条目对会话 B 不可见（query 侧）', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    put('会话 A 的私有记忆：构建用 pnpm')
    const seam = createSeam(facade)

    const inA = seam.query({ text: '构建' })
    assert.equal(inA.entries.length, 1, 'session A must see its own entry')

    facade.sessionKey = 'session-B'
    const inB = seam.query({ text: '构建' })
    assert.equal(inB.entries.length, 0, 'the seam must not become a bypass around session isolation')
  })

  test('关掉隔离后跨会话可见', async () => {
    facade = await makeFacade({ sessionKey: 'session-A' })
    facade.config.current.memory.isolation = 'workspace'
    put('共享的工作区记忆：测试用 node', { scope: 'workspace', scopeKey: '/proj' })
    const seam = createSeam(facade)
    facade.sessionKey = 'session-B'
    assert.equal(seam.query({ text: '测试' }).entries.length, 1)
  })
})

describe('服务缝：budgets', () => {
  test('按作用域汇总条目数与字符数', async () => {
    facade = await makeFacade()
    put('第一条记忆内容')
    put('第二条记忆内容')
    const seam = createSeam(facade)
    const { rows } = seam.budgets()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entries, 2)
    assert.ok(rows[0].chars > 0)
  })

  test('明确说明 limit 是注入预算不是存储上限', async () => {
    facade = await makeFacade()
    const seam = createSeam(facade)
    const { rows, note } = seam.budgets()
    assert.match(note, /not a storage cap/)
    if (rows.length > 0) assert.ok(typeof rows[0].injectionBudgetTokens === 'number')
  })
})

describe('服务缝：stats 与 onChange', () => {
  test('stats 与 memory_stats 同源', async () => {
    facade = await makeFacade()
    const seam = createSeam(facade)
    const stats = seam.stats()
    assert.ok('slot' in stats)
    assert.ok('recall' in stats)
    assert.ok('writeGate' in stats)
  })

  test('写入后能收到变更事件', async () => {
    facade = await makeFacade()
    /** @type {Record<string, unknown>[]} */
    const events = []
    const dispose = facade.onChange((change) => events.push(change))
    try {
      // 走真实抽取路径才会触发 recordWriteDecision；这里直接模拟那条链路。
      facade.recordWriteDecision({ decision: 'ACCEPT', reason: 'test', addr: 'mem://x', kind: 'fact' })
      assert.equal(events.length, 1)
      assert.equal(events[0].type, 'write')
      assert.equal(events[0].decision, 'ACCEPT')
    } finally {
      dispose()
    }
  })

  test('DROP / DEFER 不广播（库的可见集合没变）', async () => {
    facade = await makeFacade()
    /** @type {Record<string, unknown>[]} */
    const events = []
    const dispose = facade.onChange((change) => events.push(change))
    try {
      facade.recordWriteDecision({ decision: 'DROP', reason: 'noise' })
      facade.recordWriteDecision({ decision: 'DEFER', reason: 'weak' })
      assert.equal(events.length, 0)
    } finally {
      dispose()
    }
  })

  test('释放函数幂等', async () => {
    facade = await makeFacade()
    let count = 0
    const dispose = facade.onChange(() => { count += 1 })
    dispose()
    dispose()
    facade.recordWriteDecision({ decision: 'ACCEPT', reason: 'x' })
    assert.equal(count, 0, 'a disposed listener must stop receiving events')
  })

  test('监听器抛错不影响广播给其他监听器', async () => {
    facade = await makeFacade()
    let reached = 0
    const bad = facade.onChange(() => {
      throw new Error('boom')
    })
    const good = facade.onChange(() => { reached += 1 })
    try {
      assert.doesNotThrow(() => facade.recordWriteDecision({ decision: 'ACCEPT', reason: 'x' }))
      assert.equal(reached, 1, 'one throwing listener must not starve the others')
    } finally {
      bad()
      good()
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 数据目录改名兼容
// ══════════════════════════════════════════════════════════════════

describe('数据目录：改名兼容', () => {
  /** 临时建一个 DSH_HOME 并设置环境变量。 */
  function withHome(fn) {
    const previous = process.env.DSH_HOME
    const home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
    process.env.DSH_HOME = home
    try {
      return fn(home)
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      try {
        rmSync(home, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }

  test('全新安装用新目录名', () => {
    withHome((home) => {
      assert.equal(defaultDataDir(), join(home, 'storages', 'dsh-level-memory'))
    })
  })

  test('旧目录存在时继续用它（记忆不能"消失"）', async () => {
    const { mkdirSync } = await import('node:fs')
    withHome((home) => {
      mkdirSync(join(home, 'storages', 'dsh-memory'), { recursive: true })
      assert.equal(
        defaultDataDir(),
        join(home, 'storages', 'dsh-memory'),
        'an existing legacy directory must win, otherwise upgraded users lose access to their memories',
      )
    })
  })

  test('新旧都存在时用新目录（用户已完成迁移）', async () => {
    const { mkdirSync } = await import('node:fs')
    withHome((home) => {
      mkdirSync(join(home, 'storages', 'dsh-memory'), { recursive: true })
      mkdirSync(join(home, 'storages', 'dsh-level-memory'), { recursive: true })
      assert.equal(defaultDataDir(), join(home, 'storages', 'dsh-level-memory'))
    })
  })
})

// ══════════════════════════════════════════════════════════════════
// 注册：ctx.provide 路径
// ══════════════════════════════════════════════════════════════════

describe('服务缝：注册', () => {
  /** 造一个只提供 ctx.provide 的最小上下文。 */
  function makeCtx(options = {}) {
    /** @type {Map<string, unknown>} */
    const provided = new Map()
    return {
      provided,
      ctx: {
        provide(name, value) {
          if (options.conflict === name) throw new Error(`service "${name}" has been registered`)
          provided.set(name, value)
          return () => provided.delete(name)
        },
        ...(options.noProvide === true ? { provide: undefined } : {}),
      },
    }
  }

  test('注册成功时把 seam 挂到 ctx.memory', async () => {
    facade = await makeFacade()
    const { ctx, provided } = makeCtx()
    const logs = []
    const result = await provideSeam(ctx, facade, (level, message) => logs.push(`${level}:${message}`))
    assert.equal(result.provided, true)
    assert.ok(provided.has('memory'))
    const seam = /** @type {any} */ (provided.get('memory'))
    assert.equal(typeof seam.query, 'function')
    assert.ok(logs.some((line) => line.includes('ctx.memory')))
  })

  test('宿主没有 ctx.provide 时降级并说明原因', async () => {
    facade = await makeFacade()
    const { ctx } = makeCtx({ noProvide: true })
    const result = await provideSeam(ctx, facade, () => {})
    assert.equal(result.provided, false)
    assert.match(String(result.reason), /ctx\.provide/)
  })

  test('名字已被占用时如实报错而不是静默覆盖', async () => {
    facade = await makeFacade()
    const { ctx } = makeCtx({ conflict: 'memory' })
    const result = await provideSeam(ctx, facade, () => {})
    assert.equal(result.provided, false)
    assert.match(String(result.reason), /has been registered/)
  })

  test('注册后 memory_stats 的 seam 段显示 ok', async () => {
    facade = await makeFacade()
    const { ctx } = makeCtx()
    await provideSeam(ctx, facade, () => {})
    facade.seamStatus = { provided: true }
    const described = facade.describe()
    assert.equal(/** @type {any} */ (described.seam).state, 'ok')
  })
})
