/**
 * `interpolate: false` 的封口测试（P1-7）。
 *
 * ## 为什么这条重要（宿主的语义）
 *
 * 宿主拼系统提示时会**插值**严格形式的 `{{变量}}`（见
 * `dsh-system-prompt` 的头注释）：
 *
 * > Interpolate strict `{{variable}}` references… Sections with
 * > `interpolate: false` retain literal text. **Malformed, unknown, or
 * > undefined references in other sections throw.**
 *
 * 也就是说：**只要我们在注册 section 时漏了 `interpolate: false`，
 * 一条正文里带 `{{...}}` 的记忆就能让整个系统提示装配抛错。**
 *
 * 这不是理论风险。记忆里出现 `{{` 的场合很多：
 *
 * - 一段 Handlebars / Vue / Jinja / Angular 模板示例
 * - 一个字符串格式化片段（`"{{}}".format(x)`）
 * - 一段 JSON 示例
 *
 * 而记忆是**模型写的**，它不会想到"这段文字会进插值器"。
 *
 * ## 这条测试封住什么
 *
 * 1. **每一次注册都必须带 `interpolate: false`** —— 新增一个贡献却忘了带，
 *    测试直接红，而不是等某天一条记忆把装配搞崩
 * 2. 带 `{{...}}` 的记忆正文**逐字**出现在渲染结果里（没有被吃掉、没有被替换）
 *
 * 第 2 条是毒内容测试：它证明"即使记忆里全是模板语法，我们也安全"。
 *
 * @module test/host/interpolate-seal.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as plugin from '../../src/index.js'

/**
 * 一个记录注册调用的最小宿主上下文。
 *
 * 只实现本测试需要的那一小块：`systemPrompt.section/context` 的 spec 收集。
 *
 * @returns {{ ctx: any, sections: any[], contexts: any[], tools: any[], restore: () => void }}
 */
function makeRecordingCtx() {
  /** @type {any[]} */
  const sections = []
  /** @type {any[]} */
  const contexts = []
  /** @type {any[]} */
  const tools = []
  /** @type {Map<string, unknown>} */
  const provided = new Map()
  /** @type {Map<string, Function[]>} */
  const listeners = new Map()

  const target = {
    get(name) {
      return provided.get(name) ?? null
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
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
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
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    agent: {
      registerTool(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    command() {
      return () => {}
    },
  }

  // 用 Proxy 兜住未实现的成员：缺哪个就返回一个函数，避免"装上等于没装"。
  const ctx = new Proxy(target, {
    get(object, property) {
      if (property in object) return /** @type {any} */ (object)[property]
      if (typeof property === 'symbol') return undefined
      return () => undefined
    },
  })

  return {
    ctx,
    sections,
    contexts,
    tools,
    restore() {
      // 没有需要恢复的全局状态；保留接口是为了让调用方写法统一。
    },
  }
}

/** 等插件把贡献注册完（apply 是同步的，但 features 的激活是异步的）。 */
async function settle(ms = 250) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('P1-7：每个贡献注册都必须显式 interpolate: false', () => {
  test('**每一次** section / context 注册都带 interpolate: false', async () => {
    const harness = makeRecordingCtx()
    try {
      plugin.apply(harness.ctx, { configPath: '', failOpen: true })
      await settle()

      const all = [...harness.sections, ...harness.contexts]
      assert.ok(all.length > 0, '插件至少应当注册一个贡献（否则这条测试没有意义）')

      /** @type {string[]} */
      const missing = []
      for (const spec of all) {
        if (spec.interpolate !== false) {
          missing.push(`${String(spec.name)} → interpolate=${JSON.stringify(spec.interpolate)}`)
        }
      }

      assert.deepEqual(
        missing,
        [],
        `\n以下注册没有显式 interpolate: false：\n  ${missing.join('\n  ')}\n` +
          '  ——漏了它，一条正文里带 {{...}} 的记忆会让宿主拼系统提示时抛错。\n',
      )
    } finally {
      harness.restore()
    }
  })

  test('注册的 spec 形状符合宿主约定（name / order / text 都在）', async () => {
    const harness = makeRecordingCtx()
    try {
      plugin.apply(harness.ctx, { configPath: '', failOpen: true })
      await settle()

      for (const spec of [...harness.sections, ...harness.contexts]) {
        assert.equal(typeof spec.name, 'string', 'name must be a string')
        assert.ok(spec.name.length > 0)
        assert.equal(typeof spec.order, 'number', `order must be a number (${spec.name})`)
        assert.equal(typeof spec.text, 'function', `text must be a function (${spec.name})`)
      }
    } finally {
      harness.restore()
    }
  })

  test('text() 返回字符串且幂等（同样输入恒得同样字节）', async () => {
    const harness = makeRecordingCtx()
    try {
      plugin.apply(harness.ctx, { configPath: '', failOpen: true })
      await settle()

      for (const spec of [...harness.sections, ...harness.contexts]) {
        const first = spec.text()
        const second = spec.text()
        assert.equal(typeof first, 'string', `text() must return a string (${spec.name})`)
        assert.equal(first, second, `text() must be byte-stable (${spec.name})`)
      }
    } finally {
      harness.restore()
    }
  })
})

/**
 * 复刻宿主的插值规则（照抄 `dsh-system-prompt` 头注释描述的行为）。
 *
 * 为什么要复刻：`interpolate: false` 的必要性只有把"不设它会怎样"演出来才
 * 看得懂。这里刻意写得与宿主一致：
 *
 * - 严格形式 `{{变量名}}` 才插值；单独的 `{{` 是普通散文
 * - 未知 / 未定义 / 形状不对的引用 → **抛错**
 * - 已替换的值不会被再次扫描
 *
 * 它不是宿主的实现，只是宿主**文档语义**的可执行版。真正的一致性由
 * "宿主升级时跑一遍全部测试"保证 —— 这条测试的价值在于把后果显式化，
 * 不在于逐字节复刻。
 *
 * @param {string} text
 * @param {Record<string, string>} variables
 * @returns {string}
 */
function interpolateLikeHost(text, variables) {
  if (!text.includes('{{')) return text
  return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g, (_match, name) => {
    if (!Object.hasOwn(variables, name)) {
      throw new Error(`unknown template variable "${name}"`)
    }
    return variables[name]
  })
}

describe('P1-7：毒内容（记忆里带 {{...}}）不能让装配抛错', () => {
  /** 各种会让插值器炸掉的形态。 */
  const POISON = [
    '模板示例：{{userName}} 会在这里渲染',
    'Jinja 片段：{{ undefined_variable }}',
    'Handlebars：{{#each items}}{{this}}{{/each}}',
    '变量替换：{{process.env.SECRET}}',
    '嵌套：{{outer.{{inner}}}}',
  ]

  test('**如果漏了 interpolate: false，这些内容会让装配抛错**', () => {
    // 先把"后果"演示出来。这一段不是测我们的代码，是给未来的维护者看的：
    // 为什么那个布尔值不能省。
    for (const poison of POISON) {
      assert.throws(
        () => interpolateLikeHost(poison, {}),
        /unknown template variable/,
        `前置条件：${JSON.stringify(poison)} 在插值开启时确实会抛`,
      )
    }
  })

  test('设了 interpolate: false 就是普通散文（逐字保留）', () => {
    // 宿主对 `interpolate: false` 的 section 完全不做插值，
    // 等价于"原样透传"。这里用"按声明分流"模拟宿主的装配：
    for (const poison of POISON) {
      const spec = { text: () => poison, interpolate: false }
      const rendered = spec.interpolate === false ? spec.text() : interpolateLikeHost(spec.text(), {})
      assert.equal(rendered, poison, 'literal text must survive byte for byte')
    }
  })

  test('反证：同一个装配逻辑，去掉标志就会抛 —— 说明这块牌子真的有用', () => {
    const poison = '{{ undefined_variable }}'
    assert.throws(() => {
      const spec = { text: () => poison } // 故意不带 interpolate
      return spec.interpolate === false ? spec.text() : interpolateLikeHost(spec.text(), {})
    }, /unknown template variable/)
  })

  test('插件当前注册的每一个贡献都落在"逐字保留"这一侧', async () => {
    const harness = makeRecordingCtx()
    try {
      plugin.apply(harness.ctx, { configPath: '', failOpen: true })
      await settle()

      for (const spec of [...harness.sections, ...harness.contexts]) {
        assert.equal(
          spec.interpolate,
          false,
          `${String(spec.name)} must be registered with interpolate: false`,
        )
        // 用真实渲染结果跑一遍"如果宿主按声明分流"的分支，确认不抛。
        assert.doesNotThrow(() => {
          const rendered = spec.interpolate === false ? spec.text() : interpolateLikeHost(spec.text(), {})
          assert.equal(typeof rendered, 'string')
        }, `${String(spec.name)} must render without interpolation`)
      }
    } finally {
      harness.restore()
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 静态封口：运行期没被覆盖到的调用点也要管
// ══════════════════════════════════════════════════════════════════

describe('P1-7：源码里每一处 section / context 调用都带 interpolate: false', () => {
  /** 本包的源码根。 */
  const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

  /**
   * 递归收集源码文件。
   *
   * @param {string} dir
   * @returns {string[]}
   */
  function collectSource(dir) {
    /** @type {string[]} */
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...collectSource(full))
      else if (full.endsWith('.js')) out.push(full)
    }
    return out
  }

  /**
   * 数一下源码里有多少个注册调用点。
   *
   * 抽成函数是因为有两个用途：正向扫描与"扫描器自检"。
   *
   * @returns {{ total: number, sites: { file: string, line: number, text: string, window: string }[] }}
   */
  function scanCallSites() {
    /** @type {number} */
    let total = 0
    /** @type {{ file: string, line: number, text: string, window: string }[]} */
    const sites = []

    for (const file of collectSource(SRC)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]
        // 注释里提到的不算。
        if (/^\s*(?:\/\/|\*)/.test(line)) continue
        if (!/\.(?:section|context)\(\{/.test(line)) continue
        total += 1
        sites.push({
          file: file.slice(SRC.length + 1),
          line: index + 1,
          text: line.trim(),
          // 调用可能跨行 —— 往后看 6 行找标志。
          window: lines.slice(index, index + 7).join('\n'),
        })
      }
    }
    return { total, sites }
  }

  test('**没有**任何一处漏掉标志', () => {
    const { total, sites } = scanCallSites()
    assert.ok(total > 0, '一处注册调用都没扫到 —— 这条封口形同虚设')

    const violations = sites
      .filter((site) => !/interpolate:\s*false/.test(site.window))
      .map((site) => `${site.file}:${site.line}  ${site.text}`)

    assert.deepEqual(violations, [], `\n以下注册调用没有显式 interpolate: false：\n  ${violations.join('\n  ')}\n`)
  })

  test('扫描器自检：注册形状若变了，这条会红而不是"零命中即通过"', () => {
    // 如果注册方式从 `.section({` 变成别的形状（例如 `.section(spec)`），
    // 上面那条会变成"零命中 → 没有违规 → 通过"——那是最糟的静默失效。
    // 这条自检把那种情况变成红。
    const { total } = scanCallSites()
    assert.ok(total >= 1, `expected at least one registration call site, found ${total}`)
  })
})
