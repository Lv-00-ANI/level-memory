/**
 * 作用域键的别名化 —— 从 `service.js` 里切出来的一个关注点。
 *
 * ## 为什么值得单独一个模块
 *
 * 它有三样东西天然属于一起，散在 `service.js` 里时读者要跳三个地方才拼得出全貌：
 *
 * | 零件 | 原来在哪 |
 * |---|---|
 * | 懒初始化 + 密钥文件管理 | `#scopeAliaser()`（61 行） |
 * | 每次写入/检索时的替换 | `#aliasScopeKey()` |
 * | 给 `memory_stats` 的读数 | `#scopeKeyDescription()` |
 *
 * 切出来之后它们共享**一份状态**（`scopeAlias.state`），不必再靠 `this.xxx`
 * 三个字段在构造器里对齐。
 *
 * ## 泄露面是什么
 *
 * `workspace` 作用域的 `scope_key` 是工作区绝对路径，会落进 sqlite 与 markdown
 * frontmatter —— **导出记忆库就等于泄露用户的目录结构**。别名化把这个面关掉，
 * 同时保持"同一路径恒得同一别名"（否则同一工作区的记忆会分裂成多个作用域）。
 *
 * ## 密钥丢了会怎样（必须诚实）
 *
 * 记忆不会消失（行还在、正文还在），但用新路径**查不到**它们 —— 表现为
 * "搜索不到"，而不是"数据损坏"。
 *
 * 所以这里**不静默重建**：只有在库里还没有任何记忆时才自动生成；否则生成新
 * 密钥并把这件事记进状态，让 `memory_stats` 能如实说出来。
 *
 * @module service/scope-alias
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

import { createScopeKeyAliaser } from '../contract/scope-key.js'

/** 密钥文件名。 */
export const SCOPE_KEY_FILE = '.scope-key'

/** 密钥的形态：32 字节的十六进制。 */
const KEY_RE = /^[0-9a-f]{64}$/

/**
 * 建一个作用域别名器。
 *
 * @param {object} options
 * @param {string} options.home 数据根。
 * @param {boolean} [options.enabled] `false` 表示用户显式关掉了别名化。
 * @param {() => { records: unknown[] }} options.scan 数已有记忆（用于"新密钥 + 旧记忆"判断）。
 * @param {(kind: string, error: unknown) => void} options.degrade 降级上报。
 * @returns {{ alias: (scope: string, normalizedKey: string) => string, describe: () => Record<string, unknown> }}
 */
export function createScopeAlias(options) {
  const enabled = options.enabled !== false
  const keyPath = `${options.home}/${SCOPE_KEY_FILE}`

  /** @type {{ alias: (scope: string, normalizedKey: string) => string } | null | undefined} */
  let aliaser = enabled ? undefined : null
  /** @type {Record<string, unknown> | undefined} */
  let state
  let initialised = false

  /**
   * 数已有记忆。失败当成 0 —— 这个数字只用于判断"要不要报 degraded"，
   * 数不出来时保守地当作没有，避免把一次 IO 抖动说成"你的记忆全成孤儿了"。
   *
   * @returns {number}
   */
  function countExisting() {
    try {
      return options.scan().records.length
    } catch {
      return 0
    }
  }

  /**
   * 惰性初始化。
   *
   * @returns {{ alias: (scope: string, normalizedKey: string) => string } | null}
   */
  function ensure() {
    if (initialised) return aliaser ?? null
    initialised = true

    // 显式关掉：这是用户的选择，不是降级。
    if (aliaser === null) return null

    try {
      let hex = null
      let generated = false
      if (existsSync(keyPath)) {
        hex = readFileSync(keyPath, 'utf8').trim()
        if (!KEY_RE.test(hex)) {
          options.degrade(
            'scope-key',
            new Error('the scope key file is malformed; scope keys fall back to plain paths'),
          )
          aliaser = null
          state = { mode: 'plain', state: 'degraded', reason: 'the scope key file is malformed' }
          return null
        }
      } else {
        hex = randomBytes(32).toString('hex')
        generated = true
        mkdirSync(options.home, { recursive: true })
        // `mode: 0o600` 只在 POSIX 上生效；Windows 上靠目录 ACL。
        writeFileSync(keyPath, hex, { encoding: 'utf8', mode: 0o600 })
      }

      aliaser = createScopeKeyAliaser({ key: Buffer.from(hex, 'hex') })
      const existing = countExisting()

      // 新生成密钥 + 库里已有记忆 = 那些记忆一律处于"孤儿"状态。
      // 这正是必须让用户看见的事，而不是只表现为"搜不到"。
      state = {
        mode: 'alias',
        workspaceOnly: true,
        generated,
        existingMemories: existing,
        ...(generated && existing > 0
          ? {
              state: 'degraded',
              reason:
                'the scope key was (re)generated while memories already exist; those memories stay readable by id but ' +
                'workspace-scoped recall can no longer find them, because their scope keys were derived from a different key',
            }
          : { state: 'ok' }),
      }
      return aliaser
    } catch (error) {
      options.degrade('scope-alias', error)
      aliaser = null
      state = {
        mode: 'plain',
        state: 'degraded',
        reason: 'the scope key could not be prepared; scope keys fall back to plain paths',
      }
      return null
    }
  }

  return {
    /**
     * 把一个规范化后的作用域键换成落盘用的值。
     *
     * @param {string} scope
     * @param {string} normalizedKey
     * @returns {string}
     */
    alias(scope, normalizedKey) {
      const instance = ensure()
      if (instance === null) return normalizedKey
      return instance.alias(scope, normalizedKey)
    },

    /**
     * 给 `memory_stats` 的读数。**会触发**惰性初始化。
     *
     * 为什么故意在这里触发：`memory_stats` 是用户唯一能看见这件事的地方。
     * 如果它只读缓存，那么"密钥是新生成的"要等到第一次写入才暴露 ——
     * 而那时用户已经在困惑"为什么搜不到旧记忆"了。
     *
     * @returns {Record<string, unknown>}
     */
    describe() {
      ensure()
      if (state !== undefined) return state
      if (aliaser === null) {
        return { mode: 'plain', state: 'ok', reason: 'aliasing disabled by configuration' }
      }
      return { mode: 'alias', state: 'unknown' }
    },
  }
}
