/**
 * 采集分类与内容消毒的测试。
 *
 * ## 这组测试要证明什么
 *
 * 抽取的输入质量决定记忆质量。这里有两件事必须钉住：
 *
 *   1. **来源标签正确**：模型靠标签判断"这是用户要求的"还是"这是文件里
 *      碰巧写着的一句话"。标签错了，抽取就会把工具输出当成偏好。
 *   2. **凭据不外泄**：记忆会进 prompt、进 sqlite、进审计日志。一条 API key
 *      漏进去就沿着整条链散开。
 *
 * 另外还有一条不是"判断"而是"自反馈"的排除：我们自己注入的记忆快照不能
 * 作为抽取输入。它必须被**精确剥离**（保留同一快照里别人的内容）。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_SINGLE_TOOL_CHARS,
  TurnTranscript,
  classifySource,
  isOwnMemorySnapshot,
  toolOutcome,
  visibleText,
} from '../../src/host/transcript.js'
import {
  findOwnSection,
  isPureCredential,
  redactSecrets,
  stripOwnSections,
} from '../../src/features/shared/sanitize.js'

// ══════════════════════════════════════════════════════════════════
// 来源分类
// ══════════════════════════════════════════════════════════════════

describe('来源分类：把 DSH 的二十多种 source kind 归成采集类别', () => {
  test('真人输入归为 user', () => {
    assert.equal(classifySource('user'), 'user')
    assert.equal(classifySource('user-rpc'), 'user')
    // 审批与问答回复也是人的表态。
    assert.equal(classifySource('user-approval'), 'user')
    assert.equal(classifySource('user-question-reply'), 'user')
  })

  test('本代理发言归为 agent', () => {
    assert.equal(classifySource('model'), 'agent')
  })

  test('子代理与代理间消息归为 subagent', () => {
    assert.equal(classifySource('agent-message', 'relay'), 'subagent')
    assert.equal(classifySource('agent-message'), 'subagent')
    assert.equal(classifySource('team-message'), 'subagent')
    assert.equal(classifySource('subagent-settled'), 'subagent')
  })

  test('工具往返归为 tool（读取内容走这一路）', () => {
    assert.equal(classifySource('tool'), 'tool')
  })

  test('框架注入的上下文归为 context（保留给模型判断）', () => {
    for (const kind of ['runtime-context', 'working-directory', 'skill-invocation', 'goal', 'plan-mode', 'schedule']) {
      assert.equal(classifySource(kind), 'context', `${kind} must stay available as injected context`)
    }
  })

  test('compaction 检查点不作为抽取输入', () => {
    // 它是 S0 的输入，不是记忆素材。
    assert.equal(classifySource('compact-checkpoint'), null)
  })

  test('未知来源被收录而不是丢弃', () => {
    // 丢掉未知来源等于"宿主新增一种 kind，我们就静默停止学习"。
    assert.equal(classifySource('some-future-kind'), 'context')
    // 完全没有 source 时才不收（无法归类的空洞）。
    assert.equal(classifySource(undefined), null)
  })
})

// ══════════════════════════════════════════════════════════════════
// 自注入快照的剥离
// ══════════════════════════════════════════════════════════════════

describe('自注入快照：精确剥离而不是整条丢弃', () => {
  const ownNames = ['memory-digest', 'memory-state', 'memory-slot']

  test('识别出含我们自己段的快照', () => {
    const message = {
      source: {
        kind: 'runtime-context',
        sections: [
          { name: 'working-directory', text: 'cwd: /proj' },
          { name: 'memory-slot', text: '## 相关记忆\n- [fact] x' },
        ],
      },
    }
    assert.equal(isOwnMemorySnapshot(message, ownNames), true)
  })

  test('没有我们的段时不算自注入', () => {
    const message = {
      source: { kind: 'runtime-context', sections: [{ name: 'working-directory', text: 'cwd: /proj' }] },
    }
    assert.equal(isOwnMemorySnapshot(message, ownNames), false)
  })

  test('非 runtime-context 的不算', () => {
    const message = {
      source: { kind: 'user', sections: [{ name: 'memory-slot', text: 'x' }] },
    }
    assert.equal(isOwnMemorySnapshot(message, ownNames), false)
  })

  test('剥离后保留别人的内容（这是关键）', () => {
    const sections = [
      { name: 'working-directory', text: 'cwd: /proj' },
      { name: 'memory-slot', text: '## 相关记忆\n- [fact] 构建用 pnpm' },
      { name: 'memory-state', text: '**进行中**：迁移到 pnpm' },
    ]
    const snapshot = [sections[0].text, sections[1].text, sections[2].text].join('\n\n')
    const { text, stripped } = stripOwnSections(sections, ownNames, snapshot)

    assert.deepEqual(stripped.sort(), ['memory-slot', 'memory-state'])
    assert.match(text, /cwd: \/proj/, 'another plugin’s context must survive the strip')
    assert.equal(text.includes('构建用 pnpm'), false, 'our own memory text must not be fed back')
    assert.equal(text.includes('迁移到 pnpm'), false)
  })

  test('全是我们的段时结果为空（调用方据此跳过）', () => {
    const sections = [{ name: 'memory-slot', text: '## 相关记忆\n- x' }]
    const { text, stripped } = stripOwnSections(sections, ownNames, sections[0].text)
    assert.equal(text, '')
    assert.deepEqual(stripped, ['memory-slot'])
  })

  test('sections 缺失时原样返回正文', () => {
    const { text, stripped } = stripOwnSections(undefined, ownNames, '随手一段正文')
    assert.equal(text, '随手一段正文')
    assert.deepEqual(stripped, [])
  })

  test('findOwnSection 返回第一段命中的', () => {
    const found = findOwnSection(
      [{ name: 'memory-digest', text: '摘要' }, { name: 'memory-slot', text: '槽' }],
      ownNames,
    )
    assert.equal(found?.name, 'memory-digest')
  })

  test('findOwnSection 对畸形输入返回 null', () => {
    assert.equal(findOwnSection(null, ownNames), null)
    assert.equal(findOwnSection([], ownNames), null)
    assert.equal(findOwnSection([{ name: 123 }], ownNames), null)
  })
})

// ══════════════════════════════════════════════════════════════════
// 脱敏
// ══════════════════════════════════════════════════════════════════

describe('脱敏：凭据不进入记忆库', () => {
  test('过滤 OpenAI 风格密钥', () => {
    const { text, hits } = redactSecrets('调用时用 sk-abcdefghijklmnopqrstuvwx 这个 key')
    assert.equal(text.includes('sk-abcdefghijklmnopqrstuvwx'), false)
    assert.match(text, /\[已过滤:api-key\]/)
    assert.ok(hits.includes('api-key'))
  })

  test('过滤 GitHub token', () => {
    const { text } = redactSecrets('token: ghp_abcdefghijklmnopqrstuvwxyz012345')
    assert.equal(text.includes('ghp_'), false)
  })

  test('过滤 AWS access key', () => {
    const { text } = redactSecrets('AKIAIOSFODNN7EXAMPLE')
    assert.equal(text.includes('AKIAIOSFODNN7EXAMPLE'), false)
  })

  test('过滤 JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const { text } = redactSecrets(`Authorization: Bearer ${jwt}`)
    assert.equal(text.includes('eyJhbGciOiJIUzI1NiJ9'), false)
  })

  test('过滤 PEM 私钥块（跨多行）', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAA\n-----END RSA PRIVATE KEY-----'
    const { text, hits } = redactSecrets(`配置如下：\n${pem}\n完成`)
    assert.equal(text.includes('MIIEow'), false)
    assert.match(text, /\[已过滤:private-key\]/)
    assert.ok(hits.includes('private-key'))
  })

  test('过滤赋值形态的密码', () => {
    const { text } = redactSecrets('password=SuperSecret123')
    assert.equal(text.includes('SuperSecret123'), false)
  })

  test('过滤 18 位身份证与 11 位手机号', () => {
    const { text } = redactSecrets('身份证 110101199003071234，手机 13800138000')
    assert.equal(text.includes('110101199003071234'), false)
    assert.equal(text.includes('13800138000'), false)
  })

  test('正常文本不被改动', () => {
    const original = '构建用 pnpm，测试用 node --test'
    const { text, hits } = redactSecrets(original)
    assert.equal(text, original)
    assert.deepEqual(hits, [])
  })

  test('多次调用结果一致（没有正则状态泄漏）', () => {
    // 带 g 标志的正则是**有状态**的：复用同一实例会让第二次从上次的
    // lastIndex 继续，静默漏掉前半段。这条测试钉住"每次都新建实例"。
    const input = 'sk-abcdefghijklmnopqrstuvwx 与 sk-zyxwvutsrqponmlkjihgfedc'
    const first = redactSecrets(input)
    const second = redactSecrets(input)
    assert.equal(first.text, second.text)
    assert.equal(first.text.includes('sk-abcdefghijklmnopqrstuvwx'), false)
    assert.equal(first.text.includes('sk-zyxwvutsrqponmlkjihgfedc'), false)
  })

  test('空输入安全', () => {
    assert.deepEqual(redactSecrets(''), { text: '', hits: [] })
    assert.deepEqual(redactSecrets(/** @type {any} */ (null)), { text: '', hits: [] })
  })
})

describe('纯凭据消息：整条跳过而不是替换', () => {
  test('只有一个密钥的消息是纯凭据', () => {
    assert.equal(isPureCredential('sk-abcdefghijklmnopqrstuvwx'), true)
  })

  test('带说明的密钥不算纯凭据（说明那部分有价值）', () => {
    assert.equal(
      isPureCredential('这个 key 用于生产环境，30 秒过期：sk-abcdefghijklmnopqrstuvwx'),
      false,
    )
  })

  test('没有凭据的文本不是纯凭据', () => {
    assert.equal(isPureCredential('构建用 pnpm'), false)
  })

  test('超长文本不判为纯凭据（避免误杀正常内容）', () => {
    assert.equal(isPureCredential(`${'x'.repeat(200)} sk-abcdefghijklmnopqrstuvwx`), false)
  })

  test('空文本不是纯凭据', () => {
    assert.equal(isPureCredential(''), false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 采集器
// ══════════════════════════════════════════════════════════════════

describe('采集器：各类来源分别记账、分别封顶', () => {
  test('五类内容都能采集并带标签', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('以后都用 pnpm')
    transcript.addAssistant('好的')
    transcript.addSubagent('调研结论：electron-store 更合适', 'relay')
    transcript.addTool('read', '文件内容……', false)
    transcript.addContext('cwd: /proj', 'working-directory')

    const rendered = transcript.render()
    assert.match(rendered, /\[user\]/)
    assert.match(rendered, /\[agent\]/)
    assert.match(rendered, /\[subagent relay\]/)
    assert.match(rendered, /\[tool\]/)
    assert.match(rendered, /\[injected-context working-directory\]/)
  })

  test('一类挤爆预算不影响其他类别', () => {
    const transcript = new TurnTranscript()
    // 用大量工具输出把 tool 预算吃满。
    for (let index = 0; index < 200; index += 1) {
      transcript.addTool('read', 'x'.repeat(MAX_SINGLE_TOOL_CHARS))
    }
    assert.ok(transcript.dropped > 0, 'tool overflow must be counted')
    // 用户消息仍有位置。
    assert.equal(transcript.addUser('这条必须能进来'), true)
    assert.ok(transcript.used.user > 0)
  })

  test('未知类别被拒绝（不污染记账）', () => {
    const transcript = new TurnTranscript()
    assert.equal(transcript.add(/** @type {any} */ ('nonsense'), '文本'), false)
    assert.equal(transcript.entries.length, 0)
  })

  test('describe 报告各类用量与自注入剥离次数', () => {
    const transcript = new TurnTranscript()
    transcript.addUser('abc')
    transcript.ownSnapshotStripped = 2
    const described = transcript.describe()
    assert.equal(described.used.user, 3)
    assert.equal(described.ownSnapshotStripped, 2)
    assert.ok(typeof described.chars === 'number')
  })
})
