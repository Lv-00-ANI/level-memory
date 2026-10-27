/**
 * 作用域的规范化必须在**读写两侧**都发生。
 *
 * ## 这是一个真实缺陷的回归测试
 *
 * `normalizeWriteRequest` 会把 `scope_key` 规范化（Windows 上反斜杠转正斜杠、
 * 统一小写、去掉末尾斜杠），而 `recall()` 原来**原样透传**。
 *
 * 后果：同一份工作区，写进去是一个键、查出来是另一个键 ——
 * **记忆静默不可见**，两边都不报错。
 *
 * 触发条件很具体：Windows 上 `session.header.cwd` 是
 * `C:\Users\alice\proj`，写路径把它变成 `c:/users/alice/proj`，
 * 查询仍用原始串 → 查不到。
 *
 * 这是本项目最怕的失效形态：不崩、不报警、只是查不到。
 *
 * ## 三条断言
 *
 * 1. 用**原始**路径查得到（大小写 / 斜杠 / 末尾斜杠都不影响）
 * 2. 规范化后的键在库里只出现一份（不会分裂成两个作用域）
 * 3. `session` 作用域不受影响（它只 trim，不做大小写变换）
 *
 * @module test/contract/scope-normalization.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-scope-norm-'))
  service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
})

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 写一条 workspace 作用域的记忆。
 *
 * @param {string} scopeKey
 * @param {string} body
 * @returns {string} memory_id
 */
function writeWorkspace(scopeKey, body) {
  const result = service.write({ body, kind: 'fact', scope: 'workspace', scope_key: scopeKey })
  return result.memory_id
}

/**
 * 用给定的 scope_key 查一次。
 *
 * @param {string} scopeKey
 * @returns {Set<string>} 命中的 memory_id
 */
function recallWorkspace(scopeKey) {
  const result = service.recall({
    query: '记忆',
    scopes: [{ scope: 'workspace', scope_key: scopeKey }],
    k: 20,
  })
  return new Set(result.candidates.map((candidate) => candidate.memory_id))
}

describe('workspace 作用域：读写两侧必须用同一个规范化后的键', () => {
  test('**用原始 Windows 路径查得到**（缺陷回归）', () => {
    const raw = 'C:\\Users\\alice\\proj'
    const memoryId = writeWorkspace(raw, 'Windows 路径下的记忆')

    // 写的时候规范化成 c:/users/alice/proj。
    // 查询用原始串 —— 修复前这里查不到。
    assert.ok(
      recallWorkspace(raw).has(memoryId),
      'recall must normalize the scope key exactly like write does, or the memory is silently invisible',
    )
  })

  test('大小写不同也查得到', () => {
    const memoryId = writeWorkspace('C:\\Work\\Project', '大小写记忆')
    assert.ok(recallWorkspace('c:/work/project').has(memoryId))
    assert.ok(recallWorkspace('C:\\WORK\\PROJECT').has(memoryId))
  })

  test('斜杠方向不同也查得到', () => {
    const memoryId = writeWorkspace('C:\\Work\\Project', '斜杠记忆')
    assert.ok(recallWorkspace('C:/Work/Project').has(memoryId))
    assert.ok(recallWorkspace('C:\\Work\\Project').has(memoryId))
  })

  test('末尾斜杠不同也查得到', () => {
    const memoryId = writeWorkspace('/proj/', '末尾斜杠记忆')
    assert.ok(recallWorkspace('/proj').has(memoryId))
    assert.ok(recallWorkspace('/proj/').has(memoryId))
  })

  test('不同工作区的记忆不会互相串（规范化不能把两个作用域合掉）', () => {
    const a = writeWorkspace('/alpha', 'alpha 的记忆')
    const b = writeWorkspace('/beta', 'beta 的记忆')

    const fromAlpha = recallWorkspace('/alpha')
    assert.ok(fromAlpha.has(a))
    assert.ok(!fromAlpha.has(b), '查 /alpha 不该看到 /beta 的记忆')

    const fromBeta = recallWorkspace('/beta')
    assert.ok(fromBeta.has(b))
    assert.ok(!fromBeta.has(a))
  })

  test('落盘只有一份规范化后的键（不分裂成两个作用域）', () => {
    // 正文都要含查询词「记忆」，否则检索根本不会把它们捞出来。
    writeWorkspace('C:\\Work\\Project', '记忆 第一份')
    writeWorkspace('c:/work/project', '记忆 第二份')
    writeWorkspace('C:\\Work\\Project\\', '记忆 第三份')

    // 三份都该落到同一个 scope_key 上 —— 所以用任意一种写法都该全查到。
    const hits = recallWorkspace('C:\\Work\\Project')
    assert.equal(hits.size, 3, `three spellings of the same workspace must share one scope (got ${hits.size})`)

    // 并且原始大小写串不该出现在任何落盘文件里。
    const leaked = collectFiles(home)
      .filter((file) => file.endsWith('.md'))
      .some((file) => readFileSync(file, 'utf8').includes('C:\\Work\\Project'))
    assert.equal(leaked, false, 'the raw Windows path must not survive in the stored form')
  })
})

describe('session 作用域：只 trim，不做大小写变换', () => {
  test('session 键保持原样（大小写敏感）', () => {
    const result = service.write({
      body: '会话内记忆',
      kind: 'fact',
      scope: 'session',
      scope_key: 'Session-ABC',
    })

    const same = service.recall({
      query: '会话内记忆',
      scopes: [{ scope: 'session', scope_key: 'Session-ABC' }],
      k: 10,
    })
    assert.ok(same.candidates.some((candidate) => candidate.memory_id === result.memory_id))

    const different = service.recall({
      query: '会话内记忆',
      scopes: [{ scope: 'session', scope_key: 'session-abc' }],
      k: 10,
    })
    assert.equal(
      different.candidates.some((candidate) => candidate.memory_id === result.memory_id),
      false,
      'session keys are case-sensitive by design — 规范化不该波及它们',
    )
  })

  test('session 键两端空白被 trim', () => {
    const result = service.write({
      body: '带空白的会话记忆',
      kind: 'fact',
      scope: 'session',
      scope_key: '  sess-1  ',
    })
    const hits = service.recall({
      query: '带空白的会话记忆',
      scopes: [{ scope: 'session', scope_key: 'sess-1' }],
      k: 10,
    })
    assert.ok(hits.candidates.some((candidate) => candidate.memory_id === result.memory_id))
  })
})

/**
 * 递归收集目录下的文件。
 *
 * @param {string} dir
 * @returns {string[]}
 */
function collectFiles(dir) {
  /** @type {string[]} */
  const out = []
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name)
    if (name.isDirectory()) out.push(...collectFiles(full))
    else out.push(full)
  }
  return out
}
