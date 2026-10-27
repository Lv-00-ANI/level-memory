/**
 * Harness profile —— 声明式描述"某个 harness 怎么接记忆服务"。
 *
 * ## 为什么要有这一层
 *
 * 设计 G2：**新增一个 harness 不改后端一行代码**。要做到这点，"
 * 怎么装"必须从代码里搬进数据里。profile 就是那份数据：
 * 发现方式、传输、注入通道、生命周期、验证方式。
 *
 * ## 这份实现的取舍
 *
 * 只服务一个 harness（DSH），但结构按多 harness 设计：
 * - `capabilities.channels` 是能力位，前端据此决定降级；
 * - `targets` 是产物落点，可以有多个；
 * - `verification` 是验证手段清单，doctor 按它逐项跑。
 *
 * 加第二个 harness 时只需要一份新的 profile JSON，不需要改这里的代码——
 * 除非它需要新的 `discovery` 或 `verification` 类型（那时才要加枚举）。
 *
 * @module harness/profile
 */

import { readFileSync } from 'node:fs'

/** 发现方式闭集。 */
export const DISCOVERY_KINDS = Object.freeze(['cordis-patch', 'mcp-json', 'toml', 'cli-flag', 'manual'])

/** 传输方式闭集。 */
export const TRANSPORT_KINDS = Object.freeze(['stdio', 'streamable-http'])

/** 指令通道闭集。 */
export const INSTRUCTION_CHANNELS = Object.freeze(['mcp-server-instructions', 'none'])

/** 生命周期闭集。 */
export const LIFECYCLE_KINDS = Object.freeze(['plugin-managed', 'session-managed', 'external'])

/** 验证方式闭集。 */
export const VERIFY_KINDS = Object.freeze(['dump-config', 'mcp-handshake', 'file-parse'])

/** 能力 Tier 闭集。 */
export const TIERS = Object.freeze(['T0', 'T1', 'T2', 'T3'])

/**
 * 校验一份 profile。
 *
 * 严格：不认识的取值直接报错。理由：profile 是**安装的输入**，
 * 一个笔误会装出一个不工作的 harness 配置，而那时用户已经以为装好了。
 *
 * @param {unknown} profile
 * @returns {string[]} 违规描述；空数组 = 合法。
 */
export function validateProfile(profile) {
  /** @type {string[]} */
  const issues = []

  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
    return ['profile must be a JSON object']
  }
  const p = /** @type {Record<string, any>} */ (profile)

  if (p.schemaVersion !== 1) issues.push(`schemaVersion must be 1, got ${JSON.stringify(p.schemaVersion)}`)
  if (typeof p.id !== 'string' || p.id.length === 0) issues.push('id must be a non-empty string')
  if (typeof p.displayName !== 'string' || p.displayName.length === 0) issues.push('displayName must be a non-empty string')
  if (!TIERS.includes(p.tier)) issues.push(`tier must be one of ${TIERS.join(', ')}, got ${JSON.stringify(p.tier)}`)

  // ── capabilities ──
  const caps = p.capabilities
  if (typeof caps !== 'object' || caps === null) {
    issues.push('capabilities must be an object')
  } else {
    if (!DISCOVERY_KINDS.includes(caps.discovery)) {
      issues.push(`capabilities.discovery must be one of ${DISCOVERY_KINDS.join(', ')}`)
    }
    if (!Array.isArray(caps.transport) || caps.transport.length === 0) {
      issues.push('capabilities.transport must be a non-empty array')
    } else {
      for (const kind of caps.transport) {
        if (!TRANSPORT_KINDS.includes(kind)) issues.push(`capabilities.transport has unknown kind ${JSON.stringify(kind)}`)
      }
    }
    if (typeof caps.channels !== 'object' || caps.channels === null) {
      issues.push('capabilities.channels must be an object')
    } else {
      const channels = caps.channels
      if (typeof channels.tools !== 'boolean') issues.push('capabilities.channels.tools must be a boolean')
      if (typeof channels.resources !== 'boolean') issues.push('capabilities.channels.resources must be a boolean')
      for (const key of ['systemPromptSegment', 'projection', 'hookContext', 'cacheUsage']) {
        if (typeof channels[key] !== 'boolean') issues.push(`capabilities.channels.${key} must be a boolean`)
      }
      if (!INSTRUCTION_CHANNELS.includes(channels.instructions)) {
        issues.push(`capabilities.channels.instructions must be one of ${INSTRUCTION_CHANNELS.join(', ')}`)
      }
    }
    if (!LIFECYCLE_KINDS.includes(caps.lifecycle)) {
      issues.push(`capabilities.lifecycle must be one of ${LIFECYCLE_KINDS.join(', ')}`)
    }
    if (!Array.isArray(caps.verification)) {
      issues.push('capabilities.verification must be an array')
    } else {
      for (const kind of caps.verification) {
        if (!VERIFY_KINDS.includes(kind)) issues.push(`capabilities.verification has unknown kind ${JSON.stringify(kind)}`)
      }
    }
    const naming = caps.toolNaming
    if (typeof naming !== 'object' || naming === null) {
      issues.push('capabilities.toolNaming must be an object')
    } else {
      if (typeof naming.pattern !== 'string' || !naming.pattern.includes('{tool}')) {
        issues.push('capabilities.toolNaming.pattern must contain {tool}')
      }
      if (!Number.isInteger(naming.maxLen) || naming.maxLen < 1) {
        issues.push('capabilities.toolNaming.maxLen must be a positive integer')
      }
    }
  }

  // ── targets ──
  if (!Array.isArray(p.targets) || p.targets.length === 0) {
    issues.push('targets must be a non-empty array')
  } else {
    for (const [index, target] of p.targets.entries()) {
      if (!['global', 'profile', 'project'].includes(target?.scope)) {
        issues.push(`targets[${index}].scope must be global | profile | project`)
      }
      if (typeof target?.path !== 'string' || target.path.length === 0) {
        issues.push(`targets[${index}].path must be a non-empty string`)
      }
    }
  }

  // ── entry ──
  const entry = p.entry
  if (typeof entry !== 'object' || entry === null) {
    issues.push('entry must be an object')
  } else {
    if (typeof entry.plugin !== 'string' || entry.plugin.length === 0) issues.push('entry.plugin must be a non-empty string')
    if (typeof entry.id !== 'string' || entry.id.length === 0) issues.push('entry.id must be a non-empty string')
    if (typeof entry.serverName !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.serverName ?? '')) {
      issues.push('entry.serverName must match [A-Za-z0-9_-]+')
    }
  }

  // ── defaults ──
  const defaults = p.defaults
  if (typeof defaults !== 'object' || defaults === null) {
    issues.push('defaults must be an object')
  } else {
    if (!TRANSPORT_KINDS.includes(defaults.transport)) {
      issues.push(`defaults.transport must be one of ${TRANSPORT_KINDS.join(', ')}`)
    }
    for (const key of ['toolCallTimeoutMs', 'maxInstructionBytes', 'maxInjectTokens']) {
      if (!Number.isInteger(defaults[key]) || defaults[key] <= 0) {
        issues.push(`defaults.${key} must be a positive integer`)
      }
    }
  }

  return issues
}

/**
 * 读一份 profile 文件。
 *
 * @param {string} path
 * @returns {Record<string, any>}
 * @throws {Error} 文件读不了、JSON 坏、或校验不通过。
 */
export function loadProfile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`cannot read profile at ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`profile at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const issues = validateProfile(parsed)
  if (issues.length > 0) {
    throw new Error(`profile at ${path} is invalid:\n  - ${issues.join('\n  - ')}`)
  }
  return parsed
}

/**
 * 内建的 DSH profile。
 *
 * 与 `harnesses/dsh/profile.json` 保持一致；内建一份的理由是
 * "不装配置文件也能跑"——那是最低门槛的可用性。
 *
 * ## 能力位全部经源码核对（不是照抄别的项目）
 *
 * 依据：`@deepseek-ai/dsh-mcp-client@0.2.1-rc.3` 的 README 与当前 asar 解包。
 *
 * | 能力 | 值 | 依据 |
 * |---|---|---|
 * | `tools` | ✅ | MCP 工具注册到 `ctx.tools`，命名 `mcp__<server>__<tool>` |
 * | `instructions` | ✅ | "服务器指令作为字面文本加入已记录的系统提示词" |
 * | `resources` | ✅ | 随附 `mcp-resources` 提供发现与读取 |
 * | `systemPromptSegment` | ❌ | 外部服务无法写宿主的系统提示段；只有 instructions 这一条通道 |
 * | `projection` | ❌ | 同上 |
 * | `hookContext` | ❌ | **DSH 没有 hook 机制**（全量包名里没有 `*hook*`） |
 * | `cacheUsage` | ❌ | MCP 协议不透出 provider 用量 |
 *
 * 早期版本曾把 `hookContext` 写成 `true`（从其它项目照抄）。那是**空头承诺**：
 * DSH 根本没有可用的钩子通道，声明它能做只是让 doctor 报出一个假的 pass。
 * 现在改为 `false`，与"不静默降级、不虚报能力"的纪律一致。
 *
 * @type {Record<string, any>}
 */
export const DSH_PROFILE = Object.freeze({
  schemaVersion: 1,
  id: 'dsh',
  displayName: 'DeepSeek-Harness',
  tier: 'T2',
  match: { versionRange: '>=0.2.0-rc.1 <0.3.0', homeEnv: 'DSH_HOME' },
  capabilities: {
    discovery: 'cordis-patch',
    // ── transport：只声明**已实现**的 ──
    //
    // 这里曾经写成 `['stdio', 'streamable-http']`，但代码里除了这条声明
    // 没有任何 HTTP 相关实现——和 `hookContext` 那次一样，是**空头承诺**。
    //
    // 现在的规矩：这个数组只列真正能跑的。要用 HTTP 的人看到 `['stdio']`
    // 就知道得自己接传输层，而不是以为"配一下就能用"。
    //
    // @unimplemented(U-CAP-01) streamable-http —— 让服务常驻、可跨机、支持多客户端。
    //   实现要点见 00-设计/后端统一与MCP双前端设计-v1.0.md §13.6.6。
    //   真做了再把它加回这个数组，并把 defaults.transport 的校验放开。
    transport: ['stdio'],
    channels: {
      tools: true,
      instructions: 'mcp-server-instructions',
      resources: true,
      systemPromptSegment: false,
      projection: false,
      // DSH 无 hook 通道 —— 见上方能力核对表。
      hookContext: false,
      cacheUsage: false,
    },
    // serverName 的规则直接来自 dsh-mcp-client 的字段表：
    // `[A-Za-z0-9_-]{1,32}`。工具名上限 64 是我们自己的约束（模型更易读）。
    toolNaming: { pattern: 'mcp__{server}__{tool}', maxLen: 64, charset: '[A-Za-z0-9_-]' },
    envPolicy: { scrub: ['/(KEY|PASSWORD|SECRET|TOKEN)/i', '/^DSH_/'], allow: ['MEMORY_HOME'] },
    lifecycle: 'plugin-managed',
    verification: ['dump-config', 'mcp-handshake'],
  },
  targets: [
    { scope: 'profile', path: 'profiles/{profile}/cordis.patch.yml' },
    { scope: 'global', path: 'cordis.patch.yml' },
  ],
  entry: { plugin: '@deepseek-ai/dsh-mcp-client', id: 'memory-mcp', serverName: 'memory' },
  instructions: { profile: 'dsh', includeProviderGuidance: true },
  defaults: {
    transport: 'stdio',
    toolCallTimeoutMs: 60000,
    // 取自 dsh-mcp-client 的 `maxInstructionBytes` 默认值：超出会让**连接失败**，
    // 所以我们的 instructions 必须远小于它（有测试守着）。
    maxInstructionBytes: 32768,
    maxInjectTokens: 800,
  },
  verify: { dumpConfig: true, handshake: true },
})

/**
 * 把 profile 里的工具名按 naming 规则拼出来。
 *
 * @param {Record<string, any>} profile
 * @param {string} toolName
 * @returns {string}
 */
export function renderToolName(profile, toolName) {
  const naming = profile.capabilities.toolNaming
  const rendered = String(naming.pattern)
    .replace('{server}', profile.entry.serverName)
    .replace('{tool}', toolName)
  if (rendered.length > naming.maxLen) {
    throw new Error(`tool name "${rendered}" exceeds the harness limit of ${naming.maxLen} characters`)
  }
  if (!new RegExp(`^${naming.charset}+$`).test(rendered)) {
    throw new Error(`tool name "${rendered}" does not match the harness charset ${naming.charset}`)
  }
  return rendered
}

/**
 * profile 的能力位 → 注入编译器的 `CapacityBits`。
 *
 * 这一步是"前端零业务逻辑"的具体落点：把 harness 的声明翻译成
 * 后端认识的形状，之后的选择与降级全由后端做。
 *
 * @param {Record<string, any>} profile
 * @returns {Record<string, boolean>}
 */
export function capacityOf(profile) {
  const channels = profile.capabilities.channels
  return {
    tools: channels.tools === true,
    instructions: channels.instructions === 'mcp-server-instructions',
    systemPromptSegment: channels.systemPromptSegment === true,
    runtimeContext: false,
    hookContext: channels.hookContext === true,
    usage: channels.cacheUsage === true,
    historyRewrite: false,
    replaceInPlace: false,
  }
}
