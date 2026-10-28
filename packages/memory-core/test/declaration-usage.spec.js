/**
 * 声明-使用对账（P0-1）。
 *
 * ## 这个测试解决什么
 *
 * 一份外部调研发现：`errors.js` 定义了 17 个错误码，**8 个从未被抛出**；
 * `EXTRACTION_CODES`、`GATE_CODES` 也有零引用项。而项目里没有任何机制
 * 会发现这件事——于是"声明了但没实现"会静默累积。
 *
 * 这个测试把"声明必须被使用"变成可机械检查的事实。
 *
 * ## 三类检查
 *
 * | 检查 | 抓什么 | 判据 |
 * |---|---|---|
 * | 1. 码必须被使用 | 声明了但没人用的码 | 常量引用 **或** 字符串值出现在源码里 |
 * | 2. 码值不得以字面量出现 | 用了字面量没用常量 | 除声明表外，源码里不应出现 `'gate-drop-short'` 这种裸字符串 |
 * | 3. 宿主服务承诺必须被访问 | 注释说"应传入 `ctx.xxx`"但从未访问 | 注释提到 `ctx.<name>` 就必须有真实访问 |
 *
 * ## 豁免机制
 *
 * 三类豁免，都必须是**显式**的：
 * - `@reserved(<ID>)`：这个码**永远不该被抛**（语义上是合法结果，不是错误）
 * - `@unimplemented(<ID>)`：这个码**打算用但还没接上**，已登记到 `docs/未完成清单.md`
 * - 声明表自身：`errors.js` 里的字面量是定义，不是使用
 *
 * 没有 ID 的豁免不算——那是 TODO 的老问题。
 *
 * @module test/declaration-usage.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 本包根。 */
const PKG = resolve(HERE, '..')
/** 仓库根。 */
const REPO = resolve(PKG, '..', '..')

/** 要扫的包（顺序无关）。 */
const PACKAGES = ['memory-core', 'memory-mcp', 'dsh-level-memory']

/** 不扫的目录。 */
const SKIP = new Set(['node_modules', 'dist', 'coverage'])

/**
 * 递归收集源码文件。
 *
 * @param {string} dir
 * @returns {string[]}
 */
function collectSource(dir) {
  /** @type {string[]} */
  const out = []
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    if (SKIP.has(name)) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...collectSource(full))
    else if (/\.(?:js|mjs)$/.test(full)) out.push(full)
  }
  return out
}

/** 所有包的全部源码文件。 */
const ALL_SOURCE = PACKAGES.flatMap((name) => collectSource(join(REPO, 'packages', name, 'src')))

/** 相对仓库根的路径，正斜杠。 */
function relPath(file) {
  return relative(REPO, file).replace(/\\/g, '/')
}

/** 一行是否在注释里（粗略但够用：以 // 或 * 开头）。 */
function isCommentLine(line) {
  return /^\s*(?:\/\/|\*|\/\*)/.test(line)
}

/**
 * 从 `errors.js` 里解析一个 `Object.freeze({...})` 表。
 *
 * 同时收集每一条上面的豁免标记：标记写在**定义行的上一行**，
 * 形态是 `// @reserved(ID) ...` 或 `@unimplemented(ID) ...`。
 *
 * @param {string} source
 * @param {string} tableName
 * @returns {{ key: string, value: string, line: number, exemption: string | undefined }[]}
 */
function parseCodeTable(source, tableName) {
  const lines = source.split('\n')
  const startAt = lines.findIndex((line) => line.includes(`export const ${tableName} = Object.freeze(`))
  if (startAt < 0) return []

  /** @type {{ key: string, value: string, line: number, exemption: string | undefined }[]} */
  const entries = []
  /** @type {string | undefined} */
  let pendingExemption

  for (let index = startAt + 1; index < lines.length; index += 1) {
    const line = lines[index]
    // 表在 `})` 处结束。
    if (/^\}\)/.test(line)) break

    // 收集豁免标记（可能跨多行注释，只需要拿到 ID 与类型）。
    const marker = /@(reserved|unimplemented)\(\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\s*\)/.exec(line)
    if (marker !== null) {
      pendingExemption = `${marker[1]}:${marker[2]}`
      continue
    }

    // 形如 `  KEY: 'value',`
    const entry = /^\s{2}([A-Z][A-Z0-9_]*):\s*'([^']+)'\s*,?\s*$/.exec(line)
    if (entry === null) continue
    entries.push({
      key: entry[1],
      value: entry[2],
      line: index + 1,
      exemption: pendingExemption,
    })
    pendingExemption = undefined
  }
  return entries
}

/** `errors.js` 的全文。 */
const ERRORS_SOURCE = readFileSync(join(PKG, 'src', 'contract', 'errors.js'), 'utf8')
/** `errors.js` 的绝对路径（用它排除"声明表自身"）。 */
const ERRORS_FILE = resolve(PKG, 'src', 'contract', 'errors.js')

/** 三张码表。 */
const TABLES = {
  ERR: parseCodeTable(ERRORS_SOURCE, 'ERR'),
  GATE_CODES: parseCodeTable(ERRORS_SOURCE, 'GATE_CODES'),
  EXTRACTION_CODES: parseCodeTable(ERRORS_SOURCE, 'EXTRACTION_CODES'),
}

// ── 检查 1：每个码必须被使用 ──

describe('P0-1 检查一：每个码必须被使用', () => {
  for (const [tableName, entries] of Object.entries(TABLES)) {
    test(`${tableName}：${entries.length} 个码，要么被引用，要么标了豁免`, () => {
      /** @type {string[]} */
      const problems = []

      for (const entry of entries) {
        if (entry.exemption !== undefined) continue

        // 判据 A：形如 `ERR.NOT_FOUND` 的常量引用（任意包）。
        const constRef = new RegExp(`\\b${tableName}\\.${entry.key}\\b`)
        const usedAsConstant = ALL_SOURCE.some((file) => {
          if (resolve(file) === ERRORS_FILE) return false
          return constRef.test(readFileSync(file, 'utf8'))
        })
        if (usedAsConstant) continue

        // 判据 B：字符串值出现在源码里（说明语义还活着，只是用了字面量）。
        // 这一档**记为违规但不致命**——检查二会单独抓字面量重复。
        const usedAsLiteral = ALL_SOURCE.some((file) => {
          if (resolve(file) === ERRORS_FILE) return false
          return readFileSync(file, 'utf8').includes(`'${entry.value}'`) || readFileSync(file, 'utf8').includes(`"${entry.value}"`)
        })
        if (usedAsLiteral) continue

        problems.push(
          `${tableName}.${entry.key}（${entry.value}）零引用：` +
            '既没有代码抛/用它，也没有它的字符串值。要么用起来，要么标 @reserved 说明为什么保留。',
        )
      }

      assert.deepEqual(problems, [], `\n  ${problems.join('\n  ')}\n`)
    })
  }

  test('每张表都解析出了内容（防止解析器失效导致测试永远绿）', () => {
    // 早先这里写的是魔法数字（ERR >= 15）。问题不是数字错了，是**它会长**：
    // 删掉几个码之后守卫自己就红了，而红的原因跟"解析器坏了"毫无关系。
    //
    // 改成结构性断言：数量给一个宽松下界，真正的判据是"解析出来的东西
    // 长得像这张表"。解析器若抓错东西，下面的前缀检查会红。
    assert.ok(TABLES.ERR.length >= 10, `ERR 只解析出 ${TABLES.ERR.length} 个码，解析器可能坏了`)
    assert.ok(TABLES.ERR.every((entry) => entry.value.startsWith('E_')), 'ERR 的每个值都应以 E_ 开头')
    assert.ok(TABLES.GATE_CODES.length >= 8, `GATE_CODES 只解析出 ${TABLES.GATE_CODES.length} 个`)
    assert.ok(TABLES.GATE_CODES.every((entry) => entry.value.startsWith('gate-')), 'GATE_CODES 的值应以 gate- 开头')
    assert.ok(TABLES.EXTRACTION_CODES.length >= 6, `EXTRACTION_CODES 只解析出 ${TABLES.EXTRACTION_CODES.length} 个`)
    // 抽取码刻意不带统一前缀（`written` / `no-signal` ……），所以查"值不含空格"
    // 而不是查前缀 —— 断言要贴着事实写，不能为了整齐编一个约束。
    assert.ok(TABLES.EXTRACTION_CODES.every((entry) => /^[a-z][a-z-]*$/.test(entry.value)), 'EXTRACTION_CODES 的值应是连字符小写')
  })
})

// ── 检查 2：码值不得以字面量出现 ──

describe('P0-1 检查二：码值不得以裸字符串出现（应用常量）', () => {
  /**
   * 一行是否是「声明行」——即字面量出现在 `KEY: 'value'` 的位置。
   *
   * 为什么需要这个豁免：任何**声明表**（core 的 `errors.js`、将来插件侧的表）
   * 都必然让字面量出现在声明位置。检查的目标是「使用处不该用字面量」，
   * 不是「声明处不能用字面量」。
   */
  function isDeclarationLine(line) {
    return /^\s*[A-Za-z_][A-Za-z0-9_]*:\s*'[^']+'\s*,?\s*$/.test(line)
  }

  for (const [tableName, entries] of Object.entries(TABLES)) {
    test(`${tableName}：源码的使用处不应出现它的字符串值`, () => {
      /** @type {string[]} */
      const problems = []

      for (const entry of entries) {
        for (const file of ALL_SOURCE) {
          if (resolve(file) === ERRORS_FILE) continue
          const lines = readFileSync(file, 'utf8').split('\n')
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index]
            if (isCommentLine(line)) continue
            if (isDeclarationLine(line)) continue
            if (line.includes(`'${entry.value}'`) || line.includes(`"${entry.value}"`)) {
              problems.push(
                `${relPath(file)}:${index + 1} 用了裸字符串 "${entry.value}"，` +
                  `应改用 ${tableName}.${entry.key}`,
              )
            }
          }
        }
      }

      assert.deepEqual(problems, [], `\n  ${problems.join('\n  ')}\n`)
    })
  }
})

// ── 检查 3：宿主服务承诺必须被访问 ──

describe('P0-1 检查三：注释里承诺的 ctx.<service> 必须真的被访问', () => {
  test('每个 ctx.<name> 承诺都有真实访问，或标了豁免', () => {
    /** @type {string[]} */
    const problems = []
    /** 收集到多少个承诺（防止零命中导致测试无意义）。 */
    let promises = 0

    for (const file of ALL_SOURCE) {
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]
        if (!isCommentLine(line)) continue
        // 只认"承诺句式"：出现 应 / should / 必须。
        if (!/应|should|必须/.test(line)) continue

        for (const match of line.matchAll(/`?(ctx\.[a-zA-Z_][a-zA-Z0-9_]*)`?/g)) {
          const id = match[1]
          const name = id.slice(4)
          promises += 1

          // 附近（上下 3 行）有豁免标记则跳过。
          const nearby = lines.slice(Math.max(0, index - 3), index + 4).join('\n')
          if (/@(?:reserved|unimplemented)\(\s*[A-Z]/.test(nearby)) continue

          // 在**同一包**的源码里找对它的真实访问（非注释行）。
          const pkgRoot = PACKAGES.map((name2) => join(REPO, 'packages', name2)).find((root) => file.startsWith(root))
          assert.ok(pkgRoot !== undefined)
          const used = collectSource(join(pkgRoot, 'src')).some((other) =>
            readFileSync(other, 'utf8')
              .split('\n')
              .some(
                (otherLine) =>
                  !isCommentLine(otherLine) &&
                  (otherLine.includes(`ctx.${name}`) ||
                    otherLine.includes(`this.ctx.${name}`) ||
                    otherLine.includes(`context.${name}`)),
              ),
          )
          if (used) continue

          problems.push(
            `${relPath(file)}:${index + 1} 注释承诺了 \`${id}\`，但代码里从未访问它。` +
              '要么接上，要么标 @unimplemented 登记到未完成清单。',
          )
        }
      }
    }

    // 至少要扫到 1 个承诺，否则这条测试形同虚设。
    assert.ok(promises >= 1, '一个 ctx.<name> 承诺都没扫到——检查规则可能失效了')
    assert.deepEqual(problems, [], `\n  ${problems.join('\n  ')}\n`)
  })
})
