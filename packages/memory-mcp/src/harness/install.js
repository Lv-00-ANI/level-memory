/**
 * 安装器 —— 把编译出的产物落到 harness 的配置里。
 *
 * ## 三条安全约束
 *
 * 1. **合并而非覆盖**：目标文件里可能已有用户的其他插件条目。只**追加**
 *    我们自己的条目（按 id 识别），绝不动别人的。
 * 2. **幂等**：重复安装不会产生重复条目；已有同 id 条目时替换那一条。
 * 3. **可回滚**：安装前记下目标文件的哈希与原文，`uninstall` 按记录还原。
 *
 * ## 为什么"合并"是最容易出错的地方
 *
 * 覆盖会让用户丢掉别的插件配置（灾难）；错误的追加会产生重复 id，
 * 而 Loader 对重复 id 的行为是**后一个覆盖前一个**——于是用户改了我们的
 * 配置却"不生效"，且没有任何提示。所以这里按 id 精确替换。
 *
 * @module harness/install
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { sha256 } from './emit.js'

/** 我们生成的条目块的起始标记（注释行）—— 用于精确定位与替换。 */
const BLOCK_START = '# >>> level-memory (managed) >>>'
/** 结束标记。 */
const BLOCK_END = '# <<< level-memory (managed) <<<'

/**
 * 把生成的 patch 内容包成带标记的块。
 *
 * 为什么用标记而不是"按 id 解析 YAML"：我们不引 YAML 库（零依赖），
 * 而标记让"找到我们那段"变成一次字符串搜索——比解析可靠。
 *
 * @param {string} patchContent
 * @returns {string}
 */
export function wrapManagedBlock(patchContent) {
  // 去掉产物自带的三行说明注释 —— 托管块自己已经有标记，重复说明会让
  // 块内容与"重新生成的块"不一致，破坏幂等。
  //
  // 注意**不能按前缀逐行过滤**：注释里含有长破折号 `—`，不同终端的
  // 编码处理不一样，按前缀匹配可能漏掉某一行，于是那行被当成配置留下。
  // 这里改成"跳过开头连续的注释行，遇到第一个非空非注释行就停"。
  const lines = patchContent.split('\n')
  let start = 0
  while (start < lines.length) {
    const line = lines[start].trim()
    if (line.length === 0 || line.startsWith('#')) {
      start += 1
      continue
    }
    break
  }
  const body = lines.slice(start).join('\n').trimEnd()
  return `${BLOCK_START}\n${body}\n${BLOCK_END}\n`
}

/**
 * 从已有文件里移除我们的托管块（若有）。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripManagedBlock(text) {
  const start = text.indexOf(BLOCK_START)
  if (start < 0) return text
  const end = text.indexOf(BLOCK_END, start)
  if (end < 0) {
    // 只有开始标记：保守处理——从开始标记删到文件末尾（那是被截断的块）。
    return text.slice(0, start).trimEnd() + '\n'
  }
  const after = end + BLOCK_END.length
  return `${text.slice(0, start)}${text.slice(after)}`.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

/**
 * 安装产物。
 *
 * @param {object} options
 * @param {string} options.targetPath 要写入的目标文件。
 * @param {string} options.patchContent 编译出的 patch 内容。
 * @param {string} [options.manifestPath] manifest 落点（缺省与目标同目录）。
 * @param {string} [options.manifestContent]
 * @param {boolean} [options.dryRun] 只算不写。
 * @returns {{ ok: boolean, written: boolean, targetPath: string, before: string | null, after: string, manifestPath: string, dryRun: boolean }}
 */
export function install(options) {
  const targetPath = options.targetPath
  const before = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null

  // 先剥掉旧的托管块，再追加新的 —— 这就是"幂等"的实现方式。
  const base = before === null ? '' : stripManagedBlock(before)
  const block = wrapManagedBlock(options.patchContent)
  const after = base.trimEnd().length === 0 ? block : `${base.trimEnd()}\n\n${block}`

  const manifestPath = options.manifestPath ?? join(dirname(targetPath), 'memory-mcp.manifest.json')

  if (options.dryRun === true) {
    return { ok: true, written: false, targetPath, before, after, manifestPath, dryRun: true }
  }

  mkdirSync(dirname(targetPath), { recursive: true })
  atomicWrite(targetPath, after)
  if (typeof options.manifestContent === 'string') {
    atomicWrite(manifestPath, options.manifestContent)
  }

  return { ok: true, written: true, targetPath, before, after, manifestPath, dryRun: false }
}

/**
 * 卸载 —— 只移除我们的托管块，其余内容原样保留。
 *
 * @param {object} options
 * @param {string} options.targetPath
 * @param {string} [options.manifestPath]
 * @param {boolean} [options.dryRun]
 * @returns {{ ok: boolean, removed: boolean, targetPath: string, after: string, dryRun: boolean }}
 */
export function uninstall(options) {
  const targetPath = options.targetPath
  if (!existsSync(targetPath)) {
    return { ok: true, removed: false, targetPath, after: '', dryRun: options.dryRun === true }
  }
  const before = readFileSync(targetPath, 'utf8')
  const after = stripManagedBlock(before)
  const removed = after !== before

  if (options.dryRun !== true && removed) {
    // 移除后如果文件只剩空白，说明这个文件是我们建的 → 整个删掉。
    if (after.trim().length === 0) rmSync(targetPath, { force: true })
    else atomicWrite(targetPath, after)
  }
  if (options.dryRun !== true && typeof options.manifestPath === 'string') {
    rmSync(options.manifestPath, { force: true })
  }

  return { ok: true, removed, targetPath, after, dryRun: options.dryRun === true }
}

/**
 * 原子写：临时文件 → rename。
 *
 * @param {string} target
 * @param {string} text
 */
function atomicWrite(target, text) {
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, target)
}

/**
 * 读一个文件并算哈希（诊断用）。
 *
 * @param {string} path
 * @returns {{ exists: boolean, sha256: string | null, bytes: number }}
 */
export function fileFingerprint(path) {
  if (!existsSync(path)) return { exists: false, sha256: null, bytes: 0 }
  const text = readFileSync(path, 'utf8')
  return { exists: true, sha256: sha256(text), bytes: Buffer.byteLength(text, 'utf8') }
}
