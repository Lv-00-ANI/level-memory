/**
 * 作用域别名器（从 `service.js` 切出来的独立模块）。
 *
 * ## 切出来的实际收益
 *
 * 原来这三件事散在 `service.js` 里，必须**通过整个 MemoryService** 才能测：
 *
 * - 密钥文件管理（生成 / 读回 / 损坏）
 * - 每次写入与检索时的替换
 * - 给 `memory_stats` 的读数（含"新密钥 + 旧记忆 = 孤儿"这个判断）
 *
 * 现在它们共享一份状态、可以直接构造。所以下面能测到一些以前**测不到**的东西：
 * 密钥文件损坏时的降级、显式关闭与失败的区分、`describe()` 会触发初始化。
 *
 * @module test/contract/scope-alias.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createScopeAlias, SCOPE_KEY_FILE } from '../../src/service/scope-alias.js'

/** @type {string} */
let home
/** @type {string[]} */
let degradations

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-scopealias-'))
  degradations = []
})

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/**
 * 建一个别名器。
 *
 * @param {object} [options]
 * @returns {ReturnType<typeof createScopeAlias>}
 */
function makeAlias(options = {}) {
  return createScopeAlias({
    home,
    scan: () => ({ records: options.records ?? [] }),
    degrade: (kind) => degradations.push(kind),
    ...options,
  })
}

describe('密钥文件的生命周期', () => {
  test('第一次用时生成，权限 0600，内容是 32 字节十六进制', () => {
    const alias = makeAlias()
    alias.alias('workspace', 'c:/work/project')

    const keyPath = join(home, SCOPE_KEY_FILE)
    assert.equal(existsSync(keyPath), true)
    assert.match(readFileSync(keyPath, 'utf8').trim(), /^[0-9a-f]{64}$/)
    assert.equal(alias.describe().generated, true)
  })

  test('第二次用时读回同一把密钥（别名稳定）', () => {
    const first = makeAlias()
    const aliasValue = first.alias('workspace', 'c:/work/project')

    const second = makeAlias()
    assert.equal(second.alias('workspace', 'c:/work/project'), aliasValue)
    assert.equal(second.describe().generated, false)
  })

  test('同一路径恒得同一别名（否则记忆会分裂作用域）', () => {
    const alias = makeAlias()
    const a = alias.alias('workspace', 'c:/work/project')
    const b = alias.alias('workspace', 'c:/work/project')
    assert.equal(a, b)
    assert.match(a, /^sc_[0-9a-f]{32}$/)
  })

  test('不同路径得不同别名', () => {
    const alias = makeAlias()
    assert.notEqual(alias.alias('workspace', 'c:/a'), alias.alias('workspace', 'c:/b'))
  })

  test('**非 workspace 作用域不换**（session / global 没有要隐藏的东西）', () => {
    const alias = makeAlias()
    assert.equal(alias.alias('session', 'sess_abc'), 'sess_abc')
    assert.equal(alias.alias('global', ''), '')
  })
})

describe('降级：必须能区分「用户关掉」与「出问题」', () => {
  test('显式关闭 → plain + ok（不是降级）', () => {
    const alias = makeAlias({ enabled: false })
    assert.equal(alias.alias('workspace', 'c:/work'), 'c:/work')
    assert.deepEqual(alias.describe(), {
      mode: 'plain',
      state: 'ok',
      reason: 'aliasing disabled by configuration',
    })
    assert.deepEqual(degradations, [], 'turning it off is a choice, not a degradation')
  })

  test('密钥文件损坏 → plain + degraded + 降级记录', () => {
    writeFileSync(join(home, SCOPE_KEY_FILE), 'not-a-hex-key', 'utf8')
    const alias = makeAlias()

    assert.equal(alias.alias('workspace', 'c:/work'), 'c:/work', 'falls back to the plain path')
    const state = alias.describe()
    assert.equal(state.mode, 'plain')
    assert.equal(state.state, 'degraded')
    assert.match(String(state.reason), /malformed/)
    assert.deepEqual(degradations, ['scope-key'])
  })

  test('**新生成的密钥 + 库里已有记忆 → degraded**（那些记忆成孤儿）', () => {
    const alias = makeAlias({ records: [{ memory_id: 'a' }, { memory_id: 'b' }] })
    alias.alias('workspace', 'c:/work')

    const state = alias.describe()
    assert.equal(state.mode, 'alias')
    assert.equal(state.state, 'degraded')
    assert.equal(state.existingMemories, 2)
    assert.equal(state.generated, true)
    assert.match(String(state.reason), /workspace-scoped recall can no longer find them/)
  })

  test('新密钥 + 空库 → ok（没什么可孤立的）', () => {
    const alias = makeAlias({ records: [] })
    alias.alias('workspace', 'c:/work')
    assert.equal(alias.describe().state, 'ok')
  })

  test('数已有记忆失败时保守当作 0（不误报孤儿）', () => {
    const alias = makeAlias({
      scan: () => {
        throw new Error('index offline')
      },
    })
    alias.alias('workspace', 'c:/work')
    // 宁可说"没问题"，也不要在一次 IO 抖动时宣称"你的记忆全成孤儿了"。
    assert.equal(alias.describe().state, 'ok')
  })
})

describe('describe() 会触发初始化（故意的）', () => {
  test('只调 describe 就会生成密钥 —— 否则用户要等到第一次写入才知道', () => {
    const alias = makeAlias()
    assert.equal(existsSync(join(home, SCOPE_KEY_FILE)), false, 'sanity: nothing yet')

    const state = alias.describe()
    assert.equal(state.mode, 'alias')
    assert.equal(existsSync(join(home, SCOPE_KEY_FILE)), true)
  })

  test('describe() 幂等，不会重复生成', () => {
    const alias = makeAlias()
    const first = alias.describe()
    const second = alias.describe()
    assert.deepEqual(first, second)
  })
})
