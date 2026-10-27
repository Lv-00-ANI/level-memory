/**
 * 服务层测试 —— 验证"写一条记忆要跨五个模块"这件事在各种失败下都正确。
 *
 * 重点：
 * 1. **只有内容层失败是硬失败**（K1 的纪律）；
 * 2. 四态闸门的分流正确；
 * 3. 内容寻址让"重复写入"天然是强化而不是新增；
 * 4. `rebuild()` 真的能只靠 markdown 恢复全部记忆。
 *
 * @module test/contract/service.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService, hashContent, memoryIdFromContent } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mc-svc-'))
  service = new MemoryService({
    home,
    // 固定时钟，让测试可复现。
    now: () => '2026-10-27T00:00:00.000Z',
  })
  service.open()
})

afterEach(() => {
  service.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 句柄释放偶发延迟。
  }
})

/** 造一条写入请求。 */
function req(overrides = {}) {
  return {
    body: '构建一律使用 pnpm 而不是 npm',
    kind: 'fact',
    scope_key: 'sess-1',
    ...overrides,
  }
}

// ══════════════════════════════════════════════════════════════════
// 写入：四态分流
// ══════════════════════════════════════════════════════════════════

describe('write：四态分流', () => {
  test('accept 建新行，并落盘到 markdown', () => {
    const result = service.write(req(), { turn: 1, session: 'sess-1' })
    assert.equal(result.decision.action, 'accept')
    assert.ok(result.memory_id !== undefined)
    assert.equal(result.version, 1)

    const loaded = service.get(/** @type {string} */ (result.memory_id))
    assert.equal(loaded?.body, '构建一律使用 pnpm 而不是 npm')
    assert.equal(loaded?.kind, 'fact')
  })

  test('drop 不落盘', () => {
    const result = service.write(req({ body: '好的' }), { turn: 1, session: 'sess-1' })
    assert.equal(result.decision.action, 'drop')
    assert.equal(result.memory_id, undefined)
    assert.equal(service.index.count(), 0)
  })

  test('同样内容再写一次 ⇒ merge（强化而非新增）', () => {
    const first = service.write(req(), { turn: 1, session: 'sess-1' })
    const second = service.write(req(), { turn: 2, session: 'sess-1' })
    assert.equal(second.decision.action, 'merge')
    assert.equal(second.memory_id, first.memory_id, 'the same content must land on the same memory')
    assert.equal(service.index.count(), 1, 'no duplicate row')
  })

  test('merge 抬高 reinforce_count 与权重', () => {
    const first = service.write(req(), { turn: 1, session: 'sess-1' })
    service.write(req(), { turn: 2, session: 'sess-1' })
    const loaded = service.index.get(/** @type {string} */ (first.memory_id))
    assert.equal(Number(loaded?.reinforce_count), 1)
    assert.ok(Number(loaded?.weight) > 1 - 0.001)
  })

  test('低置信度进观察期，复现后转正', () => {
    const first = service.write(req({ confidence: 0.2 }), { turn: 1, session: 'sess-1' })
    assert.equal(first.decision.action, 'defer')
    assert.equal(service.index.count(), 0, 'deferred candidates are not memories yet')

    // 同一内容再次出现 → 闸门看到 sightings，转正。
    const second = service.write(req({ confidence: 0.2 }), { turn: 2, session: 'sess-1' })
    assert.equal(second.decision.action, 'accept')
    assert.equal(service.index.count(), 1)
  })

  test('不同作用域的同样内容各自独立', () => {
    const a = service.write(req({ scope_key: 'sess-1' }), { turn: 1, session: 'sess-1' })
    const b = service.write(req({ scope_key: 'sess-2' }), { turn: 1, session: 'sess-2' })
    assert.notEqual(a.memory_id, b.memory_id)
    assert.equal(service.index.count(), 2)
  })

  test('闸门四态计数被记录（含 drop）', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    service.write(req(), { turn: 2, session: 'sess-1' })
    service.write(req({ body: '好的' }), { turn: 3, session: 'sess-1' })
    const stats = service.stats()
    assert.equal(/** @type {any} */ (stats).gate.accept, 1)
    assert.equal(/** @type {any} */ (stats).gate.merge, 1)
    assert.equal(/** @type {any} */ (stats).gate.drop, 1)
  })

  test('审计记录四态（含 accept）', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    service.write(req({ body: '好的' }), { turn: 2, session: 'sess-1' })
    const tail = service.auditTail()
    assert.ok(tail.some((record) => record.action === 'accept'), 'accept must be audited too')
    assert.ok(tail.some((record) => record.action === 'drop'))
  })
})

// ══════════════════════════════════════════════════════════════════
// 内容寻址
// ══════════════════════════════════════════════════════════════════

describe('内容寻址：同样内容 ⇒ 同样 id', () => {
  test('hashContent 对同一请求稳定', () => {
    assert.equal(hashContent(req()), hashContent(req()))
  })

  test('facets 顺序不影响哈希（排序后参与）', () => {
    const a = hashContent(req({ facets: ['b', 'a'] }))
    const b = hashContent(req({ facets: ['a', 'b'] }))
    assert.equal(a, b)
  })

  test('正文变化改变哈希', () => {
    assert.notEqual(hashContent(req()), hashContent(req({ body: '构建改用 bun' })))
  })

  test('kind 参与身份（同样正文不同性质是不同记忆）', () => {
    assert.notEqual(hashContent(req({ kind: 'fact' })), hashContent(req({ kind: 'preference' })))
  })

  test('作用域参与身份', () => {
    assert.notEqual(hashContent(req({ scope_key: 'a' })), hashContent(req({ scope_key: 'b' })))
  })

  test('id 形如 mem_<26 字符>', () => {
    const id = memoryIdFromContent(hashContent(req()))
    assert.match(id, /^mem_[0-9a-f]{26}$/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 召回
// ══════════════════════════════════════════════════════════════════

describe('recall：中文检索可用', () => {
  test('「构建」能召回「构建一律使用 pnpm」', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    const result = service.recall({ query: '构建', scopes: [{ scope: 'session', scope_key: 'sess-1' }] })
    assert.equal(result.candidates.length, 1)
    assert.ok(result.channels.includes('lexical'))
  })

  test('候选带正文与分数', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    const result = service.recall({ query: 'pnpm' })
    assert.ok(result.candidates[0].body.includes('pnpm'))
    assert.ok(result.candidates[0].score > 0)
    assert.ok(result.candidates[0].score <= 1)
  })

  test('作用域过滤隔离其他会话', () => {
    service.write(req({ scope_key: 'sess-1' }), { turn: 1, session: 'sess-1' })
    const result = service.recall({
      query: '构建',
      scopes: [{ scope: 'session', scope_key: 'sess-other' }],
    })
    assert.equal(result.candidates.length, 0)
  })

  test('空查询返回空（不报错）', () => {
    assert.deepEqual(service.recall({}).candidates, [])
  })
})

// ══════════════════════════════════════════════════════════════════
// 注入编译
// ══════════════════════════════════════════════════════════════════

describe('compile：产出可落位的计划', () => {
  /** DSH 真实能力位。 */
  const DSH = {
    tools: true,
    instructions: true,
    systemPromptSegment: true,
    runtimeContext: true,
    hookContext: false,
    usage: true,
    historyRewrite: false,
    replaceInPlace: false,
  }

  test('计划含 P 段与召回内容', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    const plan = service.compile({
      query: '构建',
      budget: 500,
      capacity: DSH,
      injectionId: 'inj_t1',
    })
    assert.ok(plan.text.includes('记忆引用约定'))
    assert.ok(plan.text.includes('pnpm'))
    assert.equal(plan.segments.length, 4)
  })

  test('注入被审计（可按 id 回查）', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    service.compile({ query: '构建', budget: 500, capacity: DSH, injectionId: 'inj_t2' })
    const row = service.index.getInjection('inj_t2')
    assert.ok(row !== undefined)
    assert.ok(Array.isArray(row.refs))
    assert.ok(/** @type {any[]} */ (row.refs).length > 0)
  })

  test('DSH 上始终记录"无法原地替换"的降级', () => {
    const plan = service.compile({ budget: 500, capacity: DSH })
    assert.ok(plan.degraded.some((d) => d.missingChannel === 'replaceInPlace'))
  })
})

// ══════════════════════════════════════════════════════════════════
// K1：删索引可恢复
// ══════════════════════════════════════════════════════════════════

describe('rebuild：只靠 markdown 恢复索引', () => {
  test('清空索引后重建，记忆一条不少', () => {
    service.write(req({ body: '构建用 pnpm' }), { turn: 1, session: 'sess-1' })
    service.write(req({ body: '测试用 vitest' }), { turn: 2, session: 'sess-1' })
    service.write(req({ body: '部署走 GitHub Actions' }), { turn: 3, session: 'sess-1' })
    assert.equal(service.index.count(), 3)

    // 模拟"索引丢了"。
    service.index.clear()
    assert.equal(service.index.count(), 0)

    const result = service.rebuild()
    assert.equal(result.rebuilt, 3)
    assert.deepEqual(result.errors, [])
    assert.equal(service.index.count(), 3)

    // 重建后检索照常工作。
    const recalled = service.recall({ query: '构建' })
    assert.equal(recalled.candidates.length, 1)
    assert.ok(recalled.candidates[0].body.includes('pnpm'))
  })

  test('重建是幂等的', () => {
    service.write(req(), { turn: 1, session: 'sess-1' })
    service.rebuild()
    const first = service.index.count()
    service.rebuild()
    assert.equal(service.index.count(), first)
  })
})

// ══════════════════════════════════════════════════════════════════
// 失败语义：只有内容层是硬失败
// ══════════════════════════════════════════════════════════════════

describe('失败语义：派生层坏了不该让用户丢记忆', () => {
  test('索引写入失败 ⇒ 降级，内容仍然落盘', () => {
    // 让索引 upsert 抛错。
    const original = service.index.upsert.bind(service.index)
    service.index.upsert = () => {
      throw new Error('index is broken')
    }
    const result = service.write(req(), { turn: 1, session: 'sess-1' })
    service.index.upsert = original

    assert.equal(result.decision.action, 'accept', 'the memory must still be accepted')
    const loaded = service.get(/** @type {string} */ (result.memory_id))
    assert.equal(loaded?.body, '构建一律使用 pnpm 而不是 npm', 'the content must be on disk')
    assert.ok(
      /** @type {any} */ (service.stats()).degradations.some((d) => String(d).includes('index-upsert')),
      'the degradation must be recorded, not silent',
    )
  })

  test('内容层写入失败 ⇒ 硬失败，抛带错误码的异常', () => {
    const original = service.store.write.bind(service.store)
    service.store.write = () => {
      throw new Error('disk full')
    }
    assert.throws(
      () => service.write(req(), { turn: 1, session: 'sess-1' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_FATAL_STORAGE')
        return true
      },
    )
    service.store.write = original
  })

  test('日志层失败 ⇒ 降级，不影响写入', () => {
    service.logs.forSession = () => ({
      available: false,
      count: () => 0,
      append: () => {
        throw new Error('git gone')
      },
    })
    const result = service.write(req(), { turn: 1, session: 'sess-1' })
    assert.equal(result.decision.action, 'accept')
    assert.ok(/** @type {any} */ (service.stats()).degradations.some((d) => String(d).includes('log-append')))
  })
})
