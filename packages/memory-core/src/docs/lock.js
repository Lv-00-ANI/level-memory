/**
 * 文件锁 —— 让并发写从"乐观校验"升级成"互斥"。
 *
 * ## 它解决什么
 *
 * `docs/store.js` 原来是**乐观**并发控制：写入前重读版本、不符就抛
 * `VERSION_CONFLICT`。那已经挡住了绝大多数覆盖，但留着一条缝：
 *
 * ```
 *   A: 重读 version → 3
 *   B: 重读 version → 3      ← A 还没 rename
 *   A: 算出 4，rename         ← 成功
 *   B: 算出 4，rename         ← **覆盖了 A 的写**，且版本号相同
 * ```
 *
 * 两个写者拿到同一个 version 时，后写者会**静默覆盖**前写者，而版本校验
 * 看不出问题（它比对的是"盘上的 version 还是 3 吗"，那时确实是 3）。
 *
 * 加上互斥之后，B 会一直等到 A 释放锁，再重读时看到 version 4，
 * 于是正确地抛 `VERSION_CONFLICT`。**窗口被关掉，而不是被缩小。**
 *
 * ## 为什么用"独占创建"而不是更高级的锁
 *
 * `open(path, 'wx')` 是**原子**的：只有一个进程能创建成功，另一个拿到
 * `EEXIST`。这一条就够用了，而且零依赖、跨平台（NTFS 与 POSIX 都保证）。
 *
 * 不用 `flock` / `LockFileEx`：那需要原生模块或 `fs-ext`，违背零依赖。
 * 不用"锁目录"（`mkdir`）：`mkdir` 也原子，但 Windows 上删除目录比删除文件
 * 更容易撞上"被占用"，失败模式更脏。
 *
 * ## 陈旧锁必须能被抢回
 *
 * 持锁进程崩了，锁文件会留下。所以有 `staleMs`：锁文件的时间戳超过它就
 * 视为陈旧，抢回来。
 *
 * 抢回本身有个理论上的竞态（两个进程同时判定陈旧、同时删除、又同时创建），
 * 但 `unlink + wx` 的组合让最终仍只有一个赢家；最坏结果是两个都以为拿到了
 * 锁 —— 那种情况下**版本校验仍然兜底**，不会写出半个文件。
 *
 * 这就是分层的意义：锁负责"不再有静默覆盖"，版本校验负责"万一锁失效也能发现"。
 *
 * @module docs/lock
 */

import { closeSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { ERR, MemoryError } from '../contract/errors.js'

/** 锁文件名。 */
export const LOCK_FILE_NAME = '.write.lock'

/** 默认等锁时长（毫秒）。超时就抛 `LOCKED`。 */
export const DEFAULT_LOCK_TIMEOUT_MS = 2000

/** 默认"陈旧"判定（毫秒）。持锁超过这么久视为进程已崩。 */
export const DEFAULT_LOCK_STALE_MS = 10_000

/** 重试间隔（毫秒）。本地盘上一次 rename 是微秒级，2ms 足够。 */
const RETRY_INTERVAL_MS = 2

/**
 * 同步睡眠。
 *
 * 为什么不用 `await`：`DocStore` 的写入路径是**同步**的（`writeFileSync` +
 * `renameSync`），把锁改成异步会逼所有调用方变异步 —— 那是接口层面的
 * 破坏性改动，为了一个"等 2 毫秒"的收益不值得。
 *
 * `Atomics.wait` 需要一个 `SharedArrayBuffer`，这里用一个紧凑的空转 +
 * `sleepSync` 的常见做法：用 `Atomics.wait` 在零依赖下实现真正的睡眠。
 *
 * @param {number} ms
 */
function sleepSync(ms) {
  if (ms <= 0) return
  const shared = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(shared), 0, 0, ms)
}

/**
 * 锁文件的完整路径。
 *
 * @param {string} root 文档目录。
 * @returns {string}
 */
export function lockPathOf(root) {
  return join(root, LOCK_FILE_NAME)
}

/**
 * 尝试创建锁（不重试）。
 *
 * @param {string} lockPath
 * @returns {boolean} 是否成功拿到。
 */
function tryCreate(lockPath) {
  let fd
  try {
    fd = openSync(lockPath, 'wx')
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'EEXIST') return false
    // 其它错误（权限、只读盘）不该被当成"锁被占" —— 那会把一个环境问题
    // 伪装成并发冲突，排障方向完全错。
    throw new MemoryError(
      ERR.STORAGE_UNAVAILABLE,
      `cannot create the write lock at ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    // 写入持有者信息：不是给机器看的，是给人排障时看的。
    writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`)
  } catch {
    // 写不进去不影响锁本身的有效性。
  } finally {
    closeSync(fd)
  }
  return true
}

/**
 * 判断锁是否陈旧。
 *
 * @param {string} lockPath
 * @param {number} staleMs
 * @returns {boolean}
 */
function isStale(lockPath, staleMs) {
  try {
    const stat = statSync(lockPath)
    return Date.now() - stat.mtimeMs > staleMs
  } catch {
    // 文件已经没了 —— 说明别人刚释放，不算陈旧，让调用方重试创建。
    return false
  }
}

/**
 * 抢一把锁。
 *
 * @param {string} root 文档目录（必须已存在）。
 * @param {object} [options]
 * @param {number} [options.timeoutMs] 等锁上限；超时抛 `LOCKED`。
 * @param {number} [options.staleMs] 多久没释放视为陈旧。
 * @returns {{ release: () => void, stolen: boolean }}
 * @throws {MemoryError} `code` = `ERR.LOCKED`（等锁超时）或 `ERR.STORAGE_UNAVAILABLE`（无法创建）。
 */
export function acquireLock(root, options = {}) {
  const lockPath = lockPathOf(root)
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_LOCK_TIMEOUT_MS
  const staleMs = Number.isFinite(options.staleMs) ? Number(options.staleMs) : DEFAULT_LOCK_STALE_MS
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let stolen = false

  for (;;) {
    if (tryCreate(lockPath)) {
      let released = false
      return {
        stolen,
        release() {
          // 幂等：`finally` 里可能被调用两次（正常路径 + 异常路径）。
          if (released) return
          released = true
          try {
            unlinkSync(lockPath)
          } catch {
            // 已经没了（被判定陈旧后别人抢走）—— 不是错误。
          }
        },
      }
    }

    if (isStale(lockPath, staleMs)) {
      // 抢回陈旧锁。`unlink` 失败也没关系：下一轮 `tryCreate` 会失败，
      // 循环继续，最终要么拿到要么超时。
      try {
        unlinkSync(lockPath)
        stolen = true
      } catch {
        // 别人抢先删了。
      }
      continue
    }

    if (Date.now() >= deadline) {
      throw new MemoryError(
        ERR.LOCKED,
        `could not acquire the document write lock within ${timeoutMs}ms; ` +
          `another writer holds ${lockPath} (remove it manually only if you are sure no writer is running)`,
        { lock_path: lockPath, timeout_ms: timeoutMs },
      )
    }

    sleepSync(RETRY_INTERVAL_MS)
  }
}
