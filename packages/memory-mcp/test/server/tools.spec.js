/**
 * 工具表测试 —— 参数校验、语义边界、以及与 core 的算法一致性。
 *
 * 最后一条尤其重要：`tools.js` 里有一份 `conceptIdOf` 的**刻意重复**
 * （不 import core 的原因见该模块头）。重复必须被交叉验证，
 * 否则哪天一侧改了算法，查概念就会永远查不到，而且不报错。
 *
 * @module test/server/tools.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../../src/core-module.js'
import { LOCAL_ERROR_CODES, buildTools } from '../../src/server/tools.js'

/** @type {any} */
let core
/** @type {string | undefined} */
let resolveError

const resolved = await resolveCoreModule()
if ('error' in resolved) resolveError = resolved.error
else core = resolved.module

/**
 * 起一个真后端（用临时目录），返回服务与工具表。
 *
 * @param {object} [overrides]
 */
function setup(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mcp-tools-'))
  const service = new core.MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
  service.open()
  /** @type {string | undefined} */
  let session
  const tools = buildTools(service, {
    instructionsHash: 'abc123',
    resolveSession: () => session,
    bindSession: (value) => {
      session = value
    },
    capacity: () => ({
      tools: true,
      instructions: true,
      systemPromptSegment: false,
      runtimeContext: false,
      hookContext: false,
      usage: false,
      historyRewrite: false,
      replaceInPlace: false,
    }),
    ...overrides,
  })
  return {
    service,
    tools,
    home,
    tool: (name) => tools.find((candidate) => candidate.name === name),
    cleanup: () => {
      service.close()
      try {
        rmSync(home, { recursive: true, force: true })
      } catch {
        // ignore
      }
    },
  }
}

describe('工具表：形状', () => {
  test('memory-core 可解析（否则下面全部无意义）', (t) => {
    if (core === undefined) return t.skip(`memory-core unavailable: ${resolveError}`)
    assert.equal(typeof core.MemoryService, 'function')
  })

  test('工具数 >= 10，名字唯一，全部冻结', (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      assert.ok(context.tools.length >= 10)
      const names = context.tools.map((tool) => tool.name)
      assert.equal(new Set(names).size, names.length, 'tool names must be unique')
      assert.equal(Object.isFrozen(context.tools), true)
    } finally {
      context.cleanup()
    }
  })

  test('每个工具都有 description 与 inputSchema', (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      for (const tool of context.tools) {
        assert.ok(tool.description.length > 10, `${tool.name} needs a real description`)
        assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema must be an object root`)
      }
    } finally {
      context.cleanup()
    }
  })
})

describe('算法一致性：tools.js 的 conceptIdOf 必须等于 core 的', () => {
  test('同一组原子两侧算出同一个 id', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      // 制造一个真实概念，然后比对：索引里的 concept_id 与工具自己算的是否一致。
      //
      // 注意这里必须 await —— 早期写成 `return write.handler(...).then(...)`
      // 配 `finally { cleanup() }`，`finally` 会在 Promise 完成前就清掉目录，
      // 于是断言看到的是一个已被删除的库（表现为"查不到"）。
      const write = context.tool('memory_write')
      const result = await write.handler({
        content: '构建一律使用 pnpm',
        kind: 'fact',
        facets: ['domain:build', 'tool:pnpm'],
      })
      assert.equal(result.stored, true)

      const search = context.tool('memory_search')
      // 用概念查：如果两侧算法不一致，这里会返回空。
      const byConcept = await search.handler({ concept: 'domain:build,tool:pnpm' })
      assert.ok(byConcept.hits.length > 0, 'concept lookup must find the memory (algorithm mismatch would return empty)')
      assert.equal(byConcept.hits[0].memory_id, result.memory_id)
    } finally {
      context.cleanup()
    }
  })
})

describe('错误码一致性：tools.js 的 LOCAL_ERROR_CODES 必须等于 core 的 ERR', () => {
  test('每个本地码都与 core 的对应项逐字相同', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    /** @type {string[]} */
    const mismatches = []
    for (const [key, value] of Object.entries(LOCAL_ERROR_CODES)) {
      const coreValue = core.ERR[key]
      if (coreValue !== value) {
        mismatches.push(`${key}: 本地 "${value}" ≠ core "${String(coreValue)}"`)
      }
    }
    assert.deepEqual(mismatches, [], `\n  ${mismatches.join('\n  ')}\n`)
  })

  test('本地表非空（防止空表让上一条测试永远绿）', () => {
    // 本地表**刻意收窄过**：`CONCEPT_NOT_FOUND` 在 U-ERR-02 之后由 core 的
    // `getConcept()` 抛，工具层不再复制。所以下界从 3 降到 2。
    //
    // 留一个下界而不是删掉这条断言：这张表若变成空的，说明工具层已经不再
    // 产生自己的错误码，那上面那条交叉校验也就失去意义了 —— 值得知道。
    assert.ok(Object.keys(LOCAL_ERROR_CODES).length >= 2, `local code table shrank to ${Object.keys(LOCAL_ERROR_CODES).length}`)
  })

  test('工具抛出的错误用的是这些码，不是裸字符串', async () => {
    const context = setup()
    try {
      const write = context.tool('memory_write')
      // 缺必填参数 → ToolArgsError，code 必须是本地表里的 INVALID_REQUEST。
      await assert.rejects(
        () => write.handler({}),
        (error) => /** @type {any} */ (error).code === LOCAL_ERROR_CODES.INVALID_REQUEST,
      )
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_write：参数校验与语义', () => {
  test('缺 content 报参数错误', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await assert.rejects(
        () => context.tool('memory_write').handler({ kind: 'fact' }),
        (error) => error.code === 'E_INVALID_REQUEST',
      )
    } finally {
      context.cleanup()
    }
  })

  test('缺 kind 报参数错误（kind 是必填的生命周期轴）', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await assert.rejects(
        () => context.tool('memory_write').handler({ content: '一些内容' }),
        (error) => error.code === 'E_INVALID_REQUEST',
      )
    } finally {
      context.cleanup()
    }
  })

  test('非法 kind 被拒', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await assert.rejects(() => context.tool('memory_write').handler({ content: '内容', kind: 'note' }))
    } finally {
      context.cleanup()
    }
  })

  test('成功的写入返回 memory_id 与 concept_id', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const result = await context.tool('memory_write').handler({
        content: '测试一律使用 vitest',
        kind: 'fact',
        facets: ['domain:test', 'tool:vitest'],
      })
      assert.equal(result.stored, true)
      assert.match(result.memory_id, /^mem_/)
      assert.match(result.concept_id, /^c_/)
    } finally {
      context.cleanup()
    }
  })

  test('不传 facets 时存成要素（合法状态）', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const result = await context.tool('memory_write').handler({ content: '一条没有分类的记忆内容', kind: 'fact' })
      assert.equal(result.stored, true)
      assert.equal('concept_id' in result, false, 'an element has no concept')
    } finally {
      context.cleanup()
    }
  })

  test('闸门拒绝不是错误：返回 stored=false 与原因', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const result = await context.tool('memory_write').handler({ content: '好的', kind: 'fact' })
      assert.equal(result.stored, false)
      assert.equal(result.decision, 'drop')
      assert.ok(typeof result.reason === 'string' && result.reason.length > 0)
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_search：中文与概念', () => {
  test('中文子串能召回', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_write').handler({ content: '构建一律使用 pnpm 而不是 npm', kind: 'fact', facets: ['domain:build'] })
      const result = await context.tool('memory_search').handler({ query: '构建' })
      assert.ok(result.hits.length > 0)
      assert.ok(String(result.hits[0].body).includes('pnpm'))
    } finally {
      context.cleanup()
    }
  })

  test('无命中返回空数组（不是错误）', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const result = await context.tool('memory_search').handler({ query: '完全不存在的主题内容' })
      assert.deepEqual(result.hits, [])
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_context：MCP 侧的降级必须诚实', () => {
  test('返回计划并按 MCP 能力记录降级', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_write').handler({ content: '部署走 GitHub Actions', kind: 'decision' })
      const result = await context.tool('memory_context').handler({ query: '部署', budget_tokens: 600 })
      assert.ok(result.text.length > 0)
      assert.ok(Array.isArray(result.degraded))
      // MCP 没有系统提示段也没有运行时上下文，这两条必须被记下来。
      const missing = result.degraded.map((item) => item.missingChannel)
      assert.ok(missing.includes('systemPromptSegment'), `expected a systemPromptSegment degradation, got ${JSON.stringify(missing)}`)
      assert.ok(missing.includes('runtimeContext'), `expected a runtimeContext degradation, got ${JSON.stringify(missing)}`)
    } finally {
      context.cleanup()
    }
  })

  test('instructions_hash 被回报（便于对账 P 段漂移）', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const result = await context.tool('memory_context').handler({ budget_tokens: 300 })
      assert.equal(result.instructions_hash, 'abc123')
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_read / memory_update / memory_forget', () => {
  test('读不存在的记忆报 E_NOT_FOUND', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await assert.rejects(
        () => context.tool('memory_read').handler({ memory_id: 'mem_nope' }),
        (error) => error.code === 'E_NOT_FOUND',
      )
    } finally {
      context.cleanup()
    }
  })

  test('遗忘只墓碑，不删文件', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const written = await context.tool('memory_write').handler({ content: '这条稍后会被遗忘掉', kind: 'fact' })
      const forgotten = await context.tool('memory_forget').handler({ memory_id: written.memory_id, reason: '过期了' })
      assert.equal(forgotten.forgotten, true)
      assert.equal(forgotten.files_kept, true)
      // 索引里查不到
      assert.equal(context.service.index.get(written.memory_id), undefined)
      // 但文件还在
      assert.ok(context.service.store.read(written.memory_id) !== undefined)
    } finally {
      context.cleanup()
    }
  })

  test('更新产生新版本', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const written = await context.tool('memory_write').handler({ content: '旧的内容描述', kind: 'fact' })
      const updated = await context.tool('memory_update').handler({
        memory_id: written.memory_id,
        content: '新的内容描述',
      })
      assert.equal(updated.memory_id, written.memory_id)
      assert.ok(updated.version >= 2)
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_session：作用域绑定', () => {
  test('未绑定时返回 none', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      const result = await context.tool('memory_session').handler({ action: 'status' })
      assert.equal(result.session, null)
      assert.equal(result.source, 'none')
    } finally {
      context.cleanup()
    }
  })

  test('绑定后写入落在该会话作用域', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_session').handler({ action: 'bind', session: 'sess-A' })
      const status = await context.tool('memory_session').handler({ action: 'status' })
      assert.equal(status.session, 'sess-A')

      const written = await context.tool('memory_write').handler({ content: '会话内的记忆内容', kind: 'fact' })
      const row = context.service.index.get(written.memory_id)
      assert.equal(row.scope, 'session')
      assert.equal(row.scope_key, 'sess-A')
    } finally {
      context.cleanup()
    }
  })

  test('非法 action 被拒', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await assert.rejects(() => context.tool('memory_session').handler({ action: 'nope' }), /action must be/)
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_stats / memory_lattice：诚实报告', () => {
  test('stats 报告存储状态与分类规模', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_write').handler({ content: '构建用 pnpm 而不是 npm', kind: 'fact', facets: ['domain:build'] })
      const stats = await context.tool('memory_stats').handler({})
      assert.equal(stats.storage.state, 'ok')
      assert.equal(stats.classification.available, true)
      assert.ok(stats.classification.concepts >= 1)
    } finally {
      context.cleanup()
    }
  })

  test('lattice 无参数时返回统计与根概念', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_write').handler({ content: '构建用 pnpm', kind: 'fact', facets: ['domain:build'] })
      const lattice = await context.tool('memory_lattice').handler({})
      assert.equal(lattice.available, true)
      assert.ok(lattice.stats.concepts >= 1)
      assert.ok(Array.isArray(lattice.roots))
    } finally {
      context.cleanup()
    }
  })

  test('vocabulary 列出原子与计数', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_write').handler({ content: '构建用 pnpm', kind: 'fact', facets: ['domain:build'] })
      const vocab = await context.tool('memory_lattice').handler({ vocabulary: true })
      assert.ok(vocab.vocabulary.some((entry) => entry.atom === 'domain:build'))
    } finally {
      context.cleanup()
    }
  })

  test('未知概念返回 E_CONCEPT_NOT_FOUND', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await assert.rejects(
        () => context.tool('memory_lattice').handler({ concept: 'c_0000000000000000' }),
        (error) => error.code === 'E_CONCEPT_NOT_FOUND',
      )
    } finally {
      context.cleanup()
    }
  })
})

describe('memory_audit：四态全记', () => {
  test('闸门决定（含 accept）可读回', async (t) => {
    if (core === undefined) return t.skip('memory-core unavailable')
    const context = setup()
    try {
      await context.tool('memory_write').handler({ content: '一条正常的记忆内容', kind: 'fact' })
      await context.tool('memory_write').handler({ content: '好的', kind: 'fact' })
      const audit = await context.tool('memory_audit').handler({})
      assert.ok(audit.gate_decisions.length >= 2)
      assert.ok(audit.gate_decisions.some((record) => record.action === 'accept'), 'accept must be audited too')
      assert.ok(audit.gate_decisions.some((record) => record.action === 'drop'))
    } finally {
      context.cleanup()
    }
  })
})
