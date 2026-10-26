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
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-memory-'))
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

  test('默认配置下六项增强全部关闭', () => {
    const instance = new MemoryFacade({ dataDir })
    facade = instance
    instance.start()
    const features = /** @type {Record<string, { enabled: boolean }>} */ (instance.config.current.features)
    for (const name of ['rTakeover', 'pPin', 'embeddingApi', 'embeddingLocal', 'llmExtraction', 'decay']) {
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
    assert.ok(described.issues.length > 0, 'the invalid field must be reported')
    assert.equal(described.issues[0].path, 'injection.slot.maxTokensTotal')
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
    const issues = instance.config.describe().issues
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
