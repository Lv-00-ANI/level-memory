/**
 * harness 层测试 —— profile 校验、产物编译、安装合并、doctor 七项。
 *
 * 重点在**安装的安全性**：合并而非覆盖、幂等、可回滚。
 * 这三条做错会直接毁掉用户的 harness 配置。
 *
 * @module test/harness/harness.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DSH_PROFILE,
  capacityOf,
  loadProfile,
  renderToolName,
  validateProfile,
} from '../../src/harness/profile.js'
import { compileArtifacts, emitCordisPatch, sha256, yamlScalar } from '../../src/harness/emit.js'
import {
  fileFingerprint,
  install,
  stripManagedBlock,
  uninstall,
  wrapManagedBlock,
  } from '../../src/harness/install.js'
import { checkToolNames, runDoctor } from '../../src/harness/doctor.js'
import { McpServer } from '../../src/server/jsonrpc.js'

/** @type {string} */
let dir

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-harness-'))
})

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

// ══════════════════════════════════════════════════════════════════
// profile 校验
// ══════════════════════════════════════════════════════════════════

describe('validateProfile：严格，因为它是安装的输入', () => {
  test('内建 DSH profile 合法', () => {
    assert.deepEqual(validateProfile(DSH_PROFILE), [])
  })

  test('非对象被拒', () => {
    assert.deepEqual(validateProfile(null), ['profile must be a JSON object'])
    assert.deepEqual(validateProfile([]), ['profile must be a JSON object'])
  })

  test('schemaVersion 必须为 1', () => {
    const issues = validateProfile({ ...DSH_PROFILE, schemaVersion: 2 })
    assert.ok(issues.some((issue) => issue.includes('schemaVersion')))
  })

  test('未知 tier 被拒', () => {
    const issues = validateProfile({ ...DSH_PROFILE, tier: 'T9' })
    assert.ok(issues.some((issue) => issue.includes('tier')))
  })

  test('未知 discovery 被拒', () => {
    const profile = structuredClone(DSH_PROFILE)
    profile.capabilities.discovery = 'magic'
    assert.ok(validateProfile(profile).some((issue) => issue.includes('discovery')))
  })

  test('toolNaming.pattern 必须含 {tool}', () => {
    const profile = structuredClone(DSH_PROFILE)
    profile.capabilities.toolNaming.pattern = 'mcp__{server}'
    assert.ok(validateProfile(profile).some((issue) => issue.includes('{tool}')))
  })

  test('targets 不能为空', () => {
    const profile = structuredClone(DSH_PROFILE)
    profile.targets = []
    assert.ok(validateProfile(profile).some((issue) => issue.includes('targets')))
  })

  test('serverName 限字符集', () => {
    const profile = structuredClone(DSH_PROFILE)
    profile.entry.serverName = 'bad name!'
    assert.ok(validateProfile(profile).some((issue) => issue.includes('serverName')))
  })
})

describe('loadProfile：读文件并校验', () => {
  test('合法文件能读', () => {
    const path = join(dir, 'profile.json')
    writeFileSync(path, JSON.stringify(DSH_PROFILE), 'utf8')
    assert.equal(loadProfile(path).id, 'dsh')
  })

  test('文件不存在给出明确错误', () => {
    assert.throws(() => loadProfile(join(dir, 'nope.json')), /cannot read profile/)
  })

  test('坏 JSON 给出明确错误', () => {
    const path = join(dir, 'bad.json')
    writeFileSync(path, '{not json', 'utf8')
    assert.throws(() => loadProfile(path), /is not valid JSON/)
  })

  test('校验失败时列出全部问题', () => {
    const path = join(dir, 'invalid.json')
    writeFileSync(path, JSON.stringify({ schemaVersion: 9, id: '' }), 'utf8')
    assert.throws(() => loadProfile(path), /is invalid/)
  })
})

describe('renderToolName 与 capacityOf', () => {
  test('按 pattern 拼工具名', () => {
    assert.equal(renderToolName(DSH_PROFILE, 'memory_search'), 'mcp__memory__memory_search')
  })

  test('超长工具名报错（提前发现，而不是等宿主拒绝）', () => {
    const profile = structuredClone(DSH_PROFILE)
    profile.capabilities.toolNaming.maxLen = 10
    assert.throws(() => renderToolName(profile, 'memory_search'), /exceeds the harness limit/)
  })

  test('capacityOf 把 profile 翻译成编译器认识的能力位', () => {
    const capacity = capacityOf(DSH_PROFILE)
    assert.equal(capacity.tools, true)
    assert.equal(capacity.instructions, true)
    assert.equal(capacity.systemPromptSegment, false, 'MCP has no system prompt channel')
    assert.equal(capacity.runtimeContext, false)
    assert.equal(capacity.usage, false, 'MCP cannot see provider usage')
  })

  test('checkToolNames 报告不合规的名字', () => {
    const profile = structuredClone(DSH_PROFILE)
    profile.capabilities.toolNaming.maxLen = 5
    // 两个名字都超长（`x` 拼上前缀后也超过 5），所以是两个问题。
    const result = checkToolNames(profile, ['memory_search', 'x'])
    assert.equal(result.ok, false)
    assert.equal(result.problems.length, 2)
  })

  test('checkToolNames 对合规名字返回 ok', () => {
    assert.equal(checkToolNames(DSH_PROFILE, ['memory_search']).ok, true)
  })
})

// ══════════════════════════════════════════════════════════════════
// YAML 转义
// ══════════════════════════════════════════════════════════════════

describe('yamlScalar：Windows 路径与特殊字符必须安全', () => {
  test('普通标识符不加引号', () => {
    assert.equal(yamlScalar('memory-mcp'), 'memory-mcp')
  })

  test('Windows 路径不需要转义（单引号规则下反斜杠是字面量）', () => {
    const rendered = yamlScalar('C:\\Users\\xingg\\data')
    assert.equal(rendered.includes('\\\\'), false, 'backslashes must not be doubled')
    assert.ok(rendered.length > 0)
  })

  test('含单引号的字符串用双写转义', () => {
    assert.equal(yamlScalar("it's here"), "'it''s here'")
  })

  test('看起来像布尔的字符串必须加引号', () => {
    assert.equal(yamlScalar('true'), "'true'")
    assert.equal(yamlScalar('null'), "'null'")
  })

  test('空串加引号', () => {
    assert.equal(yamlScalar(''), "''")
  })

  test('前导特殊字符加引号', () => {
    assert.equal(yamlScalar('#comment'), "'#comment'")
  })
})

// ══════════════════════════════════════════════════════════════════
// 产物编译
// ══════════════════════════════════════════════════════════════════

describe('emitCordisPatch：产物内容与哈希', () => {
  /** 编译一次。 */
  function emit() {
    return emitCordisPatch({
      profile: DSH_PROFILE,
      serverEntry: 'C:\\repo\\bin\\server.js',
      nodeBinary: 'C:\\node\\node.exe',
      home: 'C:\\data\\memory',
    })
  }

  test('含 entry 的三个关键字段', () => {
    const { content } = emit()
    assert.ok(content.includes('id: memory-mcp'))
    assert.ok(content.includes('@deepseek-ai/dsh-mcp-client'))
    assert.ok(content.includes('serverName: memory'))
  })

  test('含启动命令与数据目录', () => {
    const { content } = emit()
    assert.ok(content.includes('node.exe'))
    assert.ok(content.includes('server.js'))
    assert.ok(content.includes('MEMORY_HOME'))
  })

  test('哈希稳定（同样输入同样哈希）', () => {
    assert.equal(emit().sha256, emit().sha256)
  })

  test('哈希随内容变化', () => {
    const a = emit()
    const b = emitCordisPatch({ profile: DSH_PROFILE, serverEntry: 'x', nodeBinary: 'y', home: 'z' })
    assert.notEqual(a.sha256, b.sha256)
  })

  test('sha256 是 64 位十六进制', () => {
    assert.match(sha256('x'), /^[0-9a-f]{64}$/)
  })
})

describe('compileArtifacts：patch + manifest', () => {
  test('产出两个产物，manifest 记录 patch 的哈希', () => {
    const { artifacts } = compileArtifacts({
      profile: DSH_PROFILE,
      serverEntry: 'C:\\repo\\bin\\server.js',
      nodeBinary: 'C:\\node\\node.exe',
      home: 'C:\\data',
      targetPath: 'C:\\profile\\cordis.patch.yml',
      generatedAt: '2026-10-27T00:00:00.000Z',
    })
    assert.equal(artifacts.length, 2)
    const patch = artifacts.find((artifact) => artifact.kind === 'cordis-patch')
    const manifest = artifacts.find((artifact) => artifact.kind === 'manifest')
    assert.ok(patch !== undefined && manifest !== undefined)
    const parsed = JSON.parse(manifest.content)
    assert.equal(parsed.artifacts[0].sha256, patch.sha256)
    assert.equal(parsed.profile, 'dsh')
  })
})

// ══════════════════════════════════════════════════════════════════
// 安装（最容易毁数据的地方）
// ══════════════════════════════════════════════════════════════════

describe('install：合并而非覆盖', () => {
  /** 一段用户已有的配置。 */
  const USER_CONTENT = `# 用户自己的配置
- id: my-other-plugin
  name: '@user/other'
  config:
    keep: me
`

  test('目标不存在时创建，只含我们的块', () => {
    const target = join(dir, 'cordis.patch.yml')
    const result = install({ targetPath: target, patchContent: '- id: memory-mcp\n  name: x\n' })
    assert.equal(result.written, true)
    const text = readFileSync(target, 'utf8')
    assert.ok(text.includes('# >>> level-memory (managed) >>>'))
    assert.ok(text.includes('# <<< level-memory (managed) <<<'))
  })

  test('**保留用户已有条目**（合并而非覆盖）', () => {
    const target = join(dir, 'cordis.patch.yml')
    writeFileSync(target, USER_CONTENT, 'utf8')
    install({ targetPath: target, patchContent: '- id: memory-mcp\n  name: x\n' })
    const text = readFileSync(target, 'utf8')
    assert.ok(text.includes('my-other-plugin'), 'the user entry must survive')
    assert.ok(text.includes('memory-mcp'))
  })

  test('幂等：装两次只有一个托管块', () => {
    const target = join(dir, 'cordis.patch.yml')
    const patch = '- id: memory-mcp\n  name: x\n'
    install({ targetPath: target, patchContent: patch })
    install({ targetPath: target, patchContent: patch })
    const text = readFileSync(target, 'utf8')
    assert.equal(text.split('# >>> level-memory (managed) >>>').length - 1, 1)
  })

  test('重装会替换旧块而不是叠加（改配置能生效）', () => {
    const target = join(dir, 'cordis.patch.yml')
    install({ targetPath: target, patchContent: '- id: memory-mcp\n  config:\n    a: 1\n' })
    install({ targetPath: target, patchContent: '- id: memory-mcp\n  config:\n    a: 2\n' })
    const text = readFileSync(target, 'utf8')
    assert.ok(text.includes('a: 2'))
    assert.equal(text.includes('a: 1'), false, 'the old block must be replaced, not stacked')
  })

  test('dry-run 不写文件', () => {
    const target = join(dir, 'cordis.patch.yml')
    const result = install({ targetPath: target, patchContent: '- id: memory-mcp\n', dryRun: true })
    assert.equal(result.dryRun, true)
    assert.equal(existsSync(target), false)
  })

  test('dry-run 返回将要写入的内容（可审查）', () => {
    const target = join(dir, 'cordis.patch.yml')
    const result = install({ targetPath: target, patchContent: '- id: memory-mcp\n', dryRun: true })
    assert.ok(result.after.includes('memory-mcp'))
  })
})

describe('uninstall：只移除自己的块', () => {
  test('移除托管块但保留用户条目', () => {
    const target = join(dir, 'cordis.patch.yml')
    writeFileSync(target, '- id: my-other-plugin\n  name: x\n', 'utf8')
    install({ targetPath: target, patchContent: '- id: memory-mcp\n  name: y\n' })
    const result = uninstall({ targetPath: target })
    assert.equal(result.removed, true)
    const text = readFileSync(target, 'utf8')
    assert.ok(text.includes('my-other-plugin'))
    assert.equal(text.includes('memory-mcp'), false)
  })

  test('文件只含我们的块时整个删除', () => {
    const target = join(dir, 'cordis.patch.yml')
    install({ targetPath: target, patchContent: '- id: memory-mcp\n  name: y\n' })
    uninstall({ targetPath: target })
    assert.equal(existsSync(target), false)
  })

  test('目标不存在时是空操作', () => {
    const result = uninstall({ targetPath: join(dir, 'nope.yml') })
    assert.equal(result.removed, false)
  })

  test('未装过时移除是空操作（不破坏用户文件）', () => {
    const target = join(dir, 'cordis.patch.yml')
    const original = '- id: user\n'
    writeFileSync(target, original, 'utf8')
    const result = uninstall({ targetPath: target })
    assert.equal(result.removed, false)
    assert.equal(readFileSync(target, 'utf8'), original)
  })
})

describe('块标记：找到我们那段比解析 YAML 可靠', () => {
  test('wrap 加标记', () => {
    const wrapped = wrapManagedBlock('- id: x\n')
    assert.ok(wrapped.startsWith('# >>> level-memory (managed) >>>'))
  })

  test('strip 幂等', () => {
    const original = '- id: user\n'
    const wrapped = `${original}\n${wrapManagedBlock('- id: x\n')}`
    const once = stripManagedBlock(wrapped)
    assert.equal(stripManagedBlock(once), once)
  })

  test('只有开始标记时保守地删到文件末尾', () => {
    const broken = '- id: user\n# >>> level-memory (managed) >>>\n- id: half\n'
    const stripped = stripManagedBlock(broken)
    assert.ok(stripped.includes('- id: user'))
    assert.equal(stripped.includes('half'), false)
  })

  test('fileFingerprint 报存在性与哈希', () => {
    const path = join(dir, 'f.txt')
    assert.equal(fileFingerprint(path).exists, false)
    writeFileSync(path, 'hello', 'utf8')
    const fingerprint = fileFingerprint(path)
    assert.equal(fingerprint.exists, true)
    assert.match(String(fingerprint.sha256), /^[0-9a-f]{64}$/)
  })
})

// ══════════════════════════════════════════════════════════════════
// doctor
// ══════════════════════════════════════════════════════════════════

describe('runDoctor：七项检查，skip 与 fail 必须分开', () => {
  /** 造一个已安装的目标文件。 */
  function installedTarget() {
    const target = join(dir, 'cordis.patch.yml')
    // 入口必须指向**真实存在**的文件：doctor 的 entry-file 检查会验证它。
    const entry = join(dir, 'server.js')
    writeFileSync(entry, '// entry\n', 'utf8')
    install({
      targetPath: target,
      patchContent: emitCordisPatch({
        profile: DSH_PROFILE,
        serverEntry: entry,
        nodeBinary: 'node.exe',
        home: 'data',
      }).content,
    })
    return target
  }

  test('全部通过时 ok=true', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    assert.equal(result.ok, true, JSON.stringify(result.checks))
    assert.ok(result.counts.pass >= 3, JSON.stringify(result.counts))
  })

  test('没有握手探针时记 skip（不是 pass）', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    const handshake = result.checks.find((item) => item.name === 'mcp-handshake')
    assert.equal(handshake?.status, 'skip')
  })

  test('提供握手探针时记 pass', async () => {
    const target = installedTarget()
    const result = await runDoctor({
      profile: DSH_PROFILE,
      targetPath: target,
      handshake: async () => ({ tools: ['memory_search', 'memory_write'] }),
    })
    const handshake = result.checks.find((item) => item.name === 'mcp-handshake')
    assert.equal(handshake?.status, 'pass')
  })

  test('握手探针报错时记 fail', async () => {
    const target = installedTarget()
    const result = await runDoctor({
      profile: DSH_PROFILE,
      targetPath: target,
      handshake: async () => {
        throw new Error('server did not start')
      },
    })
    assert.equal(result.ok, false)
    const handshake = result.checks.find((item) => item.name === 'mcp-handshake')
    assert.equal(handshake?.status, 'fail')
  })

  test('暴露零工具的握手算 fail（装了等于没装）', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target, handshake: async () => ({ tools: [] }) })
    const handshake = result.checks.find((item) => item.name === 'mcp-handshake')
    assert.equal(handshake?.status, 'fail')
  })

  test('目标文件缺失算 fail', async () => {
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: join(dir, 'nope.yml') })
    assert.equal(result.ok, false)
    assert.equal(result.checks.find((item) => item.name === 'target')?.status, 'fail')
  })

  test('目标存在但没有托管块算 fail', async () => {
    const target = join(dir, 'cordis.patch.yml')
    writeFileSync(target, '- id: user\n', 'utf8')
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    assert.equal(result.checks.find((item) => item.name === 'target')?.status, 'fail')
  })

  test('degraded 项列出做不到的能力（不假装）', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    const degraded = result.checks.find((item) => item.name === 'degraded')
    assert.equal(degraded?.status, 'pass')
    assert.ok(String(degraded?.detail).includes('systemPromptSegment'))
    assert.ok(String(degraded?.detail).includes('usage'))
  })

  test('YAML 解析器探针失败算 fail', async () => {
    const target = installedTarget()
    const result = await runDoctor({
      profile: DSH_PROFILE,
      targetPath: target,
      parseYaml: () => {
        throw new Error('bad indent at line 3')
      },
    })
    assert.equal(result.checks.find((item) => item.name === 'file-parse')?.status, 'fail')
  })

  test('dump-config 无 CLI 时记 skip', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    assert.equal(result.checks.find((item) => item.name === 'dump-config')?.status, 'skip')
  })

  test('九项检查都在', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    const names = result.checks.map((item) => item.name).sort()
    assert.deepEqual(names, [
      'degraded',
      'dump-config',
      'entry-file',
      'file-parse',
      'manifest',
      'mcp-handshake',
      'profile',
      'server-contract',
      'target',
    ])
  })
})

describe('进程内握手与真实 server 组合', () => {
  test('inProcessHandshake 能拿到工具清单', async () => {
    const server = new McpServer({
      serverName: 'memory',
      version: '0.1.0',
      instructions: 'x',
      tools: [
        { name: 'memory_search', description: 'd', inputSchema: { type: 'object' }, handler: async () => ({}) },
      ],
      resources: [],
      readResource: () => ({ uri: '', mimeType: '', text: '' }),
    })
    const { inProcessHandshake } = await import('../../src/harness/doctor.js')
    const result = await inProcessHandshake(server)
    assert.deepEqual(result.tools, ['memory_search'])
    assert.ok(typeof result.protocolVersion === 'string')
  })
})

describe('entry-file：装了一个指向不存在文件的服务，必须被发现', () => {
  test('入口不存在时 fail', async () => {
    const target = join(dir, 'cordis.patch.yml')
    install({
      targetPath: target,
      patchContent: emitCordisPatch({
        profile: DSH_PROFILE,
        serverEntry: join(dir, 'does-not-exist.js'),
        nodeBinary: 'node.exe',
        home: 'data',
      }).content,
    })
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    const entry = result.checks.find((item) => item.name === 'entry-file')
    assert.equal(entry?.status, 'fail')
    assert.equal(result.ok, false)
  })

  test('入口存在时 pass', async () => {
    const target = join(dir, 'cordis.patch.yml')
    const entry = join(dir, 'real.js')
    writeFileSync(entry, '// x\n', 'utf8')
    install({
      targetPath: target,
      patchContent: emitCordisPatch({
        profile: DSH_PROFILE,
        serverEntry: entry,
        nodeBinary: 'node.exe',
        home: 'data',
      }).content,
    })
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    assert.equal(result.checks.find((item) => item.name === 'entry-file')?.status, 'pass')
  })

  test('extractServerEntry 解析带单引号的路径', async () => {
    const { extractServerEntry } = await import('../../src/harness/doctor.js')
    const text = ['config:', '  args:', "    - 'C:\\a b\\server.js'", '    env:'].join('\n')
    assert.equal(extractServerEntry(text), 'C:\\a b\\server.js')
  })

  test('extractServerEntry 对没有 args 的文本返回 undefined（不抛错）', async () => {
    const { extractServerEntry } = await import('../../src/harness/doctor.js')
    assert.equal(extractServerEntry('config:\n  other: 1\n'), undefined)
  })
})

describe('server-contract：抓"虚报能力"', () => {
  /** 造一个已安装的目标文件。 */
  function installedTarget() {
    const target = join(dir, 'cordis.patch.yml')
    const entry = join(dir, 'server.js')
    writeFileSync(entry, '// entry\n', 'utf8')
    install({
      targetPath: target,
      patchContent: emitCordisPatch({
        profile: DSH_PROFILE,
        serverEntry: entry,
        nodeBinary: 'node.exe',
        home: 'data',
      }).content,
    })
    return target
  }

  test('内建 profile 通过（能力声明与实现一致）', async () => {
    const target = installedTarget()
    const result = await runDoctor({ profile: DSH_PROFILE, targetPath: target })
    const item = result.checks.find((entry) => entry.name === 'server-contract')
    assert.equal(item?.status, 'pass', item?.detail)
  })

  test('DSH 没有 hook 通道，profile 必须声明 false', () => {
    // 这条断言钉住一个具体的历史缺陷：早期 profile 把 hookContext 写成 true，
    // 那是从别的项目照抄的空头承诺。
    assert.equal(DSH_PROFILE.capabilities.channels.hookContext, false)
  })

  test('虚报 hookContext=true 会被抓出来', async () => {
    const target = installedTarget()
    const profile = structuredClone(DSH_PROFILE)
    profile.capabilities.channels.hookContext = true
    const result = await runDoctor({ profile, targetPath: target })
    const item = result.checks.find((entry) => entry.name === 'server-contract')
    assert.equal(item?.status, 'fail')
    assert.match(String(item?.detail), /hookContext/)
    assert.equal(result.ok, false)
  })

  test('serverName 超出 32 字符会被抓出来', async () => {
    const target = installedTarget()
    const profile = structuredClone(DSH_PROFILE)
    profile.entry.serverName = 'a'.repeat(33)
    const result = await runDoctor({ profile, targetPath: target })
    const item = result.checks.find((entry) => entry.name === 'server-contract')
    assert.equal(item?.status, 'fail')
    assert.match(String(item?.detail), /serverName/)
  })

  test('instructions 超出字节上限会被抓出来（会导致连接失败）', async () => {
    const target = installedTarget()
    const profile = structuredClone(DSH_PROFILE)
    profile.defaults.maxInstructionBytes = 10
    const result = await runDoctor({ profile, targetPath: target })
    const item = result.checks.find((entry) => entry.name === 'server-contract')
    assert.equal(item?.status, 'fail')
    assert.match(String(item?.detail), /over the host limit/)
  })


})

describe('内建 profile 与 profile.json 不得漂移', () => {
  test('两份定义逐字段一致', async () => {
    // 内建常量（不装配置也能跑）与磁盘上的 profile.json（可被用户改）是同一份
    // 语义的两个载体。它们一旦漂移，用户改的是 A、跑的是 B —— 最典型的静默失效。
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const { dirname, join } = await import('node:path')
    const here = dirname(fileURLToPath(import.meta.url))
    const file = JSON.parse(readFileSync(join(here, '..', '..', 'harnesses', 'dsh', 'profile.json'), 'utf8'))
    assert.deepEqual(file, JSON.parse(JSON.stringify(DSH_PROFILE)))
  })
})

describe('transport 声明只列真正实现的', () => {
  test('**声明的每一类传输都必须有实现**（而不是钉住某一类的有无）', () => {
    // 这条原来写的是「不声明 streamable-http」，因为当时它确实没有实现。
    // 现在实现了，于是那条断言变成了"要求这个能力永远不存在"——
    // 它会在正确的改动上红。
    //
    // 改成断言**不变量**：声明的每一项都在已实现集合里。这样以后加传输
    // 必须先有实现与测试，正是这条测试原本想守的东西。
    const implemented = new Set(['stdio', 'streamable-http'])
    const declared = DSH_PROFILE.capabilities.transport
    for (const transport of declared) {
      assert.ok(
        implemented.has(transport),
        `profile declares transport ${JSON.stringify(transport)} but nothing implements it`,
      )
    }
    // 反向：实现里有的一定要声明，否则用户配不出来。
    for (const transport of implemented) {
      assert.ok(
        declared.includes(transport),
        `transport ${JSON.stringify(transport)} is implemented but not declared`,
      )
    }
  })

  test('声明了 stdio（这是真的实现了的）', () => {
    assert.ok(DSH_PROFILE.capabilities.transport.includes('stdio'))
  })

  test('默认传输在声明清单里', () => {
    assert.ok(DSH_PROFILE.capabilities.transport.includes(DSH_PROFILE.defaults.transport))
  })

  test('server-contract 能抓出声明了未实现的传输', async () => {
    const target = join(dir, 'cordis.patch.yml')
    const entry = join(dir, 'server.js')
    writeFileSync(entry, '// entry\n', 'utf8')
    install({
      targetPath: target,
      patchContent: emitCordisPatch({
        profile: DSH_PROFILE,
        serverEntry: entry,
        nodeBinary: 'node.exe',
        home: 'data',
      }).content,
    })
    const profile = structuredClone(DSH_PROFILE)
    // 用一个**真的没有实现**的传输名。原先这里塞的是 `streamable-http`，
    // 那时它没实现所以测试红；现在实现了，塞它反而**测不出**任何东西。
    profile.capabilities.transport.push('sse')
    const result = await runDoctor({ profile, targetPath: target })
    const item = result.checks.find((check_) => check_.name === 'server-contract')
    assert.equal(item?.status, 'fail')
    assert.match(String(item?.detail), /sse/)
  })
})
