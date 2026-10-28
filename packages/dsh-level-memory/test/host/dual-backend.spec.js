/**
 * 双轨开关测试 —— 验证 `memory.core: legacy | next` 真的能切换。
 *
 * 这一层验证的是**开关本身**，不是后端能力（那由 bridge.spec 覆盖）。
 * 重点是三条硬要求：
 *
 * 1. 默认是 legacy（行为不变，549 项基线的前提）；
 * 2. 设成 next 且 core 可用时真的切过去；
 * 3. **core 不可用时保留 legacy 并留痕**，绝不让记忆功能消失。
 *
 * @module test/host/dual-backend.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryFacade } from '../../src/host/facade.js'
import { coreDefault } from '../../src/host/config.js'

/** 跑一个用例并在结束时清理。 */
async function withFacade(configure, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dual-'))
  try {
    const instance = new MemoryFacade({ dataDir: dir })
    instance.start()
    // 写完配置再 reload，模拟用户改 config.yaml。
    if (configure !== undefined) {
      writeFileSync(join(dir, 'config.yaml'), configure, 'utf8')
      instance.config.reload()
    }
    await fn(instance, dir)
    instance.stop()
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 句柄释放偶发延迟。
    }
  }
}

/** 读一份刚生成的模板。 */
function template(dir) {
  return readFileSync(join(dir, 'config.yaml'), 'utf8')
}

describe('双轨开关：默认值', () => {
  test('新配置的**偏好**走 coreDefault()，而 backend 在挂载前仍是 legacy', async () => {
    const expected = coreDefault()
    await withFacade(undefined, (instance) => {
      // 偏好跟默认值走……
      assert.equal(instance.backendPreference, expected)
      // ……但 `start()` **不会**自己挂 core：挂载是调用方（`index.js`）
      // 用 `attachCoreBackend()` 做的事，因为那时才拿得到宿主能力位。
      //
      // 所以这里 `backend` 仍然是 legacy —— 这不是"没生效"，而是
      // "还没到那一步"。插件永远保持一个能用的后端，这是刻意的。
      assert.equal(instance.backend, 'legacy')
      assert.equal(instance.core, null)
    })
  })

  test('模板里的 core 与 coreDefault() 一致', async () => {
    await withFacade(undefined, (_instance, dir) => {
      const text = template(dir)
      // 模板必须真的写出一个合法值……
      assert.match(text, /^\s*core: (legacy|next)$/m, 'the template must document the dual-track switch')
      // ……而且必须与**当前默认值**一致（写死旧默认值会误导用户）。
      const expectedLine = `core: ${coreDefault()}`
      assert.ok(text.includes(expectedLine), `template should show ${expectedLine}`)
    })
  })
})

describe('双轨开关：显式 next', () => {
  test('core 可用时切到 next', async () => {
    await withFacade(
      `version: 3
memory:
  core: next
`,
      async (instance) => {
        assert.equal(instance.backendPreference, 'next')
        const result = await instance.attachCoreBackend({
          resolveCoreModule: async () => ({ module: { MemoryService: FakeCoreService } }),
        })
        assert.equal(result.ok, true)
        assert.equal(result.backend, 'next')
        assert.equal(instance.backend, 'next')
        assert.ok(instance.core !== null)
      },
    )
  })

  test('core 解析失败 ⇒ 保留 legacy 并记降级', async () => {
    await withFacade(
      `version: 3
memory:
  core: next
`,
      async (instance) => {
        const result = await instance.attachCoreBackend({
          resolveCoreModule: async () => ({ error: 'module not found' }),
        })
        assert.equal(result.ok, false)
        assert.equal(instance.backend, 'legacy', 'the plugin must never lose its backend')
        assert.ok(
          instance.startupWarnings.some((warning) => String(warning.name).includes('backend:core')),
          'the failure must be visible, not silent',
        )
      },
    )
  })

  test('core 构造抛错 ⇒ 保留 legacy 并记降级', async () => {
    await withFacade(
      `version: 3
memory:
  core: next
`,
      async (instance) => {
        const result = await instance.attachCoreBackend({
          resolveCoreModule: async () => ({
            module: {
              MemoryService: class {
                constructor() {
                  throw new Error('core exploded')
                }
              },
            },
          }),
        })
        assert.equal(result.ok, false)
        assert.equal(instance.backend, 'legacy')
        assert.ok(instance.startupWarnings.some((warning) => String(warning.reason).includes('core exploded')))
      },
    )
  })

  test('显式 legacy 时不尝试挂 core（不多做的事）', async () => {
    // 这条原来传 `undefined`（= 用默认配置）。默认翻到 next 之后，
    // "用默认配置"不再是 legacy —— 于是这条会在**正确的改动**上红。
    // 显式要 legacy 才测得到它原本想测的东西。
    await withFacade(
      `version: 3
memory:
  core: legacy
`,
      async (instance) => {
      let called = false
      const result = await instance.attachCoreBackend({
        resolveCoreModule: async () => {
          called = true
          return { module: { MemoryService: FakeCoreService } }
        },
      })
        assert.equal(called, false, 'legacy must not even try to load core')
        assert.equal(result.ok, true)
      },
    )
  })
})

describe('配置校验', () => {
  test('非法 core 值报错并回退到 coreDefault()', async () => {
    await withFacade(
      `version: 3
memory:
  core: bogus
`,
      (instance) => {
        const issues = instance.config.describe().issues
        assert.ok(issues.some((issue) => issue.path === 'memory.core'), 'a bad value must be reported')
        assert.equal(instance.config.load().memory.core, coreDefault(), 'and fall back to the default')
      },
    )
  })

  test('旧版本配置会给出升级提示（版本号引用常量）', async () => {
    await withFacade(
      `version: 2
memory:
  isolation: session
`,
      (instance) => {
        const issues = instance.config.describe().issues
        assert.ok(issues.some((issue) => issue.path === 'version'), 'an old config must be flagged')
      },
    )
  })
})

/**
 * 极简的假 core —— 只提供 CoreBackedService 需要的构造契约。
 *
 * 刻意不引真的 memory-core：这条测试验证的是"开关能否切换"，
 * 用假实现能把"core 行为"与"开关行为"分开测，失败时定位更准。
 */
class FakeCoreService {
  constructor(options) {
    this.home = options.home
    this.opened = false
    this.index = { remove() {}, get() {}, stats: () => ({}) }
    this.store = { read: () => undefined }
  }

  open() {
    this.opened = true
  }

  close() {
    this.opened = false
  }

  stats() {
    return { storage: { state: 'ok' } }
  }

  write() {
    return { decision: { action: 'accept', reason: 'fake', code: 'gate-accepted' }, memory_id: 'mem_fake', version: 1 }
  }

  recall() {
    return { candidates: [], channels: [], took_ms: 0, strategy_version: '1.0.0' }
  }

  get() {
    return undefined
  }
}
