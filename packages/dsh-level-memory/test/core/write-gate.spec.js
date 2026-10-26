/**
 * 写入闸门的测试。
 *
 * ## 四态都要测三面
 *
 * 每一态都有两个失效方向：
 *
 *   - **永不触发**：条件写错，功能静默不工作
 *   - **永不关闭**：条件过松，把真实内容也拦下
 *
 * 所以四态各测"该触发"与"不该触发"。另外专测两处最容易写错的地方：
 *
 *   1. `MERGE` 必须排在长度判定**之前**——否则一条**已经在库里**的短记忆
 *      再提一次会被判 `DROP`，"强化"变成"丢弃"。
 *   2. 中文短句不能因为短就被判没有信息量（本项目在这上面犯过三次错）。
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_DEFER_TTL_TURNS,
  WriteDecision,
  evaluateWrite,
  forgettingRecord,
} from '../../src/core/write-gate.js'
import { SqliteStore } from '../../src/backend/sqlite.js'
import { MemoryService } from '../../src/backend/service.js'

// ══════════════════════════════════════════════════════════════════
// 纯判定
// ══════════════════════════════════════════════════════════════════

/** 判定辅助：默认置信度 0.85（LLM 抽取的典型值）。 */
const judge = (body, extra = {}) => evaluateWrite({ body, kind: 'fact', confidence: 0.85, ...extra })

describe('写入闸门：ACCEPT', () => {
  test('新的、可信的内容被接受', () => {
    const verdict = judge('构建使用 pnpm 而不是 npm')
    assert.equal(verdict.decision, WriteDecision.ACCEPT)
  })

  test('中文六字短句被接受（不是"太短"）', () => {
    // "踩坑：报错了" 6 字，是完整陈述。长度门槛只到 4。
    assert.equal(judge('踩坑：报错了').decision, WriteDecision.ACCEPT)
    assert.equal(judge('接下来要重构').decision, WriteDecision.ACCEPT)
  })

  test('低置信但足够长的内容被接受', () => {
    // 规则抽取的置信度低（0.5），但内容足够具体就不该被压着等复现。
    const verdict = judge('这个项目的构建命令是 pnpm build，测试命令是 node --test', { confidence: 0.5 })
    assert.equal(verdict.decision, WriteDecision.ACCEPT)
    assert.match(verdict.reason, /stand on its own/)
  })

  test('内部写入绕过闸门', () => {
    // 整理产生的规范正文、候选转正，都已过判断，再走闸门会形成循环。
    const verdict = judge('x', { bypass: true })
    assert.equal(verdict.decision, WriteDecision.ACCEPT)
    assert.match(verdict.reason, /bypass/)
  })
})

describe('写入闸门：MERGE（强化）', () => {
  test('已存在的内容判 MERGE 而不是 ACCEPT', () => {
    const verdict = judge('构建使用 pnpm', { exists: true })
    assert.equal(verdict.decision, WriteDecision.MERGE)
  })

  test('MERGE 排在长度判定之前（关键顺序）', () => {
    // 一条已经在库里的短记忆再提一次，是**强化**不是噪声。
    // 顺序错了会把它判成 DROP，"多提几次更重要"的信号就丢了。
    const verdict = judge('用pnpm', { exists: true })
    assert.equal(verdict.decision, WriteDecision.MERGE, 'an existing short memory must be reinforced, not dropped')
  })

  test('MERGE 排在套话判定之前', () => {
    const verdict = judge('好的', { exists: true })
    assert.equal(verdict.decision, WriteDecision.MERGE)
  })
})

describe('写入闸门：DROP', () => {
  test('空正文被丢弃', () => {
    assert.equal(judge('').decision, WriteDecision.DROP)
    assert.equal(judge('   ').decision, WriteDecision.DROP)
  })

  test('过短正文被丢弃', () => {
    assert.equal(judge('好').decision, WriteDecision.DROP)
    assert.equal(judge('abc').decision, WriteDecision.DROP)
  })

  test('纯标点被丢弃', () => {
    assert.equal(judge('？？？？？').decision, WriteDecision.DROP)
    assert.equal(judge('-----=====').decision, WriteDecision.DROP)
  })

  test('低熵（几乎同一字符）被丢弃', () => {
    assert.equal(judge('aaaaaaaa').decision, WriteDecision.DROP)
    assert.equal(judge('。。。。。。。').decision, WriteDecision.DROP)
  })

  test('裸应答被丢弃（中英都覆盖）', () => {
    for (const body of ['好的', 'ok', 'OK!', '收到', '明白了', '继续', '谢谢', '稍等', '让我看看']) {
      assert.equal(judge(body).decision, WriteDecision.DROP, `${JSON.stringify(body)} must be treated as boilerplate`)
    }
  })

  test('带内容的句子不会被当成套话', () => {
    // "好的，但构建要用 pnpm" 里有一条真实约束。
    assert.equal(judge('好的，不过构建必须用 pnpm').decision, WriteDecision.ACCEPT)
    assert.equal(judge('收到，接下来改注入管线').decision, WriteDecision.ACCEPT)
  })

  test('问句被丢弃（问题不是事实）', () => {
    assert.equal(judge('为什么构建会失败？').decision, WriteDecision.DROP)
    assert.equal(judge('how do I build this?').decision, WriteDecision.DROP)
  })

  test('含问号但不是问句的陈述被接受', () => {
    // "是不是应该用 pnpm" 也是问句，但 "构建用 pnpm，对吧？" 是在陈述。
    const verdict = judge('构建一直用 pnpm，对吧？')
    assert.equal(verdict.decision, WriteDecision.ACCEPT, 'a trailing question tag on a statement must not discard the statement')
  })

  test('未知类型被丢弃', () => {
    assert.equal(judge('一段正常内容', { kind: 'nonsense' }).decision, WriteDecision.DROP)
  })
})

describe('写入闸门：DEFER（观察期）', () => {
  test('低置信 + 短正文进入观察期', () => {
    const verdict = judge('要重构一下', { confidence: 0.5 })
    assert.equal(verdict.decision, WriteDecision.DEFER)
    assert.match(verdict.reason, /waiting for a recurrence/)
  })

  test('复现一次就转正', () => {
    const verdict = judge('要重构一下', { confidence: 0.5, sightings: 1 })
    assert.equal(verdict.decision, WriteDecision.ACCEPT)
    assert.match(verdict.reason, /recurrence/)
  })

  test('高置信不进观察期', () => {
    assert.notEqual(judge('要重构一下', { confidence: 0.9 }).decision, WriteDecision.DEFER)
  })

  test('观察期有默认保留期', () => {
    assert.ok(DEFAULT_DEFER_TTL_TURNS > 0)
  })
})

describe('遗忘日志记录', () => {
  test('四态都能生成记录', () => {
    for (const decision of Object.values(WriteDecision)) {
      const record = forgettingRecord({ decision, reason: 'reasons', addr: 'mem://x', kind: 'fact', turn: 3 })
      assert.equal(record.decision, decision)
      assert.equal(record.reason, 'reasons')
      assert.equal(record.addr, 'mem://x')
    }
  })

  test('可选字段缺省时不产生 undefined 键', () => {
    const record = forgettingRecord({ decision: 'DROP', reason: 'r' })
    assert.equal('addr' in record, false)
    assert.equal('turn' in record, false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 接进服务之后的行为
// ══════════════════════════════════════════════════════════════════

describe('写入闸门：服务层集成', () => {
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

  /** 写入并返回结果。 */
  const put = (body, extra = {}) =>
    service.store_memory({ body, kind: 'fact', scope: 'workspace', scopeKey: '/w', confidence: 0.85, ...extra })

  test('ACCEPT 真的建行', () => {
    const result = put('构建使用 pnpm')
    assert.equal(result.decision, 'ACCEPT')
    assert.equal(result.created, true)
    assert.equal(service.stats().counts.active, 1)
  })

  test('MERGE 不新增行，而是强化既有行', () => {
    const first = put('构建使用 pnpm')
    const second = put('构建使用 pnpm')
    assert.equal(second.decision, 'MERGE')
    assert.equal(second.addr, first.addr)
    assert.equal(second.reinforceCount, 1)
    assert.equal(service.stats().counts.active, 1, 'MERGE must not create a second row')

    const third = put('构建使用 pnpm')
    assert.equal(third.reinforceCount, 2, 'each repeat must increment the counter')
  })

  test('MERGE 会小幅上调权重（有上限）', () => {
    put('构建使用 pnpm')
    const before = store.getByAddr(put('构建使用 pnpm').addr)?.weight ?? 1
    assert.ok(Number(before) >= 1, 'weight stays capped at 1')
    // 先压低权重，再强化一次，应当回升。
    const addr = put('构建使用 pnpm').addr
    store.applyWeights([{ addr, weight: 0.5 }])
    put('构建使用 pnpm')
    const after = store.getByAddr(addr)?.weight
    assert.ok(Number(after) > 0.5, 'reinforcing must raise weight')
    assert.ok(Number(after) <= 1, 'weight must stay capped at 1')
  })

  test('DROP 不建行也不留候选，但计数可见', () => {
    const result = put('好的')
    assert.equal(result.decision, 'DROP')
    assert.equal(service.stats().counts.active, 0)
    assert.equal(service.deferredOverview().pending, 0)
    assert.equal(service.gateStats().counts.DROP, 1)
  })

  test('DEFER 进候选表，不建行', () => {
    const result = put('要重构一下', { confidence: 0.5 })
    assert.equal(result.decision, 'DEFER')
    assert.equal(result.sightings, 1)
    assert.equal(service.stats().counts.active, 0, 'a deferred item must not become a memory yet')
    assert.equal(service.deferredOverview().pending, 1)
  })

  test('DEFER 的内容再次出现时转正', () => {
    put('要重构一下', { confidence: 0.5 })
    const promoted = put('要重构一下', { confidence: 0.5 })
    assert.equal(promoted.decision, 'ACCEPT')
    assert.equal(promoted.created, true)
    assert.equal(service.stats().counts.active, 1, 'the recurrence must promote it into a real memory')
    assert.equal(service.deferredOverview().pending, 0, 'the candidate must be cleared after promotion')
  })

  test('超期未复现的候选被清理且返回供审计', () => {
    put('要重构一下', { confidence: 0.5, turn: 1 })
    const purged = service.purgeDeferred(1 + DEFAULT_DEFER_TTL_TURNS + 1, DEFAULT_DEFER_TTL_TURNS)
    assert.equal(purged.length, 1)
    assert.match(purged[0].body, /要重构一下/)
    assert.equal(service.deferredOverview().pending, 0)
  })

  test('未超期的候选不被清理', () => {
    put('要重构一下', { confidence: 0.5, turn: 10 })
    assert.equal(service.purgeDeferred(15, DEFAULT_DEFER_TTL_TURNS).length, 0)
    assert.equal(service.deferredOverview().pending, 1)
  })

  test('整理写入绕过闸门（否则整理结果会被自己的闸门拦下）', () => {
    const a = put('构建用 pnpm 工具')
    const b = put('这个项目构建用 pnpm')
    const merged = service.consolidate({
      addrs: [a.addr, b.addr],
      body: '用', // 故意给一个会被闸门丢掉的极短正文
      kind: 'fact',
      turn: 5,
    })
    // 绕过闸门 → 真的建了新行（而不是 DROP）。
    assert.ok(merged.addr.length > 0)
    assert.equal(merged.superseded, 2)
  })

  test('四态计数各自累计', () => {
    put('构建使用 pnpm')
    put('构建使用 pnpm')
    put('好的')
    put('要重构一下', { confidence: 0.5 })
    const counts = service.gateStats().counts
    assert.equal(counts.ACCEPT, 1)
    assert.equal(counts.MERGE, 1)
    assert.equal(counts.DROP, 1)
    assert.equal(counts.DEFER, 1)
  })
})

// ══════════════════════════════════════════════════════════════════
// schema 迁移
// ══════════════════════════════════════════════════════════════════

describe('schema v1 → v2 迁移', () => {
  test('全新库直接带 reinforce_count 与候选表', () => {
    const store = new SqliteStore({ path: ':memory:' }).open()
    const columns = store.requireDb().prepare('PRAGMA table_info(memories)').all().map((row) => row.name)
    assert.ok(columns.includes('reinforce_count'))
    assert.ok(columns.includes('last_reinforced_turn'))
    const tables = store.requireDb().prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name)
    assert.ok(tables.includes('memory_candidates'))
    store.close()
  })

  test('重复迁移是幂等的（列已存在也不报错）', () => {
    const store = new SqliteStore({ path: ':memory:' }).open()
    // 模拟"上次迁移中途失败"：列在但版本号被回退。
    store.requireDb().exec('PRAGMA user_version = 1')
    assert.doesNotThrow(() => store.migrate(), 'a re-run migration must not fail on an already-added column')
    store.close()
  })
})
