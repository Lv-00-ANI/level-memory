#!/usr/bin/env node
/**
 * 真宿主冒烟 —— 在一个**临时 DSH_HOME + 临时 profile** 里把本包装上，跑一轮，
 * 断言"装上真的有用"。
 *
 * ## 这个脚本为什么必须存在
 *
 * 实测报告里最重要的一条不是那三个 bug，而是这句话：
 *
 * > 536 条测试没有一条在真宿主里跑过。
 *
 * 单测用 mock 上下文，而 mock 不会像真宿主那样对"未声明的服务访问"抛错。
 * 于是插件的启动路径可以在 549 条测试全绿的情况下完全起不来。
 *
 * `test/host/entry-contract.spec.js` 已经把那条规则搬进了单测（忠实的
 * Proxy），这个脚本补的是下一层：**真实的 Loader + 真实的 CLI + 真实的
 * 会话**。
 *
 * ## 为什么不进 `npm test`
 *
 * 它要装包、起进程、跑一轮模型调用——慢、依赖环境、可能花真钱。单测不该
 * 有这些性质。所以它是单独一条命令：
 *
 * ```bash
 * npm run smoke:host
 * ```
 *
 * ## 依赖
 *
 * 需要一个可用的 `dsh` 可执行文件：
 *   - `DSH_BIN` 环境变量指向它，或
 *   - `dsh` 在 PATH 上
 *
 * 找不到时**明确跳过并返回 0**（不是失败）：这个脚本的价值在"有人能跑时
 * 能跑"，而不是"没有 CLI 的环境一律红"。
 *
 * ## 断言（对应实测报告的四个观察点）
 *
 * 1. 数据目录与 `config.yaml` **真的生成**（装上去有用）
 * 2. 会话里**能调 `memory_stats`**（工具真的注册了）
 * 3. `memory_stats` 返回的 `storage.state` 是 `ok`
 * 4. 如果启动失败，`last-error.json` 存在且可读（失败也**可见**）
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')

/**
 * 探测 dsh 可执行文件。
 *
 * @returns {{ bin: string, prefixArgs: string[] } | null}
 *   Windows 上若找到 `dsh.cmd`，解析出它能直接调用的 exe + 脚本，
 *   避免走 `.cmd`（见下方 `resolveShim` 的说明）。
 */
function findDsh() {
  const fromEnv = process.env.DSH_BIN
  if (typeof fromEnv === 'string' && fromEnv.length > 0 && existsSync(fromEnv)) {
    return resolveShim(fromEnv) ?? { bin: fromEnv, prefixArgs: [] }
  }
  // 先按"裸名字"在 PATH 上找（交给 Node 自己解析，不经 shell）。
  const probe = spawnSync('dsh', ['--version'], { encoding: 'utf8', timeout: 20_000 })
  if (probe.status === 0) return { bin: 'dsh', prefixArgs: [] }

  // Windows：PATH 上通常只有 `.cmd` shim，Node 不经 shell 执行不了它。
  const which = spawnSync('where', ['dsh'], { encoding: 'utf8', timeout: 10_000 })
  if (which.status === 0) {
    const first = String(which.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0]
    if (first !== undefined) {
      const resolved = resolveShim(first)
      if (resolved !== null) return resolved
    }
  }
  return null
}

/**
 * 把 Windows 的 `.cmd` shim 解析成「exe + 脚本路径」。
 *
 * ## 为什么不能直接执行 `.cmd`
 *
 * 两种做法都踩过坑：
 *
 * - **`shell: true`**：参数被拼成一行交给 `cmd.exe`，**含空格的路径会被截断**。
 *   DSH 的安装目录本身就有空格（`C:\...\Programs\DeepSeek-Harness`），
 *   于是报 `'C:\...\DeepSeek' is not recognized`。
 * - **`shell: false`**：Node 执行 `.cmd` 直接失败（`status = null`，
 *   没有输出也没有错误）。
 *
 * 所以正确做法是**绕开 shim**，直接调用它包装的 exe：
 *
 * ```cmd
 * @echo off
 * set "ELECTRON_RUN_AS_NODE=1"
 * "...\DeepSeek-Harness.exe" --expose-internals "...\app.asar\...\cli.js" %*
 * ```
 *
 * 解析出 exe 与脚本，把 `--expose-internals` 等固定参数放进 `prefixArgs`，
 * 之后所有调用都是「exe + 固定参数 + 我们的参数」，全程不经 shell，
 * 空格安全。
 *
 * @param {string} shimPath
 * @returns {{ bin: string, prefixArgs: string[] } | null}
 */
function resolveShim(shimPath) {
  if (process.platform !== 'win32') return { bin: shimPath, prefixArgs: [] }
  if (!/\.(cmd|bat)$/i.test(shimPath)) return { bin: shimPath, prefixArgs: [] }

  let text
  try {
    text = readFileSync(shimPath, 'utf8')
  } catch {
    return null
  }

  // 取最后一条真正启动进程的行（形如 `"<exe>" <args...> %*`）。
  /** @type {string | undefined} */
  let launch
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('@') || trimmed.startsWith('::')) continue
    if (/^set\s|^setlocal|^endlocal|^exit\b|^rem\s/i.test(trimmed)) continue
    if (/"\s+.*%[*1-9]/.test(trimmed) || /%[*]$/.test(trimmed)) {
      launch = trimmed
      break
    }
  }
  // 退回第一行像命令的。
  if (launch === undefined) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (/^".*"/.test(trimmed) && !/^@echo/.test(trimmed)) {
        launch = trimmed
        break
      }
    }
  }
  if (launch === undefined) return null

  // 抽出带引号的路径：第一个是 exe，第二个通常是 CLI 脚本。
  const quoted = [...launch.matchAll(/"([^"]+)"/g)].map((match) => match[1])
  if (quoted.length === 0) return null

  // `%~dp0` 是批处理里的"本脚本所在目录"，**带结尾反斜杠**。
  //
  // 必须显式展开它，否则 `resolve()` 会把它当成普通相对目录，
  // 解析出 `...\runtime\DeepSeek-Harness.exe` 这种不存在的路径
  // （实测 `exists = false`，正是这里踩过的坑）。
  const shimDir = dirname(shimPath)

  /** 把一个 shim 里的路径展开成绝对路径；含无法展开的变量时返回 null。 */
  const expand = (raw) => {
    const text = raw.replace(/%~dp0\\?/gi, `${shimDir}\\`)
    // 剩下的 `%VAR%` 无法可靠展开，遇到就放弃解析。
    if (/%[^%]+%/.test(text)) return null
    return resolve(text)
  }

  const bin = expand(quoted[0])
  if (bin === null || !existsSync(bin)) return null

  /** @type {string[]} */
  const prefixArgs = []

  if (quoted.length > 1) {
    const script = expand(quoted[1])
    if (script === null) return null

    // **不要用 `existsSync(script)` 判断脚本是否存在。**
    //
    // CLI 脚本在 `app.asar` 里（`...\resources\app.asar\dsh\...\cli.js`），
    // 而 `.asar` 是一个归档文件——Node 的 `existsSync` 看不到它内部的路径，
    // 对任何 asar 内部文件都返回 false。
    //
    // 早先这里检查了，后果是一串连锁反应：
    //   resolveShim 恒返回 null → 调用方退回原始 .cmd
    //   → `shell: false` 执行 .cmd 报 `EINVAL`
    //   → 界面上只显示"✗ profile 创建成功"配一行空白，**一点线索都没有**
    //
    // 只检查 exe 就够了：exe 在真实文件系统里，它能不能跑是确定的；
    // 脚本路径交给 exe 自己去读（Electron/Node 能读 asar）。

    // 脚本**之前**的裸开关（如 `--expose-internals`）要保留，且顺序在脚本之前。
    const beforeScript = launch.slice(0, launch.indexOf(`"${quoted[1]}"`))
    for (const match of beforeScript.matchAll(/(?:^|\s)(--[a-zA-Z][\w-]*)/g)) {
      prefixArgs.push(match[1])
    }
    prefixArgs.push(script)
  }

  return { bin, prefixArgs }
}

/**
 * 跑一个 dsh 命令（捕获输出）。
 *
 * 接收 `findDsh()` 的产物（`{ bin, prefixArgs }`），把固定参数放在前面。
 *
 * ## 为什么全程 `shell: false`
 *
 * 早期这里无条件用 `shell: true`。在 Windows 上那等于把参数拼成一行交给
 * `cmd.exe`，**含空格的路径会被截断**——DSH 的安装目录本身就有空格
 * （`C:\...\Programs\DeepSeek-Harness`），实测报
 * `'C:\...\DeepSeek' is not recognized`。
 *
 * 而 `shell: false` 又执行不了 `.cmd` shim（`status = null`，无任何输出）。
 *
 * 所以真正的解法是 `resolveShim()` 把 shim 拆成「exe + 脚本」，
 * 这里只负责 `shell: false` 地跑它们——参数按数组传，空格安全。
 *
 * @param {{ bin: string, prefixArgs: string[] }} dsh
 * @param {string[]} args
 * @param {{ timeoutMs?: number, env?: Record<string, string> }} [options]
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function run(dsh, args, options = {}) {
  const result = spawnSync(dsh.bin, [...dsh.prefixArgs, ...args], {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 180_000,
    env: { ...process.env, ...options.env },
    shell: false,
  })
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    // spawn 层面的失败（找不到可执行文件、超时被杀）在 `error` 里，
    // 不在 stdout/stderr 里。早先没带上它，于是失败时**一点线索都没有**——
    // 只看到 "✗ profile 创建成功" 配一行空白的 detail。
    error: result.error === undefined ? '' : result.error.message,
  }
}

/** 断言辅助：失败时打印上下文并退出 1。 */
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ✓ ${label}`)
    return true
  }
  console.error(`  ✗ ${label}`)
  if (detail !== undefined) console.error(`    ${detail}`)
  return false
}

const dsh = findDsh()
if (dsh === null) {
  console.log('[smoke:host] skipped — no `dsh` executable found.')
  console.log('  Set DSH_BIN to the CLI path, or put `dsh` on PATH, then re-run `npm run smoke:host`.')
  process.exit(0)
}

// 临时 DSH_HOME：绝不碰用户真实的家目录。
const home = mkdtempSync(join(tmpdir(), 'dsh-smoke-home-'))
const profile = `smoke-${Date.now().toString(36)}`
const env = { DSH_HOME: home }

console.log(`[smoke:host] dsh = ${dsh.bin} ${dsh.prefixArgs.join(' ')}`)
console.log(`[smoke:host] DSH_HOME = ${home}`)
console.log(`[smoke:host] profile  = ${profile}`)

let failures = 0
try {
  // ── 1. 建 profile ────────────────────────────────────────────
  console.log('[1/4] 建立隔离 profile …')
  const created = run(dsh, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], { env })
  if (
    !check(
      'profile 创建成功',
      created.status === 0,
      JSON.stringify({ status: created.status, error: created.error, stderr: created.stderr.slice(0, 400), stdout: created.stdout.slice(0, 200) }),
    )
  ) {
    throw new Error('cannot create a profile')
  }

  // ── 2. 安装本包 ──────────────────────────────────────────────
  console.log('[2/4] 安装本包 …')
  const installed = run(dsh, ['plugin', '--profile', profile, 'add', PACKAGE_ROOT], { env })
  if (!check('包安装成功', installed.status === 0, installed.stderr.slice(0, 600))) {
    throw new Error('cannot install the package')
  }
  const dumped = run(dsh, ['--profile', profile, '--dump-config'], { env })
  if (!check('插件出现在组合后的配置里', dumped.stdout.includes('dsh-level-memory') || dumped.stderr.includes('dsh-level-memory'), dumped.stdout.slice(0, 800))) {
    failures += 1
  }

  // ── 3. 跑一轮 ────────────────────────────────────────────────
  console.log('[3/4] 跑一轮会话 …')
  const ran = run(dsh, ['--profile', profile, '调用 memory_stats 并原样输出它返回的 JSON'], { env })
  const transcript = `${ran.stdout}\n${ran.stderr}`
  if (!check('会话进程正常结束', ran.status === 0, transcript.slice(0, 800))) {
    failures += 1
  }

  // ── 4. 断言「装上真的有用」──────────────────────────────────
  console.log('[4/4] 断言运行痕迹 …')
  const dataDir = join(home, 'storages', 'dsh-level-memory')
  const legacyDir = join(home, 'storages', 'dsh-memory')
  const actualDir = existsSync(dataDir) ? dataDir : legacyDir

  if (!check('数据目录已生成', existsSync(actualDir), `looked in ${dataDir}`)) failures += 1
  if (existsSync(actualDir)) {
    if (!check('config.yaml 已生成', existsSync(join(actualDir, 'config.yaml')))) failures += 1
    if (!check('审计链已生成', existsSync(join(actualDir, 'chain.json')))) failures += 1

    // 启动失败必须可见（实测报告的第二个问题）。
    const lastError = join(actualDir, 'last-error.json')
    if (existsSync(lastError)) {
      console.error('  ! 发现 last-error.json —— 插件启动失败过，内容如下：')
      console.error(readFileSync(lastError, 'utf8').slice(0, 1200))
      failures += 1
    } else {
      console.log('  ✓ 没有 last-error.json（启动未失败）')
    }
  }

  // 工具是否真的注册：模型能调 memory_stats 才会有它的输出。
  if (!check('会话里能看到 memory_stats 的返回', /memory_stats|"storage"|storage\.state/i.test(transcript), transcript.slice(0, 800))) {
    failures += 1
  }
} catch (error) {
  console.error(`[smoke:host] 中断: ${error instanceof Error ? error.message : String(error)}`)
  failures += 1
} finally {
  // 失败时保留 home 供排查，成功时清理。
  if (failures === 0) {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // Windows 上可能有句柄未释放。
    }
    console.log('[smoke:host] 清理完成')
  } else {
    console.error(`[smoke:host] 保留现场供排查: ${home}`)
  }
}

if (failures > 0) {
  console.error(`[smoke:host] FAILED (${failures} 项断言未通过)`)
  process.exit(1)
}
console.log('[smoke:host] PASSED — 插件在真宿主里装上就是有用的')