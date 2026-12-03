// 未完成项标记的收集与对账。
//
// ## 这个脚本解决什么
//
// 一份外部调研发现：本项目的问题不是「不会做」，而是「做了没做完、且没人发现」。
// 证据是 8 个零引用错误码、`tokenMeter` 只出现在注释里、入口文件零测试覆盖。
//
// 根因：**项目不记录未完成**。所以「做了一半」不会累积成债务清单。
//
// 这个脚本是那个缺失机制的执行部分：
//   1. 扫源码里所有 `@unimplemented(<ID>)` / `@reserved(<ID>)` 标记
//   2. 读 `docs/未完成清单.md` 里登记的 ID
//   3. **只许标记里有、清单里没有**——那说明某人写了个标记但忘了登记
//
// 反过来（清单有、代码没标记）是允许的：清单也记录「这个能力整体没做」
// 这种没有具体代码位置的项。
//
// 用法：node packages/memory-core/scripts/check-unimplemented.mjs
// 退出码：0 = 无孤儿标记；1 = 有孤儿标记（忘了登记到清单）

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 包根。 */
const PKG = resolve(HERE, '..')
/** 仓库根。 */
const REPO = resolve(PKG, '..', '..')
/** 所有要扫的包目录（跳过不入库的参考与脚本目录）。 */
const PACKAGES = ['memory-core', 'dsh-level-mcp-placeholder', 'dsh-level-memory', 'memory-mcp'].filter(
  (name) => name !== 'dsh-level-mcp-placeholder',
)

/** 这些目录不参与扫描：别人的代码、一次性脚本、构建产物。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '外部参考', '本地脚本', '后端设计测试', 'dist', 'coverage'])

/**
 * 递归收集 .js / .mjs / .cjs 文件。
 *
 * @param {string} dir
 * @returns {string[]}
 */
function collectFiles(dir) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    let stat
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      out.push(...collectFiles(full))
      continue
    }
    if (/\.(?:js|mjs|cjs)$/.test(name)) out.push(full)
  }
  return out
}

// ── 1. 扫标记 ──

/** 标记形态：`@unimplemented(U-ERR-01)` 或 `@reserved(R-ESC-01)`。 */
const MARKER_RE = /@(?:unimplemented|reserved)\(\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\s*\)/g

/**
 * 本文件自身不参与扫描。
 *
 * 原因：它内部会**定义**标记的正则，而正则源码里含 `@unimplemented(...)` 的
 * 字面形态——扫自己会把示例当成真的标记。（第一版就踩了这个坑：报了 2 个
 * 假阳性，全都指向本文件的第 73 行。）
 */
const SELF = fileURLToPath(import.meta.url)

/** @type {Map<string, { id: string, kind: string, file: string, line: number }[]>} */
const found = new Map()

for (const pkg of PACKAGES) {
  for (const file of collectFiles(join(REPO, 'packages', pkg))) {
    if (resolve(file) === resolve(SELF)) continue
    const text = readFileSync(file, 'utf8')
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      MARKER_RE.lastIndex = 0
      let match
      while ((match = MARKER_RE.exec(lines[index])) !== null) {
        const id = match[1]
        const kind = match[0].startsWith('@reserved') ? 'reserved' : 'unimplemented'
        const bucket = found.get(id)
        const entry = { id, kind, file: relative(REPO, file).replace(/\\/g, '/'), line: index + 1 }
        if (bucket === undefined) found.set(id, [entry])
        else bucket.push(entry)
      }
    }
  }
}

// ── 2. 读清单里登记的 ID ──

const regPath = join(REPO, 'docs', '未完成清单.md')
let registryText = ''
try {
  registryText = readFileSync(regPath, 'utf8')
} catch {
  console.error(`[unimplemented] 读不到清单：${regPath}`)
  process.exit(1)
}

/** 清单里出现的所有 `X-...` 形式的 ID（在表格单元格或反引号里）。 */
const REGISTRY_RE = /\b([UR]-(?:CAP|ERR|PROM|TST|FIX|SEC|P2|DOC|ATTR|ESC|HIST|VEC|DEL|GUARD)-\d{2})\b/g
/** @type {Set<string>} */
const registered = new Set()
for (const match of registryText.matchAll(REGISTRY_RE)) registered.add(match[1])

/**
 * 清单里**已划掉**（`~~` 包裹）的 ID，即"已完成"的项。
 *
 * ## 为什么这个集合必须有
 *
 * 第一版只查「标记的 ID 在不在清单里」。于是出现了一个漏洞：
 * 某一项写完了、清单里划掉了，但代码里那个 `@unimplemented` 标记忘了删。
 *
 * 那个标记于是变成一句**谎话**：它说"这里未实现"，而事实上已经实现了。
 * 而检查会照样通过 —— 因为 ID 确实还在清单里（只是被划掉了）。
 *
 * 自检时正是这么发现两处（`U-PROM-03`、`U-SEC-01`）：清单说已修，
 * 代码里还挂着"未实现"。这类陈旧注释比没有注释更糟，因为它会让
 * 后来的维护者以为这里有坑，或者反过来——以为这里有 TODO 所以不用管。
 *
 * @type {Set<string>}
 */
const completed = new Set()
for (const match of registryText.matchAll(/~~\s*`([UR]-[A-Z0-9]+-\d{2})`\s*~~/g)) {
  completed.add(match[1])
}

// ── 3. 对账 ──

const orphans = [...found.entries()].filter(([id]) => !registered.has(id))
const pending = [...registered].filter((id) => !found.has(id))
/** 标记还在、但清单说这项已经完成 —— 陈旧标记。 */
const stale = [...found.entries()].filter(([id]) => completed.has(id))

console.log('')
console.log('=== 未完成项对账 ===')
console.log('')
console.log(`清单登记: ${registered.size} 项`)
console.log(`代码标记: ${found.size} 个 ID（共 ${[...found.values()].reduce((n, list) => n + list.length, 0)} 处）`)
console.log('')

if (found.size > 0) {
  console.log('--- 代码里的标记 ---')
  for (const [id, list] of [...found.entries()].sort()) {
    const mark = completed.has(id) ? '!' : registered.has(id) ? '✓' : '✗'
    const note = completed.has(id) ? '  ← 清单说这项已完成，标记该删了' : ''
    console.log(`  ${mark} ${id.padEnd(14)} ${list[0].kind.padEnd(14)} ${list[0].file}:${list[0].line}${note}`)
    for (const extra of list.slice(1)) console.log(`    ${' '.repeat(15)} ${extra.file}:${extra.line}`)
  }
  console.log('')
}

if (orphans.length > 0) {
  console.error('--- 孤儿标记（写了标记但没登记到清单）---')
  for (const [id, list] of orphans) {
    console.error(`  ${id}  @ ${list[0].file}:${list[0].line}`)
  }
  console.error('')
  console.error('修法：把这些 ID 登记到 docs/未完成清单.md，或删掉标记。')
  console.error('规则：允许存在未完成项，不允许存在无 ID 的未完成项。')
  process.exit(1)
}

if (stale.length > 0) {
  console.error('--- 陈旧标记（清单说已完成，代码里还挂着）---')
  for (const [id, list] of stale) {
    console.error(`  ${id}  @ ${list[0].file}:${list[0].line}`)
  }
  console.error('')
  console.error('这类标记比没有标记更糟：它说"这里未实现"，而事实上已经实现了，')
  console.error('后来的人会照着它去查一个不存在的坑。')
  console.error('')
  console.error('修法：把标记换成一句"已修（<哪个提交>）：现在怎么做的"。')
  process.exit(1)
}

console.log('✓ 没有孤儿标记：代码里每一处标记都在清单里有对应条目。')
if (pending.length > 0) {
  console.log('')
  console.log(`提示：清单里有 ${pending.length} 项没有代码标记（这是允许的——它们可能是"整体没做"的能力）：`)
  console.log(`  ${pending.sort().join(', ')}`)
}
console.log('')
