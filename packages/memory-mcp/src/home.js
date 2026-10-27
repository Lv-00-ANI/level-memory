/**
 * 数据根解析 —— 与原生插件用**同一个目录**。
 *
 * ## 为什么必须共用
 *
 * 两个前端（原生插件 / MCP 服务）读写的是**同一批记忆**。这是统一设计
 * 的核心：用户在 DSH 里说的"构建用 pnpm"，通过 MCP 连接到 Claude Code 时
 * 也应该能查到。
 *
 * ## 优先级
 *
 * 1. `--home` 参数（显式指定）
 * 2. `MEMORY_HOME` 环境变量
 * 3. `$DSH_HOME/storages/dsh-level-memory`（DSH 环境）
 * 4. `~/.dsh-level-memory`（非 DSH 环境）
 *
 * 第 3 步的目录名**必须**与插件一致（插件里是 `dsh-level-memory`，
 * 旧版是 `dsh-memory`——插件启动时会优先复用旧目录，这里也照做）。
 *
 * @module home
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 新目录名。 */
export const HOME_DIR_NAME = 'dsh-level-memory'

/** 旧目录名（兼容早期版本，优先复用）。 */
export const LEGACY_DIR_NAME = 'dsh-memory'

/**
 * 解析默认数据根。
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function defaultMemoryHome(env = process.env) {
  if (typeof env.MEMORY_HOME === 'string' && env.MEMORY_HOME.length > 0) {
    return env.MEMORY_HOME
  }

  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0
    ? env.DSH_HOME
    : join(env.USERPROFILE ?? env.HOME ?? homedir(), '.dsh')

  const next = join(dshHome, 'storages', HOME_DIR_NAME)
  const legacy = join(dshHome, 'storages', LEGACY_DIR_NAME)

  // 与插件同样的策略：旧目录存在就继续用它，避免"记忆消失"。
  try {
    if (existsSync(legacy) && !existsSync(next)) return legacy
  } catch {
    // 探测失败时用新目录：不该因为一次探测异常就选错。
  }
  return next
}
