/**
 * 入口文件测试（P0-3）。
 *
 * ## 为什么这条测试最要紧
 *
 * `cordis.patch.yml` 是 DSH 发现本插件的**唯一入口**（`package.json` 的
 * `dsh.bundle.patch` 指向它）。而它在 `test/` 里**零覆盖**。
 *
 * 后果很具体：补丁写错不会报错，只会让插件**静默不加载**——
 * 测试全绿、功能全无。那正是本项目最怕的失效形态（静默失效）。
 *
 * ## 检查什么
 *
 * | 检查 | 抓什么 |
 * |---|---|
 * | 路径可达 | `dsh.bundle.patch` 指向的文件必须存在 |
 * | 结构 | 顶层是 `insert:` 列表，恰好一个条目 |
 * | `id` | 必须等于代码导出的 Cordis 插件名（`src/index.js` 的 `name`） |
 * | `name` | 必须等于 `package.json` 的包名 |
 * | `config` | 键必须被 `resolveConfig` 认识；`configPath` 是字符串、`failOpen` 是布尔 |
 *
 * ## 为什么手写 YAML 解析
 *
 * 本项目**零运行时依赖**（连测试也不该为了一件事引一个 YAML 库）。
 * 这里只解析 `cordis.patch.yml` 这一种固定形状——**刻意不做通用解析器**，
 * 因为通用解析器的错误比专用解析器难查得多。
 *
 * 代价：如果将来补丁文件的形状变了（比如加了 `override`），这个解析器
 * 会解析不出来。那时**测试会红**，而不是静默放过——这正是我们要的。
 *
 * @module test/host/patch-entry.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { name as PLUGIN_NAME, resolveConfig } from '../../src/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 包根。 */
const PKG = resolve(HERE, '..', '..')

/** `package.json` 的内容。 */
const PKG_JSON = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))

/**
 * 解析 `cordis.patch.yml` 的固定形状。
 *
 * 目标形状（唯一支持的）：
 *
 * ```yaml
 * - insert:
 *     - id: <plugin-id>
 *       name: '<package-name>'
 *       config:
 *         <key>: <scalar>
 * ```
 *
 * 返回 `undefined` 表示形状不认识——调用方应把它当成失败，
 * **而不是当成"没有"**。
 *
 * @param {string} text
 * @returns {{ entries: { id: string, name: string, config: Record<string, string | number | boolean> }[] } | undefined}
 */
export function parsePatchShape(text) {
  const lines = String(text ?? '').split(/\r?\n/)

  /** 去掉行尾注释（但保护引号内的 `#`）。 */
  const stripComment = (line) => {
    let inSingle = false
    for (let index = 0; index < line.length; index += 1) {
      const ch = line[index]
      if (ch === "'") inSingle = !inSingle
      if (ch === '#' && !inSingle) return line.slice(0, index)
    }
    return line
  }

  /** 解析一个 YAML 标量（这里只支持字符串/bool/number/null）。 */
  const scalar = (raw) => {
    const text_ = raw.trim()
    if (text_.length === 0) return ''
    if (text_.startsWith("'") && text_.endsWith("'") && text_.length >= 2) {
      return text_.slice(1, -1).replace(/''/g, "'")
    }
    if (text_ === 'true') return true
    if (text_ === 'false') return false
    if (text_ === 'null' || text_ === '~') return null
    if (/^-?\d+(?:\.\d+)?$/.test(text_)) return Number(text_)
    return text_
  }

  // 找 `- insert:` 那一行。
  const insertAt = lines.findIndex((line) => /^\s*-\s*insert:\s*$/.test(stripComment(line)))
  if (insertAt < 0) return undefined

  /** @type {{ id: string, name: string, config: Record<string, string | number | boolean> }[]} */
  const entries = []
  /** @type {{ id?: string, name?: string, config: Record<string, string | number | boolean> } | undefined} */
  let current
  /** 当前是否在 `config:` 块里。 */
  let inConfig = false

  for (let index = insertAt + 1; index < lines.length; index += 1) {
    const line = stripComment(lines[index])
    if (line.trim().length === 0) continue

    // 顶层结束（回到列 0 的非空行且不是列表项）。
    if (/^\S/.test(line)) break

    const item = /^\s{4}-\s+(.+)$/.exec(line)
    if (item !== null) {
      // 新条目开始。
      if (current !== undefined) entries.push({ id: current.id ?? '', name: current.name ?? '', config: current.config })
      current = { config: {} }
      inConfig = false
      const inline = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(item[1])
      if (inline !== null) {
        if (inline[1] === 'id') current.id = String(scalar(inline[2]))
        if (inline[1] === 'name') current.name = String(scalar(inline[2]))
        if (inline[1] === 'config') {
          inConfig = inline[2].trim().length === 0
        }
      }
      continue
    }

    const field = /^\s{6}([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (field !== null && current !== undefined) {
      if (field[1] === 'config') {
        inConfig = field[2].trim().length === 0
        continue
      }
      if (field[1] === 'id') {
        current.id = String(scalar(field[2]))
        inConfig = false
        continue
      }
      if (field[1] === 'name') {
        current.name = String(scalar(field[2]))
        inConfig = false
        continue
      }
      // 其他字段不进 config。
      inConfig = false
      continue
    }

    const configField = /^\s{8}([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (configField !== null && current !== undefined && inConfig) {
      current.config[configField[1]] = /** @type {any} */ (scalar(configField[2]))
      continue
    }
  }
  if (current !== undefined) entries.push({ id: current.id ?? '', name: current.name ?? '', config: current.config })

  if (entries.length === 0) return undefined
  return { entries }
}

/**
 * 校验补丁，返回问题列表（空 = 通过）。
 *
 * 抽成函数是为了让"故意改错必须红"这条验收能被测试到：
 * 同一个校验器，喂真文件要过，喂改错的文件要不成。
 *
 * @param {object} input
 * @param {string} input.text 补丁文件内容。
 * @param {string} input.packageName `package.json` 的包名。
 * @param {string} input.pluginName 代码导出的 Cordis 插件名。
 * @param {readonly string[]} input.acceptedConfigKeys `resolveConfig` 认识的键。
 * @returns {string[]}
 */
export function validatePatch(input) {
  /** @type {string[]} */
  const issues = []

  const parsed = parsePatchShape(input.text)
  if (parsed === undefined) {
    return ['补丁文件没有可识别的 `- insert:` 结构（形状变了？解析器需要更新）']
  }

  if (parsed.entries.length !== 1) {
    issues.push(`insert 列表应当恰好 1 个条目，实际 ${parsed.entries.length} 个`)
  }

  for (const entry of parsed.entries) {
    if (entry.id.length === 0) {
      issues.push('条目缺少 `id`')
    } else if (entry.id !== input.pluginName) {
      issues.push(
        `条目的 id "${entry.id}" 与代码导出的插件名 "${input.pluginName}" 不一致；` +
          'DSH 按 id 匹配设置面，不一致会让配置读不到',
      )
    }

    if (entry.name.length === 0) {
      issues.push('条目缺少 `name`')
    } else if (entry.name !== input.packageName) {
      issues.push(`条目的 name "${entry.name}" 与 package.json 的包名 "${input.packageName}" 不一致；插件装不上`)
    }

    for (const key of Object.keys(entry.config)) {
      if (!input.acceptedConfigKeys.includes(key)) {
        issues.push(`config 里有 resolveConfig 不认识的键 "${key}"（会被静默忽略）`)
      }
    }

    if ('configPath' in entry.config && typeof entry.config.configPath !== 'string') {
      issues.push(`config.configPath 应当是字符串，实际是 ${typeof entry.config.configPath}`)
    }
    if ('failOpen' in entry.config && typeof entry.config.failOpen !== 'boolean') {
      issues.push(`config.failOpen 应当是布尔，实际是 ${typeof entry.config.failOpen}`)
    }
  }

  return issues
}

// ── 真实文件 ──

const PATCH_REL = PKG_JSON.dsh?.bundle?.patch
const PATCH_PATH = typeof PATCH_REL === 'string' ? join(PKG, PATCH_REL) : undefined

describe('P0-3 入口文件：cordis.patch.yml', () => {
  test('package.json 的 dsh.bundle.patch 指向一个存在的文件', () => {
    assert.equal(typeof PATCH_REL, 'string', 'package.json 缺少 dsh.bundle.patch —— DSH 找不到插件')
    assert.ok(existsSync(/** @type {string} */ (PATCH_PATH)), `补丁文件不存在：${String(PATCH_PATH)}`)
  })

  test('补丁文件通过全部结构校验', () => {
    const text = readFileSync(/** @type {string} */ (PATCH_PATH), 'utf8')
    const issues = validatePatch({
      text,
      packageName: String(PKG_JSON.name),
      pluginName: PLUGIN_NAME,
      acceptedConfigKeys: Object.keys(resolveConfig({})),
    })
    assert.deepEqual(issues, [], `\n  ${issues.join('\n  ')}\n`)
  })

  test('解析器真的解析出了条目（防止解析失败被误当成通过）', () => {
    const text = readFileSync(/** @type {string} */ (PATCH_PATH), 'utf8')
    const parsed = parsePatchShape(text)
    assert.ok(parsed !== undefined, '解析器返回 undefined —— 补丁形状与解析器不匹配')
    assert.equal(parsed.entries.length, 1)
    assert.equal(parsed.entries[0].id, PLUGIN_NAME)
    assert.equal(parsed.entries[0].name, PKG_JSON.name)
  })

  test('config 里的值类型与 resolveConfig 的期望一致', () => {
    const text = readFileSync(/** @type {string} */ (PATCH_PATH), 'utf8')
    const parsed = /** @type {NonNullable<ReturnType<typeof parsePatchShape>>} */ (parsePatchShape(text))
    const config = parsed.entries[0].config

    // **先断言解析器真的解析出了 config**——否则下面的类型检查会空转。
    // （这是"防止测试永远绿"的必要一步：vacuously true 的断言比没有断言更糟，
    //  因为它让人以为覆盖到了。）
    assert.ok(Object.keys(config).length > 0, '解析器没解析出 config —— 下面的类型检查会空转')

    const resolved = resolveConfig(config)
    assert.equal(typeof resolved.configPath, 'string')
    assert.equal(typeof resolved.failOpen, 'boolean')
    if ('failOpen' in config) {
      assert.equal(resolved.failOpen, config.failOpen, 'failOpen 被静默回落了，说明补丁里的值类型不对')
    }
    if ('configPath' in config) {
      assert.equal(resolved.configPath, config.configPath, 'configPath 被静默回落了')
    }
  })
})

// ── 反向验证：改错必须红（这是补丁 P0-3 的验收判据）──

describe('P0-3 反向验证：故意改错必须被抓住', () => {
  /** 真实文件的内容（每个用例基于它改一处）。 */
  const REAL = readFileSync(/** @type {string} */ (PATCH_PATH), 'utf8')

  /** 用真实包名/插件名校验一段文本。 */
  function check(text) {
    return validatePatch({
      text,
      packageName: String(PKG_JSON.name),
      pluginName: PLUGIN_NAME,
      acceptedConfigKeys: Object.keys(resolveConfig({})),
    })
  }

  test('**改错 name** → 必须报错（补丁 P0-3 的验收判据）', () => {
    const broken = REAL.replace(`'${PKG_JSON.name}'`, "'@level0000x/typo-name'")
    assert.notEqual(broken, REAL, '替换没生效，这个用例就白测了')
    const issues = check(broken)
    assert.ok(issues.length > 0, '改错 name 却没报错 —— 入口测试没有起作用')
    assert.ok(issues.some((issue) => issue.includes('name')), `报错应当提到 name：${issues.join('; ')}`)
  })

  test('改错 id → 必须报错', () => {
    const broken = REAL.replace(`- id: ${PLUGIN_NAME}`, '- id: wrong-id')
    assert.notEqual(broken, REAL)
    const issues = check(broken)
    assert.ok(issues.some((issue) => issue.includes('id')), `报错应当提到 id：${issues.join('; ')}`)
  })

  test('config 里加一个未知键 → 必须报错（否则会被静默忽略）', () => {
    const broken = REAL.replace('        failOpen: true', '        failOpen: true\n        notARealOption: 1')
    assert.notEqual(broken, REAL)
    const issues = check(broken)
    assert.ok(
      issues.some((issue) => issue.includes('notARealOption')),
      `未知配置键应当被抓住：${issues.join('; ')}`,
    )
  })

  test('failOpen 写成字符串 → 必须报错', () => {
    const broken = REAL.replace('failOpen: true', "failOpen: 'yes'")
    assert.notEqual(broken, REAL)
    const issues = check(broken)
    assert.ok(issues.some((issue) => issue.includes('failOpen')), `类型错误应当被抓住：${issues.join('; ')}`)
  })

  test('删掉 insert 结构 → 必须报错（不是静默通过）', () => {
    const issues = check('# 只剩注释，没有 insert\n')
    assert.ok(issues.length > 0, '形状不认识的补丁必须报错，不能当成"没有"')
  })

  test('两个条目 → 必须报错（本插件只该装一次）', () => {
    const duplicated = `${REAL}\n    - id: ${PLUGIN_NAME}\n      name: '${PKG_JSON.name}'\n`
    const issues = check(duplicated)
    assert.ok(issues.some((issue) => issue.includes('恰好 1 个')), `重复条目应当被抓住：${issues.join('; ')}`)
  })
})
