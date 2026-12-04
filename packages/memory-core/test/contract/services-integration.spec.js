/**
 * 九个模块接进 `MemoryService` 之后的**集成判据**。
 *
 * 单模块测试各自绿，不等于接起来能用。这里的每一条都在验证"接缝"：
 * 惰性构造、注入缺失时的读数、标记不进片段、索引自动维护、工具面经过服务层
 * 仍然守住边界。
 *
 * @module test/contract/services-integration.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-svc-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/** 造一个服务实例（每个用例独立工作区）。 */
function makeService(options = {}) {
  const workspace = join(base, 'project')
  mkdirSync(workspace, { recursive: true })
  return new MemoryService({
    home: join(base, 'home'),
    workspace,
    now: () => '2026-10-28T00:00:00.000Z',
    ...options,
  })
}

describe('惰性构造与读数诚实性', () => {
  test('没写过文档时 skills 报 not-initialised（不是空库）', () => {
    const service = makeService()
    try {
      const stats = /** @type {any} */ (service.stats())
      assert.equal(stats.skills.state, 'not-initialised')
      assert.deepEqual(stats.skills.layers, [])
    } finally {
      service.close()
    }
  })

  test('写过文档后 skills 报 ok，三层齐全', () => {
    const service = makeService()
    try {
      service.createDoc({ title: '构建约定', body: '正文', path: 'build/构建约定.md' })
      const stats = /** @type {any} */ (service.stats())
      assert.equal(stats.skills.state, 'ok')
      assert.deepEqual(stats.skills.layers.map((entry) => entry.layer), ['使用', '暂存', '归档'])
    } finally {
      service.close()
    }
  })

  test('没有注入 llm 时 services 报 unavailable（不装作能用）', () => {
    const service = makeService()
    try {
      const stats = /** @type {any} */ (service.stats())
      assert.equal(stats.services.state, 'unavailable')
      assert.match(stats.services.reason, /no llm/)
      assert.equal(service.services(), undefined)
    } finally {
      service.close()
    }
  })

  test('注入 llm 后 services 报 ok，且带并发上限与路由', () => {
    const llm = { async *stream() { yield { type: 'text-delta', text: 'x' }; yield { type: 'finish' } } }
    const service = makeService({ llm, serviceRoutes: { summary: { provider: 'p', model: 'm' } } })
    try {
      const stats = /** @type {any} */ (service.stats())
      assert.equal(stats.services.state, 'ok')
      assert.equal(stats.services.concurrency, 2)
      assert.deepEqual(stats.services.routes, ['summary'])
      assert.equal(stats.services.inFlight, 0)
    } finally {
      service.close()
    }
  })
})

describe('修改中标记不得进入片段', () => {
  test('文档带标记时，读取的片段里不含标记文本', () => {
    const service = makeService()
    try {
      const doc = service.createDoc({ title: '带标记', body: '正文第一段。', path: 'a/带标记.md' })
      const file = join(base, 'project', '.level-memory', 'a', '带标记.md')
      const original = readFileSync(file, 'utf8')
      const marker = [
        '> **修改中** —— 持有者：文档整理服务（实例 `doc-1f3a`）',
        '> 预计完成：2026-10-28T00:15:00.000Z',
        '> 若超时未结束，本文件将被标记为 `异常` 并由收尾服务接管。',
        '',
      ].join('\n')
      // 插在 frontmatter 之后
      const withMarker = original.replace(/^---\n[\s\S]*?\n---\n/, (head) => `${head}\n${marker}`)
      writeFileSync(file, withMarker, 'utf8')

      // 注意：`service.readDoc()` 的 `passages` 是**数量**，数组在 store 层。
      const loaded = /** @type {any} */ (service).docs.read(doc.doc_id)
      assert.ok(loaded !== undefined)
      const joined = loaded.passages.map((passage) => passage.text).join('\n')
      assert.equal(joined.includes('修改中'), false, 'marker must not become a passage')
      assert.equal(joined.includes('收尾服务接管'), false)
      assert.ok(joined.includes('正文第一段。'), 'body must survive')
    } finally {
      service.close()
    }
  })
})

describe('技能存储经过服务层', () => {
  test('listSkills / promoteSkill 走通，晋升会归档旧版', () => {
    const service = makeService()
    try {
      service.createDoc({ title: '占位', body: 'x', path: 'a/占位.md' })
      const store = /** @type {any} */ (service)
      // 通过内部 store 造两条（服务层没有直接写技能的入口，写盘由服务负责）
      const skills = store.skills ?? (store.stats(), undefined)
      const skillStore = service.listSkills().state === 'ok' ? /** @type {any} */ (service).skills : undefined
      assert.ok(skillStore !== undefined)

      const source = { source_origin: 'session', source_path: 'C:/x/s.md' }
      skillStore.write({ layer: '使用', name: 'pnpm-build', body: '旧版', summary: '构建', source })
      skillStore.write({ layer: '暂存', name: 'pnpm-build', body: '新版', summary: '构建', source })

      const promoted = service.promoteSkill({ name: 'pnpm-build' })
      assert.ok(promoted.archived, 'old version must be archived')
      assert.equal(service.readSkill({ layer: '使用', name: 'pnpm-build' }).body.includes('新版'), true)
      const stats = /** @type {any} */ (service.stats())
      const counts = Object.fromEntries(stats.skills.layers.map((entry) => [entry.layer, entry.count]))
      assert.equal(counts['归档'], 1)
    } finally {
      service.close()
    }
  })

  test('未初始化文档根时 promoteSkill 明确拒绝，而不是静默成功', () => {
    const service = makeService()
    try {
      assert.throws(() => service.promoteSkill({ name: 'x' }), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_INVALID_REQUEST')
        return true
      })
    } finally {
      service.close()
    }
  })
})

describe('工具面经过服务层仍然守住边界', () => {
  test('没有配置检索后端时 searchSkills 明确抛错', async () => {
    const service = makeService()
    try {
      await assert.rejects(() => service.searchSkills({ query: 'pnpm' }), /no skill search backend/)
    } finally {
      service.close()
    }
  })

  test('没有配置下载后端时 stageSkillDownload 明确抛错', async () => {
    const service = makeService()
    try {
      service.createDoc({ title: '占位', body: 'x', path: 'a/占位.md' })
      await assert.rejects(
        () => service.stageSkillDownload({ url: 'https://github.com/a/b.md', filename: 'x.md' }),
        /no fetch backend/,
      )
    } finally {
      service.close()
    }
  })

  test('配置了下载后端后，恶意 URL 仍被拒（第二道校验在服务层之后依然生效）', async () => {
    const service = makeService({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'x' }) })
    try {
      service.createDoc({ title: '占位', body: 'x', path: 'a/占位.md' })
      const result = await service.stageSkillDownload({
        url: 'https://evil-github.com/a.md',
        filename: 'x.md',
      })
      assert.equal(result.ok, false)
      assert.match(/** @type {any} */ (result).reason, /allowlist/)
    } finally {
      service.close()
    }
  })

  test('没有授权单的提交被审核拒绝（越权是默认判定）', async () => {
    const service = makeService()
    try {
      const result = await service.reviewChange({ text: '---\ndoc_id: x\nversion: 1\ntitle: t\nsummary: s\n---\n\n正文' })
      assert.equal(result.verdict, 'revert')
      assert.ok(result.violations.some((violation) => violation.code === 'out-of-grant'))
    } finally {
      service.close()
    }
  })
})

describe('.agent.md 索引自动维护', () => {
  test('refreshAgentIndex 写入索引，第二次调用幂等不再更新', () => {
    const service = makeService()
    try {
      service.createDoc({ title: '构建约定', body: 'x', path: 'build/构建约定.md' })
      service.writeAgentInstructions({ body: '# 规则\n\n用 pnpm。' })

      const first = service.refreshAgentIndex()
      assert.equal(first.updated, true)
      assert.equal(first.docs, 1)
      // 裸正文的 `.agent.md` 没有索引锚点，服务层补骨架并如实上报
      assert.equal(first.skeletonAdded, true)

      const file = join(base, 'project', '.level-memory', '.agent.md')
      const text = readFileSync(file, 'utf8')
      assert.equal(text.includes('## 文档索引'), true)
      assert.equal(text.includes('build/构建约定.md'), true)
      assert.equal(text.includes('## 工作区内容介绍') || text.includes('## 内容简介'), true, 'insertion anchor must exist')

      const second = service.refreshAgentIndex()
      assert.equal(second.updated, false, 'idempotent: same docs must not rewrite')
    } finally {
      service.close()
    }
  })
})
describe('生命周期闸门（由前端注入）', () => {
  test('闸门拒绝时，模型服务直接返回 blocked，且不调用 runner', async () => {
    const calls = []
    const llm = { async *stream(request) { calls.push(request); yield { type: 'text-delta', text: 'x' }; yield { type: 'finish' } } }
    const service = makeService({
      llm,
      serviceGate: ({ service: name }) => name !== 'summary',
    })
    try {
      const blocked = await service.summarizeTurnText({ turn: 1, transcript: 'u: 你好' })
      assert.equal(blocked.ok, false)
      assert.equal(blocked.retryOn, 'next-session-run', 'blocked is not a failure; it waits for the next session run')
      assert.equal(calls.length, 0, 'the runner must not be touched when the gate says no')

      // 未被闸门挡下的服务照常执行
      const allowed = await service.curateSkills({ transcript: 'u: 构建用 pnpm' })
      assert.ok(allowed !== undefined)
    } finally {
      service.close()
    }
  })

  test('闸门抛错时降级为"允许"，不阻断一切', async () => {
    const llm = { async *stream() { yield { type: 'text-delta', text: 'x' }; yield { type: 'finish' } } }
    const service = makeService({ llm, serviceGate: () => { throw new Error('gate exploded') } })
    try {
      const result = await service.summarizeTurnText({ turn: 1, transcript: 'u: 你好' })
      assert.equal(result.ok, true, 'a broken gate must degrade to allow, not to block everything')
    } finally {
      service.close()
    }
  })
})
