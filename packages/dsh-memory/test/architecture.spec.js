/**
 * 架构约束测试 —— 用可执行的方式守住依赖方向。
 *
 * ## 为什么需要它
 *
 * 「contracts 不依赖任何东西」「core 不依赖宿主」这类约束，写在文档里等于
 * 没写：下一个维护者加一行 import 就破了。本测试把约束变成 CI 里的红灯。
 *
 * ## 检查的三条规则
 *
 * 1. `contracts/**` 只能 import `node:` 内置模块与同目录的相对路径。
 *    （它连 `core/` 都不能依赖 —— 契约必须是最底层。）
 * 2. `core/**` 只能 import `contracts/`、`node:` 内置模块与同层相对路径。
 *    **不得** import `host/`、`backend/`、`index.js`。
 * 3. `backend/**` 只能 import `contracts/`、`core/`、`node:` 与同层，
 *    **不得** import `host/`。
 *
 * 另外检查：六个 feature 目录之间零互相 import（增强必须可独立关闭）。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../src')

/**
 * 递归列出目录下全部 `.js` 文件。
 * @param {string} dir
 * @returns {string[]}
 */
function listJs(dir) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      out.push(...listJs(full))
      continue
    }
    if (entry.endsWith('.js')) out.push(full)
  }
  return out
}

/**
 * 抽取一个文件里的全部 import 来源。
 * @param {string} file
 * @returns {string[]}
 */
function importsOf(file) {
  const code = readFileSync(file, 'utf8')
  /** @type {string[]} */
  const sources = []
  const patterns = [
    /import\s+[^'"]*?from\s+['"]([^'"]+)['"]/gu,
    /import\s+['"]([^'"]+)['"]/gu,
    /export\s+[^'"]*?from\s+['"]([^'"]+)['"]/gu,
  ]
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) sources.push(match[1])
  }
  return sources
}

/**
 * 把一个相对 import 解析为相对于 `src/` 的路径。
 * @param {string} file
 * @param {string} source
 * @returns {string | null}
 */
function resolveRel(file, source) {
  if (!source.startsWith('.')) return null
  const absolute = resolve(dirname(file), source)
  return relative(ROOT, absolute).replaceAll('\\', '/')
}

const LAYERS = {
  contracts: [],
  core: ['contracts/', 'core/'],
  backend: ['contracts/', 'core/', 'backend/'],
  // host 允许引用 features：门面负责装配六项增强。
  // 但 features 只能引用 contracts —— 那条规则由下面单独的测试守卫。
  host: ['contracts/', 'core/', 'backend/', 'features/', 'host/'],
}

describe('依赖方向', () => {
  for (const [layer, allowed] of Object.entries(LAYERS)) {
    test(`${layer} 层只 import 允许的模块`, () => {
      const files = listJs(join(ROOT, layer))
      assert.ok(files.length > 0, `layer ${layer} must contain at least one file`)
      const violations = []
      for (const file of files) {
        for (const source of importsOf(file)) {
          if (source.startsWith('node:')) continue
          if (!source.startsWith('.')) {
            violations.push(`${relative(ROOT, file).replaceAll('\\', '/')} imports external package "${source}"`)
            continue
          }
          const target = resolveRel(file, source)
          if (target === null) continue
          const targetLayer = target.split('/')[0]
          const sameLayer = targetLayer === layer
          const allowedTarget = sameLayer || allowed.some((prefix) => target.startsWith(prefix))
          if (!allowedTarget) {
            violations.push(
              `${relative(ROOT, file).replaceAll('\\', '/')} imports "${source}" -> ${target} (crosses layer boundary)`,
            )
          }
        }
      }
      assert.deepEqual(violations, [], violations.join('\n'))
    })
  }

  test('六个 feature 之间零互相 import', () => {
    const featuresDir = join(ROOT, 'features')
    let entries
    try {
      entries = readdirSync(featuresDir).filter((entry) => statSync(join(featuresDir, entry)).isDirectory())
    } catch {
      return
    }
    const violations = []
    for (const name of entries) {
      for (const file of listJs(join(featuresDir, name))) {
        for (const source of importsOf(file)) {
          const target = resolveRel(file, source)
          if (target === null) continue
          if (target.startsWith('features/') && !target.startsWith(`features/${name}/`)) {
            violations.push(`${relative(ROOT, file).replaceAll('\\', '/')} imports another feature: ${target}`)
          }
        }
      }
    }
    assert.deepEqual(violations, [], violations.join('\n'))
  })

  test('核心层不得引用宿主 API', () => {
    const violations = []
    for (const file of listJs(join(ROOT, 'core'))) {
      // 只检查 import 语句，不检查注释：注释里提到宿主包名是正常的说明文字。
      for (const source of importsOf(file)) {
        if (!source.startsWith('.') && !source.startsWith('node:')) {
          violations.push(`${relative(ROOT, file)} imports ${source}`)
        }
      }
      for (const source of importsOf(file)) {
        const target = resolveRel(file, source)
        if (target !== null && (target.startsWith('host/') || target.startsWith('backend/'))) {
          violations.push(`${relative(ROOT, file)} imports ${target}`)
        }
      }
    }
    assert.deepEqual(violations, [], violations.join('\n'))
  })

  test('契约层无运行时依赖', () => {
    const violations = []
    for (const file of listJs(join(ROOT, 'contracts'))) {
      for (const source of importsOf(file)) {
        if (source.startsWith('.')) continue
        if (!source.startsWith('node:')) violations.push(`${relative(ROOT, file)} imports "${source}"`)
      }
    }
    assert.deepEqual(violations, [], violations.join('\n'))
  })

  test('features 层只依赖 contracts 与 node 内置模块', () => {
    // 六项增强必须能被"单独取下"：它们只能看见契约，看不见 core / backend /
    // host 的内部实现。这样任何一项的实现变化都不会传导到其他项。
    const violations = []
    for (const file of listJs(join(ROOT, 'features'))) {
      for (const source of importsOf(file)) {
        if (source.startsWith('node:')) continue
        if (!source.startsWith('.')) {
          violations.push(`${relative(ROOT, file)} imports external package ${source}`)
          continue
        }
        const target = resolveRel(file, source)
        if (target === null) continue
        const allowed = target.startsWith('contracts/') || target.startsWith('features/')
        if (!allowed) violations.push(`${relative(ROOT, file)} imports ${target} (features may only depend on contracts)`)
      }
    }
    assert.deepEqual(violations, [], violations.join('\n'))
  })
})
