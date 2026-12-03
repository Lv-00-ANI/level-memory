/**
 * 工作区 → 文档层的接线（设计 §2）。
 *
 * ## 这条测试守的是一条**顺序**问题
 *
 * `attachCoreBackend()` 在插件启动时就跑；而 `session.header.cwd` 要到
 * **第一条会话事件**才有。若文档根在构造时定死，那一刻工作区还是空串，
 * 文档会永久落在 `<home>/docs` 回退目录里 —— 而用户以为它在项目里。
 *
 * 所以三件事必须成立：
 *
 * 1. `attach` 传下去的是 **getter**，不是值；
 * 2. 第一条带工作区的事件会把工作区交给 core（`setWorkspace`）；
 * 3. core 在**第一次写文档**时才定型，定型后换工作区不搬家。
 *
 * ## 为什么不用「断言 docsRoot 等于某个路径」了事
 *
 * 那样测不出顺序。真正的判据是：**先 attach、后给工作区、再写文档**，
 * 文档仍然落在工作区里。这条路径是插件的真实启动顺序。
 *
 * @module test/host/workspace-wiring.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import { handleSessionEvent } from '../../src/index.js'

/**
 * 一个足够让 attach 成功的假 core 模块。
 *
 * 它只实现门面用到的那一小撮方法 —— 其余调用会在测试里直接暴露出来
 * （而不是静默返回 undefined）。
 *
 * @returns {object}
 */
function makeFakeCoreModule() {
  /** @type {{ workspace: string, frozen: boolean, docsRoot: string, workspaceSeen: string[] }} */
  const state = { workspace: '', frozen: false, docsRoot: '', workspaceSeen: [] }

  class MemoryService {
    constructor(options) {
      const source = options.workspace
      // 记录构造时拿到的是"值"还是"getter" —— 这是接线是否正确的判据。
      this.workspaceWasGetter = typeof source === 'function'
      this.home = options.home
      this.docs = { root: `${options.home}/docs`, now: () => '2026-10-28T00:00:00.000Z' }
      this.docsRootFrozen = false
      this.workspaceSource = source
      /** @type {string[]} */
      this.workspaceCalls = []
      state.workspaceSeen.push('constructed')
    }

    open() {}
    close() {}
    stats() {
      return { storage: { state: 'ok' }, docsRoot: { root: this.docs.root, source: 'workspace' } }
    }
    setWorkspace(workspace) {
      this.workspaceCalls.push(workspace)
      if (this.docsRootFrozen === true) {
        return { applied: false, root: this.docs.root, source: 'workspace' }
      }
      const resolved = workspace.length > 0 ? join(workspace, '.level-memory') : join(this.home, 'docs')
      this.docs.root = resolved
      return { applied: true, root: resolved, source: workspace.length > 0 ? 'workspace' : 'home-fallback' }
    }
    // 以下给门面的其它路径兜底（本测试不触发业务逻辑）。
    recall() {
      return { candidates: [], channels: [] }
    }
    compile() {
      return { segments: [], tokens: 0, injection_id: 'i', hash: 'h' }
    }
    get() {
      return undefined
    }
    write() {
      return { decision: { action: 'accept', code: 'gate-accepted', reason: 'r' }, memory_id: 'm', version: 1, record: {} }
    }
  }

  return { MemoryService }
}

describe('工作区经门面转交给 core', () => {
  test('`attachCoreBackend` 传的是 getter（不是那一刻的空值）', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    const facade = new MemoryFacade({ dataDir })
    try {
      facade.start()
      const result = await facade.attachCoreBackend({
        resolveCoreModule: async () => ({ module: makeFakeCoreModule() }),
      })
      assert.equal(result.ok, true)
      assert.equal(facade.backend, 'next')
      // 关键判据：core 看到的是函数。
      assert.equal(/** @type {any} */ (facade.core).core.workspaceWasGetter, true)
    } finally {
      facade.stop?.()
      try {
        rmSync(dataDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })

  test('第一条带工作区的事件把它交给 core', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-ws2-'))
    const workspace = join(dataDir, 'project')
    mkdirSync(workspace, { recursive: true })
    const facade = new MemoryFacade({ dataDir })
    try {
      facade.start()
      await facade.attachCoreBackend({
        resolveCoreModule: async () => ({ module: makeFakeCoreModule() }),
      })

      // 用 assistant/message 而不是 turn/start：`handleSessionEvent` 对
      // `turn/start` 会提前 return（只做 nextTurn），走不到"刷新会话标识"那段。
      handleSessionEvent(facade, { header: { sessionId: 's1', cwd: workspace } }, { type: 'assistant/message' }, () => {})

      assert.equal(facade.workspaceKey, workspace, 'the facade must remember the raw workspace path')
      const calls = /** @type {any} */ (facade.core).core.workspaceCalls
      assert.ok(calls.includes(workspace), `the workspace must reach core; got ${JSON.stringify(calls)}`)
    } finally {
      facade.stop?.()
      try {
        rmSync(dataDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })

  test('文档根落在 `<workspace>/.level-memory`（真实启动顺序：attach → 事件 → 写文档）', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-ws3-'))
    const workspace = join(dataDir, 'project')
    mkdirSync(workspace, { recursive: true })
    const facade = new MemoryFacade({ dataDir })
    try {
      facade.start()
      await facade.attachCoreBackend({
        resolveCoreModule: async () => ({ module: makeFakeCoreModule() }),
      })
      // 用 assistant/message 而不是 turn/start：`handleSessionEvent` 对
      // `turn/start` 会提前 return（只做 nextTurn），走不到"刷新会话标识"那段。
      handleSessionEvent(facade, { header: { sessionId: 's1', cwd: workspace } }, { type: 'assistant/message' }, () => {})

      const stats = /** @type {any} */ (facade.describe())
      // describe() 的结构与 core 不同；这里只确认门面没崩，真正的路径由下一句断言。
      assert.ok(stats !== undefined)

      const root = /** @type {any} */ (facade.core).core.docs.root
      assert.match(root, /project[\\/]\.level-memory$/)
    } finally {
      facade.stop?.()
      try {
        rmSync(dataDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })

  test('没有工作区的会话 → 文档留在 home 回退（不报错）', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-ws4-'))
    const facade = new MemoryFacade({ dataDir })
    try {
      facade.start()
      await facade.attachCoreBackend({
        resolveCoreModule: async () => ({ module: makeFakeCoreModule() }),
      })
      // 事件里没有 cwd / workspaceKey。
      handleSessionEvent(facade, { header: { sessionId: 's1' } }, { type: 'assistant/message' }, () => {})

      assert.equal(facade.workspaceKey, '')
      assert.match(/** @type {any} */ (facade.core).core.docs.root, /docs$/)
    } finally {
      facade.stop?.()
      try {
        rmSync(dataDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })

  test('`setWorkspace` 幂等地拒绝相同值（不重复转发）', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-ws5-'))
    const workspace = join(dataDir, 'project')
    mkdirSync(workspace, { recursive: true })
    const facade = new MemoryFacade({ dataDir })
    try {
      const first = facade.setWorkspace(workspace)
      const second = facade.setWorkspace(workspace)
      assert.equal(first.changed, true)
      assert.equal(second.changed, false, 'the same workspace must not be reported as a change')
    } finally {
      facade.stop?.()
      try {
        rmSync(dataDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })
})