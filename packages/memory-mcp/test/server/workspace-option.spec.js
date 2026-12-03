/**
 * MCP 侧的 `--workspace` 接线（设计 §7）。
 *
 * ## 为什么 MCP 需要这个开关
 *
 * MCP 协议没有"会话"，自然也拿不到工作区。给一个显式参数是为了让
 * **跨机/多客户端**的用法也能把文档放进项目：
 *
 * ```
 * level-memory-mcp --workspace /path/to/project
 * ```
 *
 * 不给就回退 `<home>/docs` —— 那是**正常**情形，不是错误，所以两条路都要通。
 *
 * ## 测什么
 *
 * 只测"参数真的传到了 MemoryService 的 docsRoot 决策"，不重复测 core 的
 * 解析逻辑（那在 `memory-core/test/contract/docs-workspace.spec.js` 里有 25 条）。
 *
 * @module test/server/workspace-option.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../../src/core-module.js'
import { createMcpService } from '../../src/server/index.js'

const core = await resolveCoreModule()
if ('error' in core) throw new Error(`memory-core unavailable: ${core.error}`)

/**
 * 建一个 MCP 服务，返回它的 core 实例（用来读 docsRoot 决策）。
 *
 * @param {object} [options]
 * @returns {{ app: any, base: string, cleanup: () => void }}
 */
function setup(options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'dsh-mcp-ws-'))
  const home = join(base, 'home')
  const workspace = join(base, 'project')
  mkdirSync(workspace, { recursive: true })
  const app = createMcpService({
    CoreModule: core.module,
    home,
    ...(options.workspace === true ? { workspace } : {}),
    now: () => '2026-10-28T00:00:00.000Z',
  })
  return {
    app,
    base,
    workspace,
    cleanup() {
      try {
        app.close()
      } catch {
        // ignore
      }
      try {
        rmSync(base, { recursive: true, force: true })
      } catch {
        // Windows 上偶发句柄未释放。
      }
    },
  }
}

describe('MCP：`--workspace` 决定文档落在哪', () => {
  test('给了 workspace → 文档根是 `<workspace>/.level-memory`', () => {
    const context = setup({ workspace: true })
    try {
      // createMcpService 把 core 实例挂在 `service` 上。
      const stats = context.app.service.stats()
      assert.equal(stats.docsRoot.source, 'workspace')
      assert.match(stats.docsRoot.root, new RegExp(`\\.level-memory$`))
    } finally {
      context.cleanup()
    }
  })

  test('不给 workspace → 回退 `home/docs`，且 source 如实标注', () => {
    const context = setup()
    try {
      const stats = context.app.service.stats()
      assert.equal(stats.docsRoot.source, 'home-fallback')
      assert.match(stats.docsRoot.root, /docs$/)
    } finally {
      context.cleanup()
    }
  })

  test('两条路径都不崩（回退不是错误）', () => {
    for (const workspace of [true, false]) {
      const context = setup({ workspace })
      try {
        assert.ok(context.app.server !== undefined)
        assert.equal(context.app.service.stats().storage.state, 'ok')
      } finally {
        context.cleanup()
      }
    }
  })
})