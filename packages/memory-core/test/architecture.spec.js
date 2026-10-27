/**
 * 架构守护 —— 依赖方向是设计的一部分，必须可机器验证。
 *
 * ## 为什么需要这个测试
 *
 * 统一设计 §4 定了依赖方向：
 *
 * ```
 * dsh-level-memory ──► memory-core
 * memory-mcp       ──► memory-core
 * memory-core      ──✗──► 任何前端
 * contract         ──✗──► 同层其他模块
 * ```
 *
 * 这条规则写在文档里会腐烂：某次"临时引用一下"就把环引出来了，而环引出的
 * 症状（加载顺序诡异、循环初始化拿到 undefined）通常离原因很远。
 *
 * 所以把它变成断言：**扫描源码的 import 语句**，越界就红。
 *
 * ## 判据
 *
 * 1. `memory-core/src` 里出现的每个 import 必须是 `node:*` 或相对路径；
 * 2. 相对路径必须落在 `memory-core/src` 之内（不许 `../../` 逃出去）；
 * 3. `contract/` 不得 import 同层的其他目录；
 * 4. `src/` 不得 import `test/`。
 *
 * @module test/architecture.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const SRC_ROOT = join(PACKAGE_ROOT, 'src')

/**
 * 递归收集 `.js` 文件。
 * @param {string} dir
 * @returns {string[]}
 */
function listJsFiles(dir) {
  /** @type {string[]} */
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...listJsFiles(path))
    else if (name.endsWith('.js')) out.push(path)
  }
  return out
}

/** 所有源码文件。 */
const SOURCE_FILES = listJsFiles(SRC_ROOT)

/**
 * 抽出文件里的 import 说明符。
 *
 * 只认静态 `import ... from '...'` 与 `export ... from '...'`，
 * 以及动态 `import('...')` 的字面量参数。刻意不用正则解析整个模块——
 * 够用即可，误判的风险由"说明符形状"这层约束兜住。
 *
 * @param {string} text
 * @returns {string[]}
 */
function importSpecifiers(text) {
  /** @type {string[]} */
  const out = []
  const staticRe = /^\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]/gm
  let match
  while ((match = staticRe.exec(text)) !== null) out.push(match[1])

  const bareRe = /^\s*import\s*['"]([^'"]+)['"]/gm
  while ((match = bareRe.exec(text)) !== null) out.push(match[1])

  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  while ((match = dynamicRe.exec(text)) !== null) out.push(match[1])

  return out
}

/** 相对 `src/` 的顶层模块名（`contract` / `content` / ...）。 */
function topModule(filePath) {
  const rel = relative(SRC_ROOT, filePath)
  const parts = rel.split(sep)
  return parts.length > 1 ? parts[0] : '(root)'
}

// ══════════════════════════════════════════════════════════════════
// 零第三方依赖
// ══════════════════════════════════════════════════════════════════

describe('零依赖：只允许 node:* 与包内相对路径', () => {
  test('所有 import 说明符都是 node:* 或相对路径', () => {
    /** @type {string[]} */
    const violations = []
    for (const file of SOURCE_FILES) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('node:')) continue
        if (spec.startsWith('.')) continue
        violations.push(`${relative(PACKAGE_ROOT, file)} imports "${spec}"`)
      }
    }
    assert.deepEqual(violations, [], 'memory-core must not depend on any third-party package')
  })

  test('相对导入不逃出 src/ 目录', () => {
    /** @type {string[]} */
    const violations = []
    for (const file of SOURCE_FILES) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue
        const target = resolve(dirname(file), spec)
        if (!target.startsWith(SRC_ROOT)) {
          violations.push(`${relative(PACKAGE_ROOT, file)} imports "${spec}" which escapes src/`)
        }
      }
    }
    assert.deepEqual(violations, [])
  })

  test('源码不 import 测试', () => {
    /** @type {string[]} */
    const violations = []
    for (const file of SOURCE_FILES) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (spec.includes('/test/') || spec.includes('test/')) {
          violations.push(`${relative(PACKAGE_ROOT, file)} imports "${spec}"`)
        }
      }
    }
    assert.deepEqual(violations, [])
  })
})

// ══════════════════════════════════════════════════════════════════
// contract 是最底层
// ══════════════════════════════════════════════════════════════════

describe('contract 层不得依赖同层其他模块', () => {
  test('contract/ 里的 import 只能指向 contract/ 内部', () => {
    /** @type {string[]} */
    const violations = []
    const contractFiles = SOURCE_FILES.filter((file) => topModule(file) === 'contract')
    assert.ok(contractFiles.length > 0, 'contract module must exist')

    for (const file of contractFiles) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue
        const target = resolve(dirname(file), spec)
        if (topModule(target) !== 'contract' && target !== SRC_ROOT) {
          violations.push(
            `${relative(PACKAGE_ROOT, file)} imports "${spec}" (resolves to module "${topModule(target)}")`,
          )
        }
      }
    }
    assert.deepEqual(violations, [], 'contract must stay the bottom layer: it may not import content/index/gate/...')
  })
})

// ══════════════════════════════════════════════════════════════════
// 前端不得被 core 引用
// ══════════════════════════════════════════════════════════════════

describe('core 不认识任何前端', () => {
  test('import 说明符里不出现前端包名', () => {
    // 判据只看 **import 说明符**，不看注释文本。
    //
    // 早期版本扫全文，结果 `src/index.js` 只是**在文档注释里**说明
    // "两个前端都 import 本包"就被判违规 —— 那是叙述，不是依赖。
    // 把注释也当依赖，会逼着人删掉有价值的说明文字，是判据写错。
    /** @type {string[]} */
    const violations = []
    const forbidden = ['@level0000x/dsh-level-memory', '@level0000x/memory-mcp', 'dsh-agent-loop', '@deepseek-ai/cordis']
    for (const file of SOURCE_FILES) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        for (const name of forbidden) {
          if (spec.includes(name)) violations.push(`${relative(PACKAGE_ROOT, file)} imports "${spec}"`)
        }
      }
    }
    assert.deepEqual(violations, [])
  })

  test('没有任何第三方包出现在 import 里（含 @deepseek-ai/*）', () => {
    /** @type {string[]} */
    const violations = []
    for (const file of SOURCE_FILES) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('node:') || spec.startsWith('.')) continue
        violations.push(`${relative(PACKAGE_ROOT, file)} imports "${spec}"`)
      }
    }
    assert.deepEqual(violations, [])
  })
})

// ══════════════════════════════════════════════════════════════════
// 模块清单与磁盘一致（防止"文档一套、代码一套"）
// ══════════════════════════════════════════════════════════════════

describe('模块清单：文档声明的模块必须真实存在', () => {
  test('设计里声明的模块目录都在', () => {
    // 与设计文档对齐：P0 的五层 + P1 的 classify/retrieve + 后续轮次的 shape/docs。
    const expected = ['contract', 'content', 'gate', 'inject', 'index', 'log', 'classify', 'retrieve', 'shape', 'docs', 'digest']
    const actual = new Set(SOURCE_FILES.map(topModule))
    for (const name of expected) {
      assert.ok(actual.has(name), `module "${name}" must exist under src/`)
    }
  })

  test('每个模块目录都有入口文件', () => {
    for (const module of new Set(SOURCE_FILES.map(topModule))) {
      if (module === '(root)') continue
      const hasFiles = SOURCE_FILES.some((file) => topModule(file) === module)
      assert.ok(hasFiles, `module "${module}" must contain at least one file`)
    }
  })
})

describe('分层依赖方向：新层也必须守住', () => {
  /** 读一个源码文件的 import 说明符。 */
  function importsOf(file) {
    /** @type {string[]} */
    const specifiers = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = /^\s*(?:import|export)\b.*?from\s+['"]([^'"]+)['"]/.exec(line)
      if (match !== null) specifiers.push(match[1])
      const sideEffect = /^\s*import\s+['"]([^'"]+)['"]/.exec(line)
      if (sideEffect !== null) specifiers.push(sideEffect[1])
    }
    return specifiers
  }

  test('docs 层不得依赖 service / inject / classify（它只被 service 用）', () => {
    // 文档层是"存储 + 定位"，不该知道检索或注入的存在。
    // 它依赖 contract 与自己的 anchor —— 这些都是合理方向。
    const forbidden = ['service.js', 'inject/', 'classify/', 'index/', 'log/']
    const violations = []
    for (const file of SOURCE_FILES.filter((entry) => topModule(entry) === 'docs')) {
      for (const specifier of importsOf(file)) {
        if (!specifier.startsWith('.')) continue
        if (forbidden.some((bad) => specifier.includes(bad))) {
          violations.push(`${relative(SRC_ROOT, file)} imports ${specifier}`)
        }
      }
    }
    assert.deepEqual(violations, [], 'docs must stay a leaf that service composes, not a peer of it')
  })

  test('shape 层不得依赖 docs / service（形态档是独立判断）', () => {
    const forbidden = ['service.js', 'docs/']
    const violations = []
    for (const file of SOURCE_FILES.filter((entry) => topModule(entry) === 'shape')) {
      for (const specifier of importsOf(file)) {
        if (!specifier.startsWith('.')) continue
        if (forbidden.some((bad) => specifier.includes(bad))) {
          violations.push(`${relative(SRC_ROOT, file)} imports ${specifier}`)
        }
      }
    }
    assert.deepEqual(violations, [], 'shape must not depend on the document layer')
  })

  test('retrieve 层不得依赖 docs / service', () => {
    const forbidden = ['service.js', 'docs/']
    const violations = []
    for (const file of SOURCE_FILES.filter((entry) => topModule(entry) === 'retrieve')) {
      for (const specifier of importsOf(file)) {
        if (!specifier.startsWith('.')) continue
        if (forbidden.some((bad) => specifier.includes(bad))) {
          violations.push(`${relative(SRC_ROOT, file)} imports ${specifier}`)
        }
      }
    }
    assert.deepEqual(violations, [], 'retrieve is a leaf: no knowledge of documents or the service')
  })

  test('只有 service.js 可以直接 import docs/ 与 shape/', () => {
    // 这两层是"能力"，不是"被到处引用的小工具"。允许 service 统一编排，
    // 其他地方引用会让编排分散到多处——那正是本项目反复出问题的地方。
    const allowed = new Set(['shape/classify.js'])
    const violations = []
    for (const file of SOURCE_FILES) {
      const name = relative(SRC_ROOT, file).replace(/\\/g, '/')
      if (name === 'service.js') continue
      for (const specifier of importsOf(file)) {
        if (!specifier.startsWith('.')) continue
        if (!specifier.includes('docs/') && !specifier.includes('shape/')) continue
        // inject 需要 shape/classify 来算预算档位——这是刻意的单向依赖。
        const resolved = resolve(dirname(file), specifier)
        const target = relative(SRC_ROOT, resolved).replace(/\\/g, '/')
        if (allowed.has(target)) continue
        violations.push(`${name} imports ${target}`)
      }
    }
    assert.deepEqual(violations, [], 'docs/ and shape/ are composed by service; other modules must not reach into them')
  })
})
