#!/usr/bin/env node
/**
 * `level-memory-mcp` 的维护 CLI —— 安装 / 卸载 / 自检。
 *
 * ## 为什么需要 CLI 而不是"照着文档手改 yaml"
 *
 * 手改的失败模式是实测报告里那种：**不报错、不工作**。CLI 的价值在于
 * 每一步都留下可核验的产物（哈希、manifest、doctor 输出），
 * 且默认 dry-run。
 *
 * ## 命令
 *
 * ```
 * level-memory-mcp adapt dsh [--profile web] [--dsh-home <path>] [--apply]
 * level-memory-mcp doctor dsh [--profile web] [--dsh-home <path>]
 * level-memory-mcp uninstall dsh [--profile web] [--dsh-home <path>] [--apply]
 * level-memory-mcp info
 * ```
 *
 * **默认 dry-run**：除非显式 `--apply`，不写任何文件。
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveCoreModule } from '../src/core-module.js'
import { defaultMemoryHome } from '../src/home.js'
import { DSH_PROFILE, capacityOf, loadProfile, renderToolName } from '../src/harness/profile.js'
import { compileArtifacts, emitCordisPatch } from '../src/harness/emit.js'
import { install, uninstall } from '../src/harness/install.js'
import { inProcessHandshake, runDoctor } from '../src/harness/doctor.js'
import { createMcpService } from '../src/server/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv
 * @returns {{ command: string, harness: string, flags: Record<string, string | boolean> }}
 */
function parseArgs(argv) {
  /** @type {string[]} */
  const positional = []
  /** @type {Record<string, string | boolean>} */
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
      continue
    }
    positional.push(arg)
  }
  return { command: positional[0] ?? 'help', harness: positional[1] ?? 'dsh', flags }
}

/**
 * 解析目标 profile 的 patch 文件路径。
 *
 * @param {Record<string, string | boolean>} flags
 * @returns {{ dshHome: string, profileName: string, targetPath: string }}
 */
function resolveTarget(flags) {
  const dshHome = typeof flags['dsh-home'] === 'string'
    ? /** @type {string} */ (flags['dsh-home'])
    : (process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh'))
  const profileName = typeof flags.profile === 'string' ? /** @type {string} */ (flags.profile) : 'desktop'
  const scope = typeof flags.scope === 'string' ? /** @type {string} */ (flags.scope) : 'profile'
  const targetPath = scope === 'global'
    ? join(dshHome, 'cordis.patch.yml')
    : join(dshHome, 'profiles', profileName, 'cordis.patch.yml')
  return { dshHome, profileName, targetPath }
}

/**
 * 取 profile；`--profile-file` 可覆盖。
 *
 * @param {Record<string, string | boolean>} flags
 * @returns {Record<string, any>}
 */
function resolveProfile(flags) {
  if (typeof flags['profile-file'] === 'string') return loadProfile(/** @type {string} */ (flags['profile-file']))
  return DSH_PROFILE
}

/** 主入口。 */
async function main() {
  const { command, harness, flags } = parseArgs(process.argv.slice(2))

  if (command === 'help' || command === '--help') {
    console.log(HELP)
    return 0
  }

  if (command === 'info') {
    const resolved = await resolveCoreModule()
    console.log(`memory-mcp  root:  ${resolve(HERE, '..')}`)
    console.log(`default home:     ${defaultMemoryHome()}`)
    console.log(`memory-core:      ${'error' in resolved ? `UNRESOLVED (${resolved.error})` : 'resolved'}`)
    console.log(`harness profiles: dsh (tier ${DSH_PROFILE.tier})`)
    if ('error' in resolved) return 1
    return 0
  }

  if (harness !== 'dsh') {
    console.error(`unknown harness: ${harness} (only "dsh" is supported in this build)`)
    return 2
  }

  const profile = resolveProfile(flags)
  const { dshHome, profileName, targetPath } = resolveTarget(flags)
  const apply = flags.apply === true

  if (command === 'adapt') {
    // 入口脚本在 `bin/server.js`，而 HERE 就是 `bin/` —— 不要再 dirname 一层。
    const serverEntry = join(HERE, 'server.js')
    const home = typeof flags.home === 'string' ? /** @type {string} */ (flags.home) : defaultMemoryHome()
    const artifacts = compileArtifacts({
      profile,
      serverEntry,
      nodeBinary: process.execPath,
      home,
      targetPath,
    })
    const patch = artifacts.artifacts.find((artifact) => artifact.kind === 'cordis-patch')
    const manifest = artifacts.artifacts.find((artifact) => artifact.kind === 'manifest')

    console.log(`harness : ${profile.id} (tier ${profile.tier})`)
    console.log(`dsh home: ${dshHome}`)
    console.log(`profile : ${profileName}`)
    console.log(`target  : ${targetPath}`)
    console.log(`home    : ${home}`)
    console.log(`mode    : ${apply ? 'APPLY (writes)' : 'DRY-RUN (no writes)'}`)
    console.log('')
    console.log('--- 将要写入的托管块 ---')
    console.log(patch.content)
    console.log('--- 产物哈希 ---')
    for (const artifact of artifacts.artifacts) console.log(`  ${artifact.kind}: ${artifact.sha256.slice(0, 16)}…`)

    const result = install({
      targetPath,
      patchContent: patch.content,
      manifestContent: manifest.content,
      dryRun: !apply,
    })
    console.log('')
    console.log(result.written ? `已写入 ${targetPath}` : '这是 dry-run，没有写入任何文件。加 --apply 生效。')
    return 0
  }

  if (command === 'uninstall') {
    const result = uninstall({ targetPath, dryRun: !apply })
    console.log(`target: ${targetPath}`)
    console.log(result.removed ? (apply ? '已移除托管块' : '将移除托管块（dry-run）') : '没有找到托管块，无需移除')
    return 0
  }

  if (command === 'doctor') {
    const resolved = await resolveCoreModule()
    /** @type {any} */
    let app
    const result = await runDoctor({
      profile,
      targetPath,
      // manifest 由 `adapt --apply` 写在目标文件同目录 —— 这里必须传进去，
      // 否则 doctor 会报"没有 manifest"，而它明明就在那儿（会误导用户）。
      manifestPath: join(dirname(targetPath), 'memory-mcp.manifest.json'),
      ...(typeof resolved === 'object' && 'module' in resolved
        ? {
            handshake: async () => {
              app = createMcpService({ CoreModule: resolved.module, home: defaultMemoryHome() })
              try {
                return await inProcessHandshake(app.server)
              } finally {
                app.close()
              }
            },
          }
        : {}),
    })

    console.log(`doctor ${profile.id} — ${targetPath}`)
    console.log('')
    for (const item of result.checks) {
      const mark = item.status === 'pass' ? 'PASS' : item.status === 'fail' ? 'FAIL' : 'SKIP'
      console.log(`  [${mark}] ${item.name.padEnd(14)} ${item.detail}`)
    }
    console.log('')
    console.log(`结果：pass ${result.counts.pass} / fail ${result.counts.fail} / skip ${result.counts.skip}`)
    if (result.counts.skip > 0) {
      console.log('说明：skip 表示"这项没条件测"，不等于通过。')
    }
    return result.ok ? 0 : 1
  }

  console.error(`unknown command: ${command}`)
  console.error(HELP)
  return 2
}

const HELP = `level-memory-mcp — install the memory MCP server into a harness

用法：
  level-memory-mcp info
  level-memory-mcp adapt dsh [--profile <name>] [--dsh-home <path>] [--home <path>] [--apply]
  level-memory-mcp doctor dsh [--profile <name>] [--dsh-home <path>]
  level-memory-mcp uninstall dsh [--profile <name>] [--dsh-home <path>] [--apply]

默认是 dry-run：不加 --apply 不会写任何文件。
`

process.exitCode = await main()
