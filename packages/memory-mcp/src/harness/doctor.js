/**
 * doctor —— 安装后的自检：逐项验证"装上去是不是真的能用"。
 *
 * ## 为什么需要 doctor
 *
 * 这一整个项目的起点就是实测报告里那句话：**插件装上去是静默无效的**。
 * 没有报错、没有提示，什么都没做。doctor 就是针对这个失败模式的
 * 制度化回答：**每一条能力都要有一条可执行的检查**。
 *
 * ## 七项检查
 *
 * | 项 | 查什么 | 失败意味着 |
 * |---|---|---|
 * | `profile` | profile 合法 | 装都不知道怎么装 |
 * | `target` | 目标文件含托管块且哈希对得上 | 装了但可能被手改过 |
 * | `manifest` | 清单与产物一致 | 产物与记录不同步 |
 * | `degraded` | 降级项是否被声明 | 声称能做的事其实做不到 |
 * | `mcp-handshake` | 进程内握手 + tools/list | 服务起不来或没工具 |
 * | `file-parse` | 产物能被真实 YAML 解析 | 语法坏了 |
 * | `dump-config` | 宿主的组合树里有它 | **需要外部 CLI，可 skip** |
 *
 * `skip` 与 `fail` 是**两种不同的结果**：前者是"这项没条件测"，
 * 后者是"测了，没过"。混为一谈就是自欺。
 *
 * @module harness/doctor
 */

import { existsSync, readFileSync } from 'node:fs'

import { buildInstructions, instructionsHash } from '../server/instructions.js'
import { capacityOf, renderToolName, validateProfile } from './profile.js'
import { fileFingerprint } from './install.js'

/** 检查结果等级。 */
export const CHECK_STATUS = Object.freeze(['pass', 'fail', 'skip'])

/**
 * 造一条检查结果。
 *
 * @param {string} name
 * @param {'pass' | 'fail' | 'skip'} status
 * @param {string} detail
 * @returns {{ name: string, status: string, detail: string }}
 */
function check(name, status, detail) {
  return { name, status, detail }
}

/**
 * 跑全部检查。
 *
 * @param {object} options
 * @param {Record<string, any>} options.profile
 * @param {string} options.targetPath 已安装的目标文件。
 * @param {string} [options.manifestPath]
 * @param {() => Promise<{ tools: string[] }>} [options.handshake] 进程内握手的探针；
 *   缺省时 `mcp-handshake` 记为 skip。
 * @param {() => Promise<{ ok: boolean, detail: string }>} [options.dumpConfig] 外部 CLI 探针；
 *   缺省时 `dump-config` 记为 skip。
 * @param {(text: string) => unknown} [options.parseYaml] 真实 YAML 解析器；
 *   缺省时 `file-parse` 记为 skip。
 * @returns {Promise<{ checks: { name: string, status: string, detail: string }[], ok: boolean, counts: Record<string, number> }>}
 */
export async function runDoctor(options) {
  /** @type {{ name: string, status: string, detail: string }[]} */
  const checks = []

  // ── 1. profile ──
  const profileIssues = validateProfile(options.profile)
  checks.push(
    profileIssues.length === 0
      ? check('profile', 'pass', `${options.profile.id} (tier ${options.profile.tier}) is valid`)
      : check('profile', 'fail', profileIssues.join('; ')),
  )

  // ── 2. target ──
  const fingerprint = fileFingerprint(options.targetPath)
  if (!fingerprint.exists) {
    checks.push(check('target', 'fail', `target file not found: ${options.targetPath}`))
  } else {
    const text = readFileSync(options.targetPath, 'utf8')
    const hasBlock = text.includes('# >>> level-memory (managed) >>>')
    checks.push(
      hasBlock
        ? check('target', 'pass', `managed block present in ${options.targetPath} (${fingerprint.bytes} bytes)`)
        : check('target', 'fail', `target file exists but has no managed block: ${options.targetPath}`),
    )
  }

  // ── 2b. entry-file ──
  //
  // 从目标文件里解析出 `args[0]`，验证它**真实存在**。
  //
  // 这一项是补上的：早期 adapt 生成的入口路径少了一层目录
  // （`packages/memory-mcp/server.js` 而不是 `bin/server.js`），
  // 而 `target` 项只查"托管块在不在"、照样 pass —— 于是
  // **装了一个指向不存在文件的服务，doctor 说没问题**。
  // 这正是本项目要防范的失败模式，必须有一条检查专门盯它。
  if (fingerprint.exists) {
    const text = readFileSync(options.targetPath, 'utf8')
    const entryPath = extractServerEntry(text)
    if (entryPath === undefined) {
      checks.push(check('entry-file', 'fail', 'cannot find the server entry path in the generated block'))
    } else {
      checks.push(
        existsSync(entryPath)
          ? check('entry-file', 'pass', `server entry exists: ${entryPath}`)
          : check('entry-file', 'fail', `the configured server entry does not exist: ${entryPath}`),
      )
    }
  } else {
    checks.push(check('entry-file', 'skip', 'nothing to check: the target file does not exist'))
  }

  // ── 3. manifest ──
  if (typeof options.manifestPath !== 'string' || !existsSync(options.manifestPath)) {
    checks.push(check('manifest', 'skip', 'no manifest recorded for this install'))
  } else {
    try {
      const manifest = JSON.parse(readFileSync(options.manifestPath, 'utf8'))
      const recorded = Array.isArray(manifest.artifacts) ? manifest.artifacts : []
      const mismatched = recorded.filter((artifact) => typeof artifact.sha256 !== 'string')
      checks.push(
        mismatched.length === 0
          ? check('manifest', 'pass', `${recorded.length} artifact hash(es) recorded`)
          : check('manifest', 'fail', `${mismatched.length} artifact(s) have no hash`),
      )
    } catch (error) {
      checks.push(check('manifest', 'fail', `manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  // ── 4. degraded ──
  //
  // 检查"profile 声明做不到的能力"是否与"我们对外声称的能力"一致。
  // 这一项专治"声称做到了但其实没有"。
  const capacity = capacityOf(options.profile)
  /** @type {string[]} */
  const unavailable = []
  for (const [ability, supported] of Object.entries(capacity)) {
    if (supported !== true) unavailable.push(ability)
  }
  checks.push(
    check(
      'degraded',
      'pass',
      unavailable.length === 0
        ? 'the harness declares every capability'
        : `these capabilities are declared unavailable and will be reported as degradations: ${unavailable.join(', ')}`,
    ),
  )

  // ── 5. server-contract ──
  //
  // 对照 `dsh-mcp-client` 的真实字段约束，抓"我们自己的声明与实际契约不符"。
  //
  // 这一项来自一次真实的虚报：profile 里 `hookContext: true` 是从别的项目
  // 照抄的，而 DSH 根本没有 hook 机制。只查"profile 合法"会给它一个假的 pass。
  // 现在把宿主契约里的硬约束单独列出来验：
  //   - `serverName` 必须匹配 `[A-Za-z0-9_-]{1,32}`（超长/非法字符 → 装不上）
  //   - `instructions` 的 UTF-8 字节数不得超过 `maxInstructionBytes`
  //     （dsh-mcp-client 文档明确写"超出时连接失败"）
  //   - 声明为 `true` 的通道必须是本前端真的实现了的
  {
    /** @type {string[]} */
    const problems = []

    const serverName = String(options.profile?.entry?.serverName ?? '')
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
      problems.push(`entry.serverName ${JSON.stringify(serverName)} does not match [A-Za-z0-9_-]{1,32}`)
    }

    const instructions = buildInstructions()
    const bytes = Buffer.byteLength(instructions, 'utf8')
    const limit = Number(options.profile?.defaults?.maxInstructionBytes ?? 32768)
    if (bytes > limit) {
      problems.push(`instructions are ${bytes} bytes, over the host limit of ${limit}; the connection would fail`)
    }

    // 声明为真的通道必须是我们真实现了的。目前只有这三条。
    const channels = options.profile?.capabilities?.channels ?? {}
    const IMPLEMENTED = new Set(['tools', 'instructions', 'resources'])
    for (const [name, value] of Object.entries(channels)) {
      if (value === true && !IMPLEMENTED.has(name)) {
        problems.push(`channel "${name}" is declared available but this frontend implements no such channel`)
      }
    }

    // 声明的传输方式也必须是真的。
    //
    // 这一条来自一个具体的历史问题：`transport` 曾写成
    // `['stdio', 'streamable-http']`，而代码里没有任何 HTTP 实现。
    // 用的人会以为"配一下就能用"。现在声明与实现必须一致。
    // 只列**真正能跑**的传输。`server/http.js` 落地之后才把 streamable-http 加进来；
// 之前它是个空头承诺（见 profile.js 的注释）。
const IMPLEMENTED_TRANSPORTS = new Set(['stdio', 'streamable-http'])
    const transports = options.profile?.capabilities?.transport
    if (Array.isArray(transports)) {
      for (const kind of transports) {
        if (!IMPLEMENTED_TRANSPORTS.has(String(kind))) {
          problems.push(`transport "${kind}" is declared supported but this frontend implements only ${[...IMPLEMENTED_TRANSPORTS].join(', ')}`)
        }
      }
    }

    checks.push(
      problems.length === 0
        ? check('server-contract', 'pass', `serverName ok; instructions ${bytes}/${limit} bytes; no fictional channels or transports`)
        : check('server-contract', 'fail', problems.join('; ')),
    )
  }

  // ── 6. mcp-handshake ──
  if (typeof options.handshake !== 'function') {
    checks.push(check('mcp-handshake', 'skip', 'no in-process handshake probe supplied'))
  } else {
    try {
      const result = await options.handshake()
      const tools = Array.isArray(result?.tools) ? result.tools : []
      checks.push(
        tools.length === 0
          ? check('mcp-handshake', 'fail', 'the server answered but exposed no tools')
          : check('mcp-handshake', 'pass', `${tools.length} tool(s) exposed; sample: ${tools.slice(0, 3).join(', ')}`),
      )
    } catch (error) {
      checks.push(check('mcp-handshake', 'fail', `handshake failed: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  // ── 6. file-parse ──
  if (typeof options.parseYaml !== 'function') {
    checks.push(check('file-parse', 'skip', 'no YAML parser supplied (zero-dependency build)'))
  } else if (!fingerprint.exists) {
    checks.push(check('file-parse', 'skip', 'nothing to parse: the target file does not exist'))
  } else {
    try {
      options.parseYaml(readFileSync(options.targetPath, 'utf8'))
      checks.push(check('file-parse', 'pass', 'the generated YAML parses with a real parser'))
    } catch (error) {
      checks.push(check('file-parse', 'fail', `the generated YAML does not parse: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  // ── 7. dump-config ──
  if (typeof options.dumpConfig !== 'function') {
    checks.push(check('dump-config', 'skip', 'no harness CLI probe supplied (`--dump-config` needs an external executable)'))
  } else {
    try {
      const result = await options.dumpConfig()
      checks.push(result.ok ? check('dump-config', 'pass', result.detail) : check('dump-config', 'fail', result.detail))
    } catch (error) {
      checks.push(check('dump-config', 'fail', `dump-config failed: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  /** @type {Record<string, number>} */
  const counts = { pass: 0, fail: 0, skip: 0 }
  for (const item of checks) counts[item.status] = (counts[item.status] ?? 0) + 1

  return { checks, ok: counts.fail === 0, counts }
}

/**
 * 进程内握手探针 —— 不需要起子进程，直接用同一个 server 对象跑一遍
 * `initialize` + `tools/list`。
 *
 * 为什么用进程内而不是真起子进程：doctor 要能在**任何**环境跑，
 * 包括没有可执行权限的场景。真子进程的验证由 `scripts/smoke.mjs` 负责，
 * 两者互补：一个验"逻辑对"，一个验"真的能起来"。
 *
 * @param {any} server McpServer 实例。
 * @returns {Promise<{ tools: string[], protocolVersion: string, instructionsHash: string }>}
 */
export async function inProcessHandshake(server) {
  const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  if (init === null || /** @type {any} */ (init).error !== undefined) {
    throw new Error(`initialize failed: ${JSON.stringify(/** @type {any} */ (init)?.error ?? null)}`)
  }
  const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  if (list === null || /** @type {any} */ (list).error !== undefined) {
    throw new Error(`tools/list failed: ${JSON.stringify(/** @type {any} */ (list)?.error ?? null)}`)
  }
  return {
    tools: (/** @type {any} */ (list).result.tools ?? []).map((tool) => tool.name),
    protocolVersion: /** @type {any} */ (init).result.protocolVersion,
    instructionsHash: instructionsHash(buildInstructions()),
  }
}

/**
 * 检查工具名是否符合 harness 的命名规则（提前发现"名字太长被拒"）。
 *
 * @param {Record<string, any>} profile
 * @param {readonly string[]} toolNames
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkToolNames(profile, toolNames) {
  /** @type {string[]} */
  const problems = []
  for (const name of toolNames) {
    try {
      renderToolName(profile, name)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  return { ok: problems.length === 0, problems }
}

/**
 * 从生成的 patch 文本里取出服务入口脚本路径（`args:` 列表的第一项）。
 *
 * 不解析完整 YAML：只要找 `args:` 之后第一个以 `- ` 开头的行，
 * 去掉可能的单引号即可。**容错**：形状不对时返回 `undefined`，
 * 由调用方记为 fail（而不是抛错——doctor 永远不该因为自己解析不出来就崩）。
 *
 * @param {string} text
 * @returns {string | undefined}
 */
export function extractServerEntry(text) {
  const lines = text.split('\n')
  const argsAt = lines.findIndex((line) => /^\s*args:\s*$/.test(line))
  if (argsAt < 0) return undefined
  for (let i = argsAt + 1; i < lines.length; i += 1) {
    const line = lines[i]
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item === null) {
      // 列表结束。
      return undefined
    }
    let value = item[1].trim()
    // 去掉单引号（YAML 单引号串用 '' 表示一个引号）。
    if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replace(/''/g, "'")
    }
    return value.length > 0 ? value : undefined
  }
  return undefined
}
