/**
 * 门面集成测试 —— 验证 config / backend / 观测 / 审计 能正确装配起来。
 *
 * 这层测试不需要 DSH 实例：`MemoryFacade` 刻意不接触任何宿主 API。
 * 它测的是"装配顺序"与"故障降级"，这两件事最容易在集成时出错。
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryFacade } from '../../src/host/facade.js'
import { parseYamlLite, validate, DEFAULT_CONFIG, renderTemplate } from '../../src/host/config.js'

/** @type {string} */
let dataDir
/** @type {MemoryFacade | null} */
let facade

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-level-memory-'))
  facade = null
})

afterEach(() => {
  facade?.stop()
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 文件可能仍被短暂持有；清理失败不影响测试结论。
  }
})

describe('配置：首次启动', () => {
  test('配置文件不存在时写出模板且不失败', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const configPath = join(dataDir, 'config.yaml')
    assert.equal(existsSync(configPath), true, 'a default config template must be written')
    const content = readFileSync(configPath, 'utf8')
    assert.match(content, /features:/)
    assert.match(content, /rTakeover/)
  })

  test('默认配置下只有自动抽取开启，其余五项增强关闭', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const features = /** @type {Record<string, { enabled: boolean }>} */ (instance.config.current.features)
    // llmExtraction 默认开启：记忆写入对模型无感、由系统自动完成，
    // 这是核心行为而不是可选增强。
    assert.equal(features.llmExtraction.enabled, true, 'automatic extraction must be on by default')
    for (const name of ['rTakeover', 'pPin', 'embeddingApi', 'embeddingLocal', 'decay']) {
      assert.equal(features[name].enabled, false, `${name} must default to disabled`)
    }
  })

  test('默认档不依赖任何外部服务（recall tier = fts）', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    assert.equal(/** @type {any} */ (instance.config.current.recall).tier, 'fts')
  })
})

describe('配置：热更新与降级', () => {
  test('改配置文件后 reload 生效', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const configPath = join(dataDir, 'config.yaml')
    writeFileSync(
      configPath,
      ['version: 1', 'injection:', '  slot:', '    maxTokensTotal: 4096'].join('\n'),
      'utf8',
    )
    const next = instance.config.reload()
    assert.equal(/** @type {any} */ (next.injection).slot.maxTokensTotal, 4096)
  })

  test('类型错误降级为默认值并记录 issue，不整体失效', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const configPath = join(dataDir, 'config.yaml')
    writeFileSync(
      configPath,
      ['version: 1', 'injection:', '  slot:', '    maxTokensTotal: not-a-number'].join('\n'),
      'utf8',
    )
    instance.config.reload()
    // 本次 reload 有 error，因此保留旧配置；但 issues 必须可见。
    const described = instance.config.describe()
    // 只看 error/warning：`info` 级是"模板新增字段提示"，与本次断言无关。
    const actionable = described.issues.filter((issue) => issue.level !== 'info' && issue.path !== 'version')
    assert.ok(actionable.length > 0, 'the invalid field must be reported')
    assert.equal(actionable[0].path, 'injection.slot.maxTokensTotal')
  })

  test('语法错误不会让插件崩溃', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const configPath = join(dataDir, 'config.yaml')
    writeFileSync(configPath, ['version: 1', 'injection:', '   bad_indent: 1'].join('\n'), 'utf8')
    assert.doesNotThrow(() => instance.config.reload())
    assert.ok(instance.config.describe().issues.length > 0)
  })

  test('未识别的键只是 warning，不阻断', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const configPath = join(dataDir, 'config.yaml')
    writeFileSync(configPath, ['version: 1', 'unknownTopLevel: 1'].join('\n'), 'utf8')
    const next = instance.config.reload()
    assert.ok(next !== undefined)
    // 过滤掉 info（模板新增字段提示），只验证"未识别键"这一条。
    const issues = instance.config.describe().issues.filter((issue) => issue.level !== 'info' && issue.path !== 'version')
    assert.equal(issues.length, 1)
    assert.equal(issues[0].level, 'warning')
    assert.equal(issues[0].path, 'unknownTopLevel')
  })
})

describe('门面：装配', () => {
  test('启动后数据库可用', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    assert.ok(instance.memory !== null, 'memory service must be available')
    assert.equal(instance.describe().storage.state, 'ok')
  })

  test('记忆可写入与召回', async () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    instance.workspaceKey = '/w'
    instance.sessionKey = 's1'
    instance.memory.store_memory({ body: '用户偏好中文回答', kind: 'preference' })
    const result = await instance.memory.recall({ query: '中文', scope: 'workspace', scopeKey: '/w', k: 5 })
    assert.equal(result.hits.length, 1)
  })

  test('审计链初始化并可用', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const described = instance.describe()
    const auditor = /** @type {any} */ (described).auditor
    assert.equal(auditor.enabled, true)
    assert.ok(existsSync(join(dataDir, 'audit', 'audit.log.jsonl')))
  })

  test('stop 之后可重复调用（幂等）', () => {
    const instance = new MemoryFacade({ dataDir })
    instance.start()
    instance.stop()
    assert.doesNotThrow(() => instance.stop())
  })

  test('数据库打不开时降级为 unavailable 而不是抛错', () => {
    // 用一个非法路径模拟数据库打不开。
    const instance = new MemoryFacade({
      dataDir,
      configPath: join(dataDir, 'config.yaml'),
    })
    instance.start()
    instance.stop()
    // 直接把数据目录换成一个文件路径，制造打开失败。
    const blocked = join(dataDir, 'blocked')
    writeFileSync(blocked, 'not a directory', 'utf8')
    const broken = new MemoryFacade({ dataDir: blocked })
    assert.doesNotThrow(() => broken.start())
    const described = broken.describe()
    assert.equal(described.storage.state, 'unavailable')
    broken.stop()
  })
})

describe('YAML 解析器', () => {
  test('嵌套映射', () => {
    const result = parseYamlLite(['a:', '  b:', '    c: 1'].join('\n'))
    assert.deepEqual(result, { value: { a: { b: { c: 1 } } } })
  })

  test('行内数组', () => {
    const result = parseYamlLite('list: [1, 2, 3]')
    assert.deepEqual(result, { value: { list: [1, 2, 3] } })
  })

  test('块数组', () => {
    const result = parseYamlLite(['items:', '  - a', '  - b'].join('\n'))
    assert.deepEqual(result, { value: { items: ['a', 'b'] } })
  })

  test('布尔与 null', () => {
    const result = parseYamlLite(['a: true', 'b: false', 'c: null'].join('\n'))
    assert.deepEqual(result, { value: { a: true, b: false, c: null } })
  })

  test('注释被剥离，但引号内的 # 保留', () => {
    const result = parseYamlLite(["a: 'value # not a comment'  # real comment"].join('\n'))
    assert.deepEqual(result, { value: { a: 'value # not a comment' } })
  })

  test('制表符缩进被明确拒绝（而不是静默错解）', () => {
    const result = parseYamlLite('a:\n\tb: 1')
    assert.ok('error' in result, 'tab indentation must be rejected explicitly')
  })

  test('模板本身能被解析并通过校验', () => {
    const parsed = parseYamlLite(renderTemplate())
    assert.ok(!('error' in parsed), 'error' in parsed ? parsed.error : '')
    const issues = []
    const merged = validate(
      /** @type {Record<string, unknown>} */ (structuredClone({ ...DEFAULT_CONFIG, ...parsed.value })),
      issues,
    )
    assert.deepEqual(issues, [])
    assert.ok(merged !== undefined)
  })
})

describe('配置：升级提示', () => {
  test('旧配置文件缺模板新字段时给出一条 info（不报错）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-upgrade-'))
    try {
      // 模拟旧模板：embeddingLocal 只有 enabled 与 model，缺 dim/sha256/vectorWeight。
      writeFileSync(
        join(dir, 'config.yaml'),
        ['version: 1', 'features:', '  embeddingLocal:', '    enabled: false', '    model: bge-small-zh-v1.5'].join('\n'),
        'utf8',
      )
      const instance = new MemoryFacade({ dataDir: dir })
      instance.start()
      try {
        const issues = instance.config.describe().issues
        const info = issues.filter((issue) => issue.level === 'info')
        assert.equal(info.length, 1, 'a missing-key hint must be reported exactly once')
        assert.match(info[0].message, /absent in your file/)
        // **关键**：缺字段不是错误——功能必须正常，且用默认值补齐。
        assert.equal(issues.filter((issue) => issue.level === 'error').length, 0)
        const local = /** @type {any} */ (instance.config.current.features).embeddingLocal
        assert.equal(local.sha256, '')
        assert.equal(local.vectorWeight, 0.7)
      } finally {
        instance.stop()
      }
    } finally {
      // Windows 上 sqlite 文件可能仍被短暂持有；清理失败不影响断言结论。
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('配置完整时不给升级提示', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-upgrade2-'))
    try {
      // 首次启动写出完整模板，然后重新 load 应当没有 info。
      const instance = new MemoryFacade({ dataDir: dir })
      instance.start()
      instance.config.reload()
      const info = instance.config.describe().issues.filter((issue) => issue.level === 'info')
      assert.equal(info.length, 0, 'a freshly generated template must not trigger the upgrade hint')
      instance.stop()
    } finally {
      // Windows 上 sqlite 文件可能仍被短暂持有；清理失败不影响断言结论。
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})

describe('装配顺序（真实 bug 回归）', () => {
  /** 一个最小的假流：返回给定 JSON。 */
  const fakeStream = (payload) => async function* () {
    yield { kind: 'text-delta', delta: payload }
    yield { kind: 'finish' }
  }

  test('能力在 start() 之前注入时，llmExtraction 激活为 ok', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-order-'))
    try {
      const instance = new MemoryFacade({ dataDir: dir, log: () => {} })
      // **必须**在 start 之前注入——这正是 bug 的形态：
      // 先 start 会让 llmExtraction 在激活那一刻发现"没有模型调用能力"，
      // 之后永远不会重新激活。
      instance.setHostCapabilities({ llmStream: fakeStream('{"items":[]}') })
      instance.start()
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(
        instance.describe().features.llmExtraction.state,
        'ok',
        'capabilities injected before start() must be visible to feature activation',
      )
      instance.stop()
    } finally {
      // Windows 上 sqlite 文件可能仍被短暂持有；清理失败不影响断言结论。
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('能力在 start() 之后注入时，重新激活让 llmExtraction 变成 ok', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-order2-'))
    try {
      const instance = new MemoryFacade({ dataDir: dir, log: () => {} })
      instance.start()
      await new Promise((resolve) => setTimeout(resolve, 200))
      const before = instance.describe().features.llmExtraction.state
      assert.equal(before, 'unavailable', 'without a stream the extractor cannot activate')

      // 晚到的能力：注入后必须重新激活，否则永远停在 unavailable。
      instance.setHostCapabilities({ llmStream: fakeStream('{"items":[]}') })
      await instance.reactivateFeatures()
      assert.equal(
        instance.describe().features.llmExtraction.state,
        'ok',
        'a late capability injection must reactivate features, not leave them stuck',
      )
      instance.stop()
    } finally {
      // Windows 上 sqlite 文件可能仍被短暂持有；清理失败不影响断言结论。
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('setPreambleReorderer 会触发重新激活（pPin 需要晚到的入口）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-order3-'))
    try {
      const instance = new MemoryFacade({ dataDir: dir, log: () => {} })
      instance.start()
      await new Promise((resolve) => setTimeout(resolve, 200))
      // 先打开 pPin，再注入重注册入口。
      instance.config.current.features.pPin = { enabled: true, position: 'front', excludeSections: [] }
      await instance.reactivateFeatures()
      assert.equal(instance.describe().features.pPin.state, 'degraded', 'without a reorderer pPin can only observe')

      let seenOrder = null
      instance.setPreambleReorderer(async (order) => {
        seenOrder = order
        return { ok: true }
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(instance.describe().features.pPin.state, 'ok')
      assert.equal(seenOrder, -999, 'pPin must move the preamble to the pinned order')
      instance.stop()
    } finally {
      // Windows 上 sqlite 文件可能仍被短暂持有；清理失败不影响断言结论。
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})

describe('配置：版本迁移提示', () => {
  test('旧版本配置文件给出警告并说明哪些默认值不会生效', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mig-'))
    try {
      // 真实的旧配置形态：version 1 + 旧模板写下的 llmExtraction: false。
      writeFileSync(
        join(dir, 'config.yaml'),
        ['version: 1', 'features:', '  llmExtraction:', '    enabled: false', '    reuseRoute: true'].join('\n'),
        'utf8',
      )
      const instance = new MemoryFacade({ dataDir: dir })
      instance.start()
      try {
        const issues = instance.config.describe().issues
        const migration = issues.find((issue) => issue.path === 'version')
        assert.ok(migration !== undefined, 'a stale config version must be reported')
        assert.equal(migration.level, 'warning')
        // 必须**点名**哪些项不会生效，否则用户不知道该改什么。
        assert.match(migration.message, /features\.llmExtraction\.enabled/)
        assert.match(migration.message, /will NOT take effect/)
        // **不自动改写**：用户文件里的值继续生效，这是刻意的。
        assert.equal(instance.config.current.features.llmExtraction.enabled, false)
      } finally {
        instance.stop()
      }
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('新版本配置不给迁移提示', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mig2-'))
    try {
      const instance = new MemoryFacade({ dataDir: dir })
      instance.start()
      instance.config.reload()
      const issues = instance.config.describe().issues
      assert.equal(issues.some((issue) => issue.path === 'version'), false)
      instance.stop()
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})
