// 端到端验证 MCP 的文档工具：起一个真实的 service，逐个调用 handler。
//
// ## 为什么用 `resolveCoreModule()` 而不是拼路径
//
// 这个脚本早先硬编码了开发机的绝对路径来跨包引 `memory-core`：
//
//   const root = 'file:///C:/Users/xingg/Desktop/%E8%AE%B0.../packages'
//
// 两个问题：
// 1. 换机器就是 `ERR_MODULE_NOT_FOUND`；
// 2. 它**重新实现了** `src/core-module.js` 已经有的解析逻辑
//    （prod 走包名、dev 走相对路径），那是同一语义的第二份实现。
//
// `scripts/smoke.mjs` 一直用的是 `resolveCoreModule()`，这个脚本照它写。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveCoreModule } from '../src/core-module.js'
import { createMcpService } from '../src/server/index.js'

const resolvedCore = await resolveCoreModule()
if ('error' in resolvedCore) {
  console.error('[smoke:docs] cannot resolve memory-core:', resolvedCore.error)
  process.exit(1)
}
const CoreModule = resolvedCore.module

const home = mkdtempSync(join(tmpdir(), 'mcp-docs-'))
const app = createMcpService({ CoreModule, home })
const call = async (name, args) => {
  const tool = app.server.tools.find((t) => t.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  return tool.handler(args)
}

let failures = 0
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) failures++
}

// 1. 工具清单
const names = app.server.tools.map((t) => t.name)
check('文档工具已注册', ['memory_docs', 'memory_doc_append', 'memory_doc_annotate', 'memory_doc_supersede', 'memory_doc_source'].every((n) => names.includes(n)), `${names.length} 个工具`)

// 2. 创建 + 列表 + 读取
const created = await call('memory_docs', { action: 'create', title: '构建约定', body: '## 包管理\n\n构建一律使用 pnpm。' })
check('创建文档', typeof created.doc_id === 'string')
const list = await call('memory_docs', { action: 'list' })
check('列出文档', list.documents.some((d) => d.doc_id === created.doc_id))
const read = await call('memory_docs', { action: 'read', doc_id: created.doc_id })
check('读取文档', read.body.includes('pnpm'))

// 3. append
const appended = await call('memory_doc_append', { doc_id: created.doc_id, text: '版本锁在 pnpm-lock.yaml。', path: ['包管理'], actor: 'test' })
check('append 版本+1', appended.version === 2)
const afterAppend = await call('memory_docs', { action: 'read', doc_id: created.doc_id })
check('append 原文仍在', afterAppend.body.includes('构建一律使用 pnpm。') && afterAppend.body.includes('pnpm-lock.yaml'))

// 4. annotate
await call('memory_doc_annotate', { doc_id: created.doc_id, path: ['包管理'], note: '评审确认过' })
const afterAnnotate = await call('memory_docs', { action: 'read', doc_id: created.doc_id })
check('annotate 原文不动', afterAnnotate.body.includes('构建一律使用 pnpm。'))
check('annotate 注释已加', afterAnnotate.body.includes('评审确认过'))

// 5. supersede
await call('memory_doc_supersede', { doc_id: created.doc_id, path: ['包管理'], replacement: '改用 bun。' })
const afterSuper = await call('memory_docs', { action: 'read', doc_id: created.doc_id })
check('supersede 原文保留', afterSuper.body.includes('构建一律使用 pnpm。'))
check('supersede 有标记', afterSuper.body.includes('已被取代'))
check('supersede 新内容在', afterSuper.body.includes('改用 bun'))

// 6. 删除必须被拒
let rejected = false
try { await call('memory_docs', { action: 'delete', doc_id: created.doc_id }) } catch { rejected = true }
check('delete 被拒', rejected)

// 7. 来源解析
const memory = app.service.write({ body: '包管理：pnpm', kind: 'fact', facets: ['domain:build'], scope: 'global', source_doc: created.doc_id, bypassGate: true }, { turn: 1 })
const source = await call('memory_doc_source', { memory_id: memory.memory_id })
check('来源能解析', typeof source.state === 'string', `state=${source.state}`)
const none = await call('memory_doc_source', { memory_id: 'mem_nonexistent' })
check('无来源返回 none', none.state === 'none')

// 8. 按文档列记忆
const cards = await call('memory_doc_source', { doc_id: created.doc_id })
check('列出索引该文档的记忆', Array.isArray(cards.memories) && cards.memories.length === 1)

app.close()
rmSync(home, { recursive: true, force: true })
console.log('')
console.log(failures === 0 ? '全部通过' : `${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
