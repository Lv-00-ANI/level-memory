/**
 * 作用域键的不可逆别名（P1-6）。
 *
 * ## 要钉住什么
 *
 * 1. **别名不可逆**：输出里不含原路径的任何片段
 * 2. **稳定**：同一 key + 同一键恒得同一别名（否则记忆会分裂作用域）
 * 3. **幂等**：已经是别名的值不再哈希（避免同一工作区在不同调用路径下分叉）
 * 4. **只作用于 workspace**：session 的键是会话 id，别名化只会让排障更难
 * 5. **落盘不含明文路径**：这是整个改动的全部理由，必须直接验证
 *
 * 第 5 条是"承诺兑现"测试：前面四条都在测算法，第 5 条在测**它真的生效了**。
 *
 * @module test/contract/scope-key.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  SCOPE_ALIAS_PREFIX,
  createScopeKeyAliaser,
  isScopeKeyAlias,
  sameScopeAlias,
  scopeKeyAlias,
} from '../../src/contract/scope-key.js'
import { MemoryService } from '../../src/service.js'

const KEY = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex')

describe('scopeKeyAlias：形状与不可逆', () => {
  test('以 sc_ 开头且是 32 位十六进制', () => {
    const alias = scopeKeyAlias(KEY, '/users/alice/proj')
    assert.match(alias, /^sc_[0-9a-f]{32}$/)
    assert.equal(isScopeKeyAlias(alias), true)
  })

  test('输出里不含原路径的任何片段', () => {
    const path = '/users/alice/secret-client/proj'
    const alias = scopeKeyAlias(KEY, path)
    for (const fragment of ['alice', 'secret', 'client', 'users', 'proj', '/']) {
      assert.equal(alias.includes(fragment), false, `alias must not leak "${fragment}"`)
    }
  })

  test('同一 key + 同一路径 → 同一别名（稳定）', () => {
    assert.equal(scopeKeyAlias(KEY, '/p'), scopeKeyAlias(KEY, '/p'))
  })

  test('不同路径 → 不同别名', () => {
    assert.notEqual(scopeKeyAlias(KEY, '/alpha'), scopeKeyAlias(KEY, '/beta'))
  })

  test('不同 key → 同一路径得到不同别名（密钥真的参与运算）', () => {
    const other = Buffer.from('ff'.repeat(32), 'hex')
    assert.notEqual(scopeKeyAlias(KEY, '/p'), scopeKeyAlias(other, '/p'))
  })

  test('isScopeKeyAlias 对非别名返回 false', () => {
    for (const value of ['/users/alice', 'sc_', 'sc_zzzz', '', null, undefined, 42]) {
      assert.equal(isScopeKeyAlias(value), false, `should reject ${String(value)}`)
    }
  })

  test('sameScopeAlias 常量时间比较', () => {
    const a = scopeKeyAlias(KEY, '/p')
    assert.equal(sameScopeAlias(a, a), true)
    assert.equal(sameScopeAlias(a, scopeKeyAlias(KEY, '/q')), false)
    assert.equal(sameScopeAlias(a, 'short'), false)
    assert.equal(sameScopeAlias(undefined, undefined), true)
  })

  test('前缀常数与实现一致', () => {
    assert.equal(SCOPE_ALIAS_PREFIX, 'sc_')
    assert.equal(scopeKeyAlias(KEY, '/p').startsWith(SCOPE_ALIAS_PREFIX), true)
  })
})

describe('createScopeKeyAliaser：只作用于 workspace', () => {
  const aliaser = createScopeKeyAliaser({ key: KEY })

  test('workspace 被别名化', () => {
    const alias = aliaser.alias('workspace', 'c:/users/alice/proj')
    assert.equal(isScopeKeyAlias(alias), true)
  })

  test('session 原样返回（会话 id 不含路径）', () => {
    assert.equal(aliaser.alias('session', 'Session-ABC'), 'Session-ABC')
  })

  test('global 的空键原样返回', () => {
    assert.equal(aliaser.alias('global', ''), '')
  })

  test('**幂等**：已经是别名就不再哈希', () => {
    const once = aliaser.alias('workspace', 'c:/users/alice/proj')
    const twice = aliaser.alias('workspace', once)
    assert.equal(twice, once, 're-aliasing an alias would split the same workspace into two scopes')
  })

  test('onlyWorkspace=false 时 session 也被别名化', () => {
    const aggressive = createScopeKeyAliaser({ key: KEY, onlyWorkspace: false })
    assert.equal(isScopeKeyAlias(aggressive.alias('session', 'sess-1')), true)
  })
})

// ══════════════════════════════════════════════════════════════════
// 端到端：落盘真的不含明文路径
// ══════════════════════════════════════════════════════════════════

describe('端到端：明文工作区路径不出现在落盘文件里', () => {
  /** @type {string} */
  let home
  /** @type {MemoryService} */
  let service

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-scope-alias-'))
    service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
  })

  afterEach(() => {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // Windows 上句柄可能还没释放。
    }
  })

  /** 递归收集文件。 */
  function collectFiles(dir) {
    /** @type {string[]} */
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...collectFiles(full))
      else out.push(full)
    }
    return out
  }

  test('markdown 与 sqlite 里都没有明文路径', () => {
    const raw = 'C:\\Users\\alice\\secret-client\\proj'
    service.write({ body: '工作区记忆：构建用 pnpm', kind: 'fact', scope: 'workspace', scope_key: raw })

    // 列出落盘内容（sqlite 的二进制也扫 —— 明文若在，一定会出现）。
    const haystack = collectFiles(home)
      .filter((file) => !file.endsWith('.scope-key'))
      .map((file) => readFileSync(file, 'latin1'))
      .join('\n')

    for (const fragment of ['secret-client', 'alice', 'alice\\secret']) {
      assert.equal(
        haystack.includes(fragment),
        false,
        `the stored bytes must not contain "${fragment}" — that is the whole point of aliasing`,
      )
    }
  })

  test('别名化之后仍然查得到（不破坏功能）', () => {
    const raw = 'C:\\Users\\alice\\proj'
    const written = service.write({ body: '工作区记忆：一律 pnpm', kind: 'fact', scope: 'workspace', scope_key: raw })

    const hits = service.recall({
      query: '工作区记忆',
      scopes: [{ scope: 'workspace', scope_key: raw }],
      k: 10,
    })
    assert.ok(
      hits.candidates.some((candidate) => candidate.memory_id === written.memory_id),
      'aliasing must be invisible to callers — the same path still finds the memory',
    )
  })

  test('session 作用域的键不被别名化（仍是会话 id）', () => {
    service.write({ body: '会话记忆', kind: 'fact', scope: 'session', scope_key: 'sess-visible-id' })
    const haystack = collectFiles(home)
      .filter((file) => file.endsWith('.md'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    assert.ok(haystack.includes('sess-visible-id'), 'session keys stay readable for troubleshooting')
  })

  test('密钥文件被创建，且权限尽力收紧', () => {
    service.stats()
    const keyPath = join(home, '.scope-key')
    assert.ok(existsSync(keyPath), 'the scope key must be created')
    const content = readFileSync(keyPath, 'utf8').trim()
    assert.match(content, /^[0-9a-f]{64}$/, 'key must be 32 bytes of hex')
    // POSIX 上检查 0600；Windows 的 mode 语义不同，跳过。
    if (process.platform !== 'win32') {
      const mode = statSync(keyPath).mode & 0o777
      assert.equal(mode, 0o600, `key file should be 0600, got ${mode.toString(8)}`)
    }
  })

  test('memory_stats 报告别名状态', () => {
    const stats = service.stats()
    assert.ok('scopeKey' in stats, 'memory_stats must report the scope-key mode')
    const scopeKey = /** @type {any} */ (stats.scopeKey)
    assert.equal(scopeKey.mode, 'alias')
    assert.equal(scopeKey.workspaceOnly, true)
    assert.equal(typeof scopeKey.generated, 'boolean')
  })

  test('密钥丢失 + 库里已有记忆 → 报 degraded，而不是静默重建', () => {
    const raw = '/home/alice/proj'
    service.write({ body: '工作区记忆', kind: 'fact', scope: 'workspace', scope_key: raw })
    const firstStats = /** @type {any} */ (service.stats().scopeKey)
    assert.equal(firstStats.state, 'ok')

    // 模拟密钥丢失：删掉它，然后用**新的** service 实例（等价于重启）。
    rmSync(join(home, '.scope-key'), { force: true })
    const restarted = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    const secondStats = /** @type {any} */ (restarted.stats().scopeKey)

    assert.equal(secondStats.generated, true)
    assert.equal(secondStats.state, 'degraded', 'silently regenerating would hide why old memories became unreachable')
    assert.match(secondStats.reason, /no longer find them/)
    assert.ok(secondStats.existingMemories > 0, 'must report how many memories are now orphaned')
  })

  test('scopeKeyAlias: false 时退回明文（配置开关有效）', () => {
    const plain = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z', scopeKeyAlias: false })
    plain.write({ body: '明文模式记忆', kind: 'fact', scope: 'workspace', scope_key: '/home/alice/proj' })
    const haystack = collectFiles(home)
      .filter((file) => file.endsWith('.md'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    assert.ok(haystack.includes('/home/alice/proj'), 'plain mode keeps the path readable by design')
    assert.equal(/** @type {any} */ (plain.stats().scopeKey).mode, 'plain')
  })
})
