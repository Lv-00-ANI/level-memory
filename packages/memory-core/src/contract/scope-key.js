/**
 * 作用域键的不可逆别名。
 *
 * ## 问题
 *
 * `workspace` 作用域的 `scope_key` 是**工作区绝对路径**，规范化后仍然可读
 * （`c:/users/alice/projects/secret`）。它会落进两个地方：
 *
 * - sqlite 的 `memory.scope_key` 列
 * - markdown 文档的 frontmatter（那是"存储真相"）
 *
 * 于是**导出记忆库、分享一个 $DSH_HOME、贴一段 frontmatter 都会泄露用户的
 * 目录结构**。路径本身就常含敏感信息（客户名、项目代号、用户名）。
 *
 * ## 解法：HMAC 派生别名
 *
 * ```
 * alias = 'sc_' + HMAC-SHA256(key, 'dsh-scope-v1\0' + normalizedKey).slice(0, 32)
 * ```
 *
 * - **不可逆**：拿不到 key 就无法反推路径
 * - **稳定**：同一个 key + 同一个路径恒得同一个别名（否则记忆会分裂作用域）
 * - **前缀可辨**：`sc_` 让人一眼看出"这是别名，不是路径"
 *
 * ## 为什么用 HMAC 而不是裸哈希
 *
 * 路径的取值空间很小（用户名、常见目录名都能猜）。裸 SHA-256 可以被字典
 * 反查。HMAC 需要 key，而 key **不随记忆库导出** —— 所以导出的库对外人
 * 是不可读的，对持有 key 的本机是可读的。
 *
 * ## 代价（必须写清）
 *
 * **key 丢了，旧别名就再也对不上。** 那些记忆不会消失（行还在、正文还在），
 * 但用新路径查不到它们 —— 表现为"搜索不到"，而不是"数据损坏"。
 *
 * 所以本模块**只管算法**，key 的生成、保存、丢失检测都在调用方（service.js），
 * 那边必须把"key 是新生成的"这件事如实报给用户，而不是静默重建。
 *
 * @module contract/scope-key
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

/** 别名前缀。 */
export const SCOPE_ALIAS_PREFIX = 'sc_'

/** 领域分隔串 —— 防止同一个 key 在别的用途上产出相同输出。 */
const DOMAIN = 'dsh-scope-v1\0'

/** 别名里十六进制部分的长度（32 hex = 128 bit，碰撞概率可忽略）。 */
const ALIAS_HEX_LENGTH = 32

/**
 * 规范化后的键 → 别名。
 *
 * @param {Buffer | string} key HMAC 密钥（建议 32 字节随机）。
 * @param {string} normalizedKey 已经过 `normalizeScopeKey` 的键。
 * @returns {string} 形如 `sc_0123456789abcdef0123456789abcdef`。
 */
export function scopeKeyAlias(key, normalizedKey) {
  const payload = `${DOMAIN}${String(normalizedKey ?? '')}`
  const digest = createHmac('sha256', key).update(payload, 'utf8').digest('hex')
  return `${SCOPE_ALIAS_PREFIX}${digest.slice(0, ALIAS_HEX_LENGTH)}`
}

/**
 * 判断一个值是否已经是别名。
 *
 * 用途：**幂等**。如果调用方传进来的本来就是别名（例如桥接层重放、
 * 或用户手工填了一个别名），不要再哈希一次 —— 那会让同一份工作区
 * 在不同调用路径下得到不同键。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isScopeKeyAlias(value) {
  if (typeof value !== 'string') return false
  if (!value.startsWith(SCOPE_ALIAS_PREFIX)) return false
  const hex = value.slice(SCOPE_ALIAS_PREFIX.length)
  return hex.length === ALIAS_HEX_LENGTH && /^[0-9a-f]+$/.test(hex)
}

/**
 * 造一个别名器。
 *
 * @param {object} options
 * @param {Buffer | string} options.key HMAC 密钥。
 * @param {boolean} [options.onlyWorkspace] 是否只对 `workspace` 生效（默认 `true`）。
 *   `session` 的键是会话 id，本来就不含路径，别名化只会让排障更难。
 * @returns {{
 *   alias: (scope: string, normalizedKey: string) => string,
 *   active: boolean,
 * }}
 */
export function createScopeKeyAliaser(options) {
  const key = options.key
  const onlyWorkspace = options.onlyWorkspace ?? true

  return {
    active: true,
    alias(scope, normalizedKey) {
      if (onlyWorkspace && scope !== 'workspace') return normalizedKey
      // 已经是别名就原样返回（幂等）。
      if (isScopeKeyAlias(normalizedKey)) return normalizedKey
      // 空键（global 作用域）不需要别名。
      if (normalizedKey.length === 0) return normalizedKey
      return scopeKeyAlias(key, normalizedKey)
    },
  }
}

/**
 * 两个别名的常量时间比较。
 *
 * 用途：`memory_stats` 与排障里比对"这个别名是不是我们自己算出来的"。
 * 用 `timingSafeEqual` 而不是 `===`，是因为这类比较将来可能被用到
 * 涉及密钥校验的地方 —— 现在就养成习惯，比将来改更便宜。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameScopeAlias(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8')
  const right = Buffer.from(String(b ?? ''), 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}
