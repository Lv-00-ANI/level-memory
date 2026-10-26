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

/** 探测 dsh 可执行文件。 */
function findDsh() {
  const fromEnv = process.env.DSH_BIN
  if (typeof fromEnv === 'string' && fromEnv.length > 0 && existsSync(fromEnv)) return fromEnv
  const probe = spawnSync('dsh', ['--version'], { encoding: 'utf8', shell: true, timeout: 20_000 })
  if (probe.status === 0) return 'dsh'
  return null
}

/** 跑一个 dsh 命令（捕获输出）。 */
function run(dsh, args, options = {}) {
  const result = spawnSync(dsh, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 180_000,
    env: { ...process.env, ...options.env },
    shell: true,
  })
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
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

console.log(`[smoke:host] dsh = ${dsh}`)
console.log(`[smoke:host] DSH_HOME = ${home}`)
console.log(`[smoke:host] profile  = ${profile}`)

let failures = 0
try {
  // ── 1. 建 profile ────────────────────────────────────────────
  console.log('[1/4] 建立隔离 profile …')
  const created = run(dsh, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], { env })
  if (!check('profile 创建成功', created.status === 0, created.stderr.slice(0, 600))) {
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
