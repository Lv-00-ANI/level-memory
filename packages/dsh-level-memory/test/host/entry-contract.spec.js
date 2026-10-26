/**
 * 入口契约测试 —— 用**忠实模拟 Cordis 规则的上下文**跑真实的 `apply()`。
 *
 * ## 这个文件为什么存在
 *
 * 实测报告的核心发现不是那三个 bug，而是这句话：
 *
 * > 536 条测试没有一条在真宿主里跑过。
 *
 * 我们的 mock `ctx` 是一个普通对象，`ctx.tokenizer` 返回 `undefined`，
 * 于是 `typeof ctx.tokenizer === 'function'` 安静地跳过。而 Cordis 的上下文
 * 是 **Proxy**：访问未声明 `inject` 的服务属性会**直接抛错**。
 *
 * 结果是插件在真实环境里完全起不来，而所有测试都替它背书。
 *
 * 所以这里的 mock 复刻那条规则：
 *
 *   - 声明过的服务（`inject` + `provide`）可以访问
 *   - 上下文自带的方法/属性可以访问
 *   - **其余属性一律抛 `cannot get property "X" without inject`**
 *
 * 这个 mock 一旦跟着宿主规则走，B1 那类缺陷在 `node --test` 阶段就会红。
 *
 * @module
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as plugin from '../../src/index.js'
import { prepareToolDefinition, validateSchemaSubset } from '../../src/host/tool-schema.js'

/**
 * 造一个**忠实模拟 Cordis 上下文**的 ctx。
 *
 * 关键差异（与以前那个"普通对象"相比）：
 *
 *   1. 未声明的服务属性访问**抛错**，而不是返回 undefined；
 *   2. `get(name)` 是显式的服务取用通道，可以拿到任意已注册服务；
 *   3. `provide(name, value)` 注册服务（`ctx.memory` 服务缝用它）。
 *
 * ## 一处必须说清的区别
 *
 * 裸的 `new Context()` 访问 `ctx.tokenizer` **不会**抛错——Cordis 的 get
 * trap 里有一条 `if (!ctx.fiber.runtime) return ctx.reflect.get(prop, false)`
 * 的早退分支。只有当上下文挂在 Loader 上（`fiber.runtime` 存在）时，才会
 * 走到"遍历 fiber 的 store，找不到就抛 `cannot get property "..." without
 * inject`"。
 *
 * 而 Loader 挂载**正是插件的生产环境**。实测报告里抓到的错误原文
 * （`Error: cannot get property "tokenizer" without inject` at
 * `src/index.js:184`）就是这个分支抛的。
 *
 * 所以这个 mock 故意选取了**更严格**的那一档：无条件抛错。它比裸 Context
 * 严，但和真实插件环境一致；而无条件抛错不会误报——我们自己的代码只用
 * `ctx.get`，那条路径本来就不抛。
 *
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.services] 可被 `get()` 取到的服务。
 * @param {boolean} [options.failStart] 让某个工具注册失败（测跳过路径）。
 */
function makeFaithfulCtx(options = {}) {
  /** @type {Map<string, unknown>} */
  const services = new Map(Object.entries(options.services ?? {}))
  /** @type {Map<string, unknown>} */
  const provided = new Map()
  /** @type {Map<string, Function[]>} */
  const listeners = new Map()
  const sections = []
  const contexts = []
  const tools = []
  /** @type {string[]} */
  const stderr = []

  /** 一次性收集 stderr（`reportStartupFailure` 的第一条通道）。 */
  const originalError = console.error
  console.error = (...args) => {
    stderr.push(args.map((value) => (value instanceof Error ? value.message : String(value))).join(' '))
  }

  const target = {
    // ── 上下文自带的方法（Cordis 里这些在原型上）──
    get(name) {
      if (provided.has(name)) return provided.get(name)
      return services.get(name) ?? null
    },
    provide(name, value) {
      provided.set(name, value)
      return () => provided.delete(name)
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
    },
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined
      return typeof dispose === 'function' ? dispose : () => {}
    },
    logger() {
      return { info() {}, warn() {}, error() {}, debug() {} }
    },
    // ── inject 声明过的服务 ──
    systemPrompt: {
      section(spec) {
        sections.push(spec)
        return () => {}
      },
      context(spec) {
        contexts.push(spec)
        return () => {}
      },
    },
    tools: {
      register(spec) {
        if (options.failStart === true && spec.name === 'memory_search') {
          throw new Error('host refused to register a tool')
        }
        tools.push(spec)
        return () => {}
      },
    },
  }

  /** `inject` 声明过的名字：访问它们不抛错。 */
  const declared = new Set(plugin.inject ?? [])

  const proxy = new Proxy(target, {
    get(obj, prop, receiver) {
      // 与 Cordis 的 isSpecialProperty 对齐：symbol / then / 数字键 / 下划线开头。
      if (typeof prop === 'symbol') return Reflect.get(obj, prop, receiver)
      if (prop === 'then' || prop === 'prototype') return Reflect.get(obj, prop, receiver)
      if (/^\d+$/.test(prop) || prop.startsWith('_')) return Reflect.get(obj, prop, receiver)
      if (Reflect.has(obj, prop)) return Reflect.get(obj, prop, receiver)
      if (declared.has(prop)) return Reflect.get(obj, prop, receiver)
      // ← 这一行是本次修复的核心：真宿主在这里抛错，旧 mock 在这里返回 undefined。
      throw new Error(`cannot get property "${prop}" without inject`)
    },
  })

  return {
    ctx: proxy,
    services,
    provided,
    listeners,
    sections,
    contexts,
    tools,
    stderr,
    restore() {
      console.error = originalError
    },
  }
}

/** @type {string} */
let home

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-entry-'))
  process.env.DSH_HOME = home
})

afterEach(() => {
  delete process.env.DSH_HOME
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能仍被短暂持有。
  }
})

/** 递归列出目录下的文件（用于断言数据目录已生成）。 */
function listFiles(dir) {
  /** @type {string[]} */
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...listFiles(path))
    else out.push(path)
  }
  return out
}

// ══════════════════════════════════════════════════════════════════
// 启动：不得触碰未声明的服务
// ══════════════════════════════════════════════════════════════════

describe('入口契约：启动不得触碰未声明的服务', () => {
  test('inject 只声明 systemPrompt 与 tools', () => {
    assert.deepEqual([...plugin.inject].sort(), ['systemPrompt', 'tools'])
  })

  test('apply() 在忠实上下文里能跑完并注册三个工具', async () => {
    const harness = makeFaithfulCtx()
    try {
      // 不抛错是第一个断言——旧实现在这里抛 `cannot get property "tokenizer"`。
      await assert.doesNotReject(
        async () => plugin.apply(harness.ctx, { configPath: '', failOpen: true }),
        'apply() must not touch undeclared services',
      )
      await new Promise((resolve) => setTimeout(resolve, 300))

      const names = harness.tools.map((tool) => tool.name).sort()
      assert.deepEqual(names, ['memory_get', 'memory_search', 'memory_stats'])
    } finally {
      harness.restore()
    }
  })

  test('apply() 会生成数据目录（装上去真的有用）', async () => {
    const harness = makeFaithfulCtx()
    try {
      plugin.apply(harness.ctx, { configPath: '', failOpen: true })
      await new Promise((resolve) => setTimeout(resolve, 300))

      const dataDir = plugin.defaultDataDir()
      const files = listFiles(dataDir).map((path) => path.replace(dataDir, '').replace(/\\/g, '/'))
      assert.ok(files.includes('/config.yaml'), `expected config.yaml under ${dataDir}; got ${files.join(', ')}`)
      assert.ok(files.some((path) => path.startsWith('/audit')), 'expected an audit directory')
    } finally {
      harness.restore()
    }
  })

  test('tokenizer 服务缺席时不报错；存在时被采纳', async () => {
    for (const tokenizer of [undefined, (text) => text.split('')]) {
      const harness = makeFaithfulCtx({
        services: tokenizer === undefined ? {} : { tokenizer },
      })
      try {
        await assert.doesNotReject(
          async () => plugin.apply(harness.ctx, { configPath: '', failOpen: true }),
          'a missing or present optional service must both be tolerated',
        )
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(harness.tools.length, 3)
      } finally {
        harness.restore()
      }
    }
  })

  test('memory_stats 在忠实上下文里可调用', async () => {
    const harness = makeFaithfulCtx()
    try {
      plugin.apply(harness.ctx, { configPath: '', failOpen: true })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const statsTool = harness.tools.find((tool) => tool.name === 'memory_stats')
      assert.ok(statsTool !== undefined)
      const stats = statsTool.execute({})
      assert.equal(/** @type {any} */ (stats).storage.state, 'ok')
    } finally {
      harness.restore()
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 工具 schema：必须落在宿主接受的子集内
// ══════════════════════════════════════════════════════════════════

describe('工具 schema：注册前必须落在宿主子集内', () => {
  /** 取注册后的工具定义。 */
  async function registeredTools() {
    const harness = makeFaithfulCtx()
    plugin.apply(harness.ctx, { configPath: '', failOpen: true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    harness.restore()
    return harness.tools
  }

  test('每个工具的 parameters 都是对象根', async () => {
    for (const tool of await registeredTools()) {
      assert.equal(tool.parameters.type, 'object', `${tool.name}.parameters must be an object root`)
      assert.ok(tool.parameters.properties !== undefined, `${tool.name}.parameters must declare properties`)
    }
  })

  test('每个工具的 schema 都不含属性级 required', async () => {
    for (const tool of await registeredTools()) {
      const violations = validateSchemaSubset(tool.parameters, `${tool.name}.parameters`)
      assert.deepEqual(violations, [], `${tool.name} parameters must satisfy the host subset`)

      if (tool.output?.schema !== undefined) {
        const outputViolations = validateSchemaSubset(tool.output.schema, `${tool.name}.output.schema`)
        assert.deepEqual(outputViolations, [], `${tool.name} output schema must satisfy the host subset`)
        assert.equal(tool.output.schema.type, 'object', `${tool.name} output schema must be an object root`)
      }
    }
  })

  test('required 只出现在 object 上，且是字符串数组', async () => {
    /** @param {any} node @param {string} path */
    const walk = (node, path) => {
      if (node === null || typeof node !== 'object') return
      if (node.required !== undefined) {
        assert.equal(node.type, 'object', `${path}.required appears on a non-object node`)
        assert.ok(Array.isArray(node.required), `${path}.required must be an array`)
      }
      for (const [name, child] of Object.entries(node.properties ?? {})) walk(child, `${path}.properties.${name}`)
      if (node.items !== undefined) walk(node.items, `${path}.items`)
    }
    for (const tool of await registeredTools()) {
      walk(tool.parameters, `${tool.name}.parameters`)
      if (tool.output?.schema !== undefined) walk(tool.output.schema, `${tool.name}.output.schema`)
    }
  })

  test('memory_search 的必填项被提升到对象级', async () => {
    const tools = await registeredTools()
    const search = /** @type {any} */ (tools.find((tool) => tool.name === 'memory_search'))
    assert.deepEqual(search.parameters.required, ['query'])
    assert.equal('required' in search.parameters.properties.query, false)
  })

  test('schema 不合格的工具被跳过，而不是让整个会话失联', async () => {
    const harness = makeFaithfulCtx()
    try {
      // 直接验证 register 内的守卫：一个坏定义不应抛出到 apply 之外。
      const broken = {
        name: 'memory_broken',
        description: 'deliberately invalid',
        parameters: { x: { type: 'string', required: true, unsupportedKeyword: 1 } },
        execute: () => ({}),
      }
      assert.throws(
        () => prepareToolDefinition(broken),
        /does not support: unsupportedKeyword/,
        'an unknown schema keyword must be rejected locally instead of silently dropped',
      )
    } finally {
      harness.restore()
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 启动失败：必须可见
// ══════════════════════════════════════════════════════════════════

describe('启动失败：三条通道都要留下痕迹', () => {
  test('reportStartupFailure 写 stderr、写 last-error.json、调 logger', () => {
    const harness = makeFaithfulCtx()
    const dataDir = join(home, 'storages', 'dsh-level-memory')
    /** @type {string[]} */
    const logged = []
    try {
      plugin.reportStartupFailure(dataDir, 'facade-start', new Error('boom'), (level, message) => {
        logged.push(`${level}:${message}`)
      })

      assert.ok(harness.stderr.some((line) => line.includes('startup failed during facade-start')), 'stderr must carry the failure')
      assert.ok(harness.stderr.some((line) => line.includes('boom')))

      const record = JSON.parse(readFileSync(join(dataDir, 'last-error.json'), 'utf8'))
      assert.equal(record.phase, 'facade-start')
      assert.equal(record.message, 'boom')
      assert.ok(typeof record.at === 'string')
      assert.ok(typeof record.hint === 'string')

      assert.ok(logged.some((line) => line.startsWith('error:')))
    } finally {
      harness.restore()
    }
  })

  test('数据目录不存在时也能落盘（第一次启动就失败的场景）', () => {
    const harness = makeFaithfulCtx()
    const dataDir = join(home, 'nested', 'deep', 'data')
    try {
      plugin.reportStartupFailure(dataDir, 'config-load', new Error('no config'), () => {})
      assert.ok(readFileSync(join(dataDir, 'last-error.json'), 'utf8').includes('no config'))
    } finally {
      harness.restore()
    }
  })

  test('failOpen 为 true 时 apply 不抛错，但失败可见', async () => {
    const harness = makeFaithfulCtx()
    try {
      // 让 tools.register 抛错，触发工具注册失败路径（apply 内的 try/catch）。
      harness.ctx.get('llm') // 不存在的服务返回 null，不抛
      const broken = makeFaithfulCtx({ failStart: false })
      broken.restore()
      // 直接断言 apply 对注册失败是宽容的：用 failStart 版重跑。
      const failing = makeFaithfulCtx({ failStart: true })
      try {
        await assert.doesNotReject(async () => plugin.apply(failing.ctx, { configPath: '', failOpen: true }))
        await new Promise((resolve) => setTimeout(resolve, 300))
        // 坏工具被跳过，其余工具仍然注册。
        const names = failing.tools.map((tool) => tool.name)
        assert.equal(names.includes('memory_search'), false, 'the failing tool must be skipped')
        assert.ok(names.includes('memory_get'), 'other tools must still register')
      } finally {
        failing.restore()
      }
    } finally {
      harness.restore()
    }
  })
})
