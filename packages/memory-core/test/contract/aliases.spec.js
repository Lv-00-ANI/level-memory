/**
 * 别名记忆测试 —— 验证"别名存成记忆、由 LLM 维护"这条链路。
 *
 * 核心断言：**在记忆库里加一条真实别名之后，不需要改代码，检索就能认出新说法。**
 *
 * @module test/contract/aliases.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import {
  ALIAS_FACET,
  aliasesFromRecords,
  mergeAliases,
  parseAliasBody,
  renderAliasBody,
  toPhraseIndex,
} from '../../src/classify/aliases.js'
import { DEFAULT_ALIASES } from '../../src/classify/atoms.js'

// ══════════════════════════════════════════════════════════════════
// 正文语法
// ══════════════════════════════════════════════════════════════════

describe('别名正文语法：目标 ← 说法 | 说法', () => {
  test('解析正常格式', () => {
    const parsed = parseAliasBody('pnpm ← 包管理器 | 装依赖 | 拉包')
    assert.equal(parsed?.target, 'pnpm')
    assert.deepEqual(parsed?.phrases, ['包管理器', '装依赖', '拉包'])
  })

  test('往返一致', () => {
    const body = renderAliasBody('pnpm', ['包管理器', '拉包'])
    const parsed = parseAliasBody(body)
    assert.equal(parsed?.target, 'pnpm')
    assert.deepEqual(parsed?.phrases, ['包管理器', '拉包'])
  })

  test('渲染时去重', () => {
    assert.equal(renderAliasBody('pnpm', ['a', 'a', 'b']), 'pnpm ← a | b')
  })

  test('没有说法的别名是非法的（渲染时抛错）', () => {
    assert.throws(() => renderAliasBody('pnpm', []), /at least one phrase/)
    assert.throws(() => renderAliasBody('pnpm', ['  ']), /at least one phrase/)
  })

  test('不是别名格式的正文返回 undefined（不猜）', () => {
    assert.equal(parseAliasBody('构建一律使用 pnpm'), undefined)
    assert.equal(parseAliasBody(''), undefined)
    assert.equal(parseAliasBody('← 只有右边'), undefined)
  })
})

// ══════════════════════════════════════════════════════════════════
// 从记录构建
// ══════════════════════════════════════════════════════════════════

describe('aliasesFromRecords：只认带标记的记录', () => {
  /** 造一条别名记录。 */
  function aliasRecord(body, overrides = {}) {
    return { memory_id: 'mem_a', version: 1, status: 'active', facets: [ALIAS_FACET], body, ...overrides }
  }

  test('收集别名', () => {
    const table = aliasesFromRecords([aliasRecord('pnpm ← 包管理器 | 拉包')])
    assert.deepEqual(table, { pnpm: ['包管理器', '拉包'] })
  })

  test('没有 ns:alias 标记的记录被忽略', () => {
    const table = aliasesFromRecords([
      { memory_id: 'm', version: 1, status: 'active', facets: ['domain:build'], body: 'pnpm ← 包管理器' },
    ])
    assert.deepEqual(table, {})
  })

  test('正文不是别名格式的记录被忽略（用户可能真的写了关于别名的事实）', () => {
    const table = aliasesFromRecords([aliasRecord('别名这件事我还没想好怎么组织')])
    assert.deepEqual(table, {})
  })

  test('多条记录指向同一目标时合并', () => {
    const table = aliasesFromRecords([
      aliasRecord('pnpm ← 包管理器'),
      aliasRecord('pnpm ← 拉包', { memory_id: 'mem_b' }),
    ])
    assert.deepEqual(table.pnpm, ['包管理器', '拉包'])
  })

  test('**非活跃的别名立刻失效**', () => {
    const table = aliasesFromRecords([
      aliasRecord('pnpm ← 包管理器', { status: 'superseded' }),
      aliasRecord('pnpm ← 拉包', { memory_id: 'mem_b', status: 'active' }),
    ])
    assert.deepEqual(table.pnpm, ['拉包'], 'a forgotten alias must stop working')
  })
})

// ══════════════════════════════════════════════════════════════════
// 合并
// ══════════════════════════════════════════════════════════════════

describe('mergeAliases：代码内默认 + 记忆库，并集而非覆盖', () => {
  test('两边都保留', () => {
    const merged = mergeAliases({ '包管理器': ['pnpm'] }, { pnpm: ['拉包'] })
    assert.deepEqual(merged.pnpm, ['包管理器', '拉包'])
  })

  test('出厂默认不会因为用户加了别名而失效', () => {
    const merged = mergeAliases(DEFAULT_ALIASES, { pnpm: ['拉包'] })
    assert.ok(merged.pnpm.includes('包管理器'), 'the built-in phrase must survive')
    assert.ok(merged.pnpm.includes('拉包'))
  })

  test('空输入得到空表', () => {
    assert.deepEqual(mergeAliases({}, {}), {})
  })
})

describe('toPhraseIndex：转成 atomsMentionedIn 要的形状', () => {
  test('目标 → 说法 转成 说法 → 目标', () => {
    const index = toPhraseIndex({ pnpm: ['包管理器', '拉包'] })
    assert.deepEqual(index['包管理器'], ['pnpm'])
    assert.deepEqual(index['拉包'], ['pnpm'])
  })

  test('一个说法指向多个目标', () => {
    const index = toPhraseIndex({ pnpm: ['包管理器'], build: ['包管理器'] })
    assert.deepEqual(index['包管理器'], ['build', 'pnpm'])
  })
})

// ══════════════════════════════════════════════════════════════════
// 端到端：加一条别名，检索就认新说法
// ══════════════════════════════════════════════════════════════════

describe('端到端：LLM 加一条别名，不需要改代码就能生效', () => {
  /** @type {string} */
  let home
  /** @type {MemoryService} */
  let service

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mc-alias-'))
    service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    service.open()
  })

  afterEach(() => {
    service.close()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  test('写入别名记忆后，新说法能路由到概念', () => {
    // 先写一条正经记忆。
    const memory = service.write(
      {
        body: '构建一律使用 pnpm 而不是 npm',
        kind: 'fact',
        facets: ['domain:build', 'tool:pnpm'],
        scope: 'global',
        bypassGate: true,
      },
      { turn: 1 },
    )
    assert.equal(memory.decision.action, 'accept')

    // 用一个**不在任何别名表里**的说法查——应该查不到概念路由。
    const before = service.recall({ query: '那种一次性把包装齐的东西用哪个' })
    assert.equal(before.classified, false, 'an unknown phrasing must not route to a concept')

    // 模拟 LLM 写入一条别名（用户的实际说法 → pnpm）。
    service.write(
      {
        body: renderAliasBody('pnpm', ['那种一次性把包装齐的东西']),
        kind: 'fact',
        facets: [ALIAS_FACET],
        scope: 'global',
        // 整理路径可绕过闸门（别名是结构化数据，不是自然语言内容）。
        bypassGate: true,
      },
      { turn: 2 },
    )

    // 同一个说法现在应该能路由到概念。
    const after = service.recall({ query: '那种一次性把包装齐的东西用哪个' })
    assert.equal(after.classified, true, 'the runtime alias must make the phrasing routable')
    assert.ok(after.candidates.some((candidate) => candidate.memory_id === memory.memory_id))
  })

  test('别名记忆变化会让缓存失效', () => {
    service.write(
      { body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', facets: ['domain:build', 'tool:pnpm'], scope: 'global', bypassGate: true },
      { turn: 1 },
    )
    // 第一次检索建立缓存。
    assert.equal(service.recall({ query: '完全没听过的说法甲' }).classified, false)

    service.write(
      { body: renderAliasBody('pnpm', ['完全没听过的说法甲']), kind: 'fact', facets: [ALIAS_FACET], scope: 'global', bypassGate: true },
      { turn: 2 },
    )

    // 第二次检索必须看到新别名（缓存按记录签名失效）。
    assert.equal(service.recall({ query: '完全没听过的说法甲' }).classified, true)
  })

  test('被取代的别名失效后，说法不再路由', () => {
    const memory = service.write(
      { body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', facets: ['domain:build', 'tool:pnpm'], scope: 'global', bypassGate: true },
      { turn: 1 },
    )
    const alias = service.write(
      { body: renderAliasBody('pnpm', ['临时说法乙']), kind: 'fact', facets: [ALIAS_FACET], scope: 'global', bypassGate: true },
      { turn: 2 },
    )
    assert.equal(service.recall({ query: '临时说法乙' }).classified, true)

    // 把别名标成 superseded：写入一条同 id 的新版本。
    const aliasId = String(alias.memory_id)
    const loaded = service.store.read(aliasId)
    assert.ok(loaded !== undefined)
    service.store.write({ ...loaded.frontmatter, status: 'superseded', version: Number(loaded.frontmatter.version) + 1, body: loaded.body })

    assert.equal(service.recall({ query: '临时说法乙' }).classified, false, 'a superseded alias must stop routing')
    assert.ok(memory.memory_id !== undefined)
  })
})

describe('回归：别名索引的缓存必须返回**同一个形状**（缺陷记录）', () => {
  test('连续两次检索都能路由（缓存命中路径与未命中路径形状一致）', () => {
    // 这是一个真实发生过的缺陷：`#aliasIndex()` 在缓存未命中时返回
    // `toPhraseIndex(...)`（说法 → 目标），缓存命中时却返回
    // `mergeAliases(...)` 的原始产物（目标 → 说法）。
    //
    // 症状：**第一次**查询正常，**之后每次**都拿不到概念路由。
    // 表现为"评测从 91.7% 掉到 87.5%"，而且单跑一次查不出来。
    //
    // 这个测试的价值在于**连续查两次**——只查一次是抓不到它的。
    const home = mkdtempSync(join(tmpdir(), 'mc-alias-regress-'))
    const service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    service.open()
    try {
      service.write(
        {
          body: '构建一律使用 pnpm 而不是 npm',
          kind: 'fact',
          facets: ['domain:build', 'tool:pnpm'],
          scope: 'global',
          bypassGate: true,
        },
        { turn: 1 },
      )

      // 第一次：建立缓存。
      const first = service.recall({ query: '构建用哪个' })
      // 第二次：命中缓存。
      const second = service.recall({ query: '构建用哪个' })

      assert.ok(first.classified, 'the first recall must route')
      assert.ok(second.classified, 'the second recall (cache hit) must route too')
      assert.deepEqual(
        second.concept_ids,
        first.concept_ids,
        'a cache hit must produce the same routing as a cache miss',
      )
    } finally {
      service.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
