/**
 * 产物编译器 —— profile → 可直接落到 harness 里的文件。
 *
 * ## 编译而不是手写
 *
 * 手写 `cordis.patch.yml` 的问题是：它必须与 MCP 服务的启动命令、
 * 数据目录、server 名保持一致。任何一处不一致，装上去就是不工作的，
 * 而症状通常是"工具列表里没有记忆工具"——很难定位。
 *
 * 编译器把这份一致性变成可验证的产物：路径、命令、名字全部从同一份
 * profile 派生，且带哈希供 doctor 对账。
 *
 * ## YAML 用手写而不是引库
 *
 * 只要写一个固定的结构（几个标量 + 一个嵌套映射），不需要通用 YAML。
 * 但**必须转义**：路径里可能有冒号（Windows 的 `C:\...`）、引号、反斜杠。
 * 转义规则见 `yamlScalar()`。
 *
 * @module harness/emit
 */

import { createHash } from 'node:crypto'

/**
 * 把字符串渲染成 YAML 标量（单引号风格，YAML 里单引号内只需转义单引号本身）。
 *
 * 为什么用单引号而不是双引号：YAML 单引号串里**不需要**处理反斜杠，
 * 而 Windows 路径全是反斜杠——用双引号会让 `C:\Users` 变成转义序列错误。
 *
 * @param {string} value
 * @returns {string}
 */
export function yamlScalar(value) {
  const text = String(value)
  // 简单安全的场景不用引号：字母数字、空格、常见路径字符，且不以特殊符号开头。
  const safe = /^[A-Za-z0-9_./\\:-][A-Za-z0-9_./\\: -]*$/.test(text) &&
    !/^[\s]|[\s]$/.test(text) &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(text) &&
    !/^[-?:,[\]{}#&*!|>'"%@`]/.test(text)
  if (safe && text.length > 0) return text
  return `'${text.replace(/'/g, "''")}'`
}

/**
 * 计算内容的 sha256（进 manifest 供对账）。
 *
 * @param {string} text
 * @returns {string}
 */
export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 生成 `cordis.patch.yml`。
 *
 * @param {object} options
 * @param {Record<string, any>} options.profile
 * @param {string} options.serverEntry MCP 服务的入口脚本绝对路径。
 * @param {string} options.nodeBinary node 可执行文件绝对路径。
 * @param {string} options.home 数据根（`MEMORY_HOME`）。
 * @param {string} [options.transport]
 * @returns {{ kind: string, content: string, sha256: string, pathHint: string }}
 */
export function emitCordisPatch(options) {
  const { profile } = options
  const entry = profile.entry
  const transport = options.transport ?? profile.defaults.transport

  const lines = [
    '# 由 @level0000x/memory-mcp 生成 —— 不要手改。',
    '# 重新生成：level-memory-mcp adapt dsh --profile <name>',
    `# profile: ${profile.id} (tier ${profile.tier})`,
    '',
    '- id: ' + yamlScalar(entry.id),
    '  name: ' + yamlScalar(entry.plugin),
    '  config:',
    '    serverName: ' + yamlScalar(entry.serverName),
    '    transport: ' + yamlScalar(transport),
    '    command: ' + yamlScalar(options.nodeBinary),
    '    args:',
    '      - ' + yamlScalar(options.serverEntry),
    '    env:',
    '      MEMORY_HOME: ' + yamlScalar(options.home),
    '    toolCallTimeoutMs: ' + String(profile.defaults.toolCallTimeoutMs),
  ]
  const content = `${lines.join('\n')}\n`
  return {
    kind: 'cordis-patch',
    content,
    sha256: sha256(content),
    pathHint: 'cordis.patch.yml',
  }
}

/**
 * 生成安装清单（manifest）—— doctor 对账的依据。
 *
 * @param {object} options
 * @param {Record<string, any>} options.profile
 * @param {string[]} options.artifactKinds
 * @param {Record<string, string>} options.artifactHashes kind → sha256
 * @param {string} options.home
 * @param {string} options.serverEntry
 * @param {string} options.nodeBinary
 * @param {string} options.targetPath
 * @param {string | null} options.targetBeforeSha256
 * @param {string} options.generatedAt
 * @returns {{ kind: string, content: string, sha256: string, pathHint: string }}
 */
export function emitManifest(options) {
  /** @type {Record<string, unknown>} */
  const manifest = {
    schemaVersion: 1,
    profile: options.profile.id,
    profileTier: options.profile.tier,
    serverName: options.profile.entry.serverName,
    generatedAt: options.generatedAt,
    nodeBinary: options.nodeBinary,
    serverEntry: options.serverEntry,
    home: options.home,
    targetPath: options.targetPath,
    targetBeforeSha256: options.targetBeforeSha256,
    artifacts: options.artifactKinds.map((kind) => ({ kind, sha256: options.artifactHashes[kind] })),
  }
  const content = `${JSON.stringify(manifest, null, 2)}\n`
  return { kind: 'manifest', content, sha256: sha256(content), pathHint: 'manifest.json' }
}

/**
 * 编译 profile 的全部产物。
 *
 * @param {object} options
 * @param {Record<string, any>} options.profile
 * @param {string} options.serverEntry
 * @param {string} options.nodeBinary
 * @param {string} options.home
 * @param {string} options.targetPath
 * @param {string | null} [options.targetBeforeSha256]
 * @param {string} [options.generatedAt]
 * @returns {{ artifacts: { kind: string, content: string, sha256: string, pathHint: string }[] }}
 */
export function compileArtifacts(options) {
  const patch = emitCordisPatch({
    profile: options.profile,
    serverEntry: options.serverEntry,
    nodeBinary: options.nodeBinary,
    home: options.home,
  })
  const manifest = emitManifest({
    profile: options.profile,
    artifactKinds: [patch.kind],
    artifactHashes: { [patch.kind]: patch.sha256 },
    home: options.home,
    serverEntry: options.serverEntry,
    nodeBinary: options.nodeBinary,
    targetPath: options.targetPath,
    targetBeforeSha256: options.targetBeforeSha256 ?? null,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
  })
  return { artifacts: [patch, manifest] }
}
