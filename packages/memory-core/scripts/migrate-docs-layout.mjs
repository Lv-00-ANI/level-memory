#!/usr/bin/env node
/**
 * 把**平铺**的文档搬到它们 `path` 对应的语义目录里（`U-DOC-06`）。
 *
 * ## 为什么需要它
 *
 * 布局生效之前，所有文档都是 `<root>/<docId>.md`。布局生效之后，新文档
 * 会按 `path` 落到子目录，但**存量文档还在根目录**。不迁移的话，用户看到的
 * 仍是"根目录一堆哈希名 + 少数几个子目录"，语义目录只对一半文档成立。
 *
 * ## 安全三条
 *
 * 1. **默认 `--dry-run`**：不加 `--apply` 不改任何文件。批量搬文件是那种
 *    "跑完才发现不对"的操作，默认必须能先看。
 * 2. **幂等**：已经是正确位置的文档跳过；重复跑不会重复搬。
 * 3. **冲突即放弃那一条**：目标位置已有文件时**不覆盖**，记为 `failed`
 *    并继续处理其它文档 —— 一条失败不该让整批停下，但也不能悄悄盖掉别人的文件。
 *
 * ## 不动的文件
 *
 * | 文件 | 为什么不搬 |
 * |---|---|
 * | 没有 `path` 的文档 | 它本来就没有逻辑地址，平铺位置就是它的正确位置 |
 * | `.agent.md` / `README.md` | 不是文档集合的成员（自带语义） |
 * | `.layout.json` | 布局清单本身 |
 * | `<id>.v<N>.md` | 版本快照 —— 跟着**主文件**一起搬，不单独作为候选 |
 *
 * ## 用法
 *
 * ```bash
 * node scripts/migrate-docs-layout.mjs --root <文档根>            # 预演
 * node scripts/migrate-docs-layout.mjs --root <文档根> --apply    # 真搬
 * node scripts/migrate-docs-layout.mjs --root <文档根> --json     # 机器可读
 * ```
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { createDocRepo } from '../src/docs/git.js'
import { createLayout, identityOf, physicalRelOf } from '../src/docs/layout.js'

/** 平铺文档名：`<docId>.md`。 */
const FLAT_DOC_RE = /^(doc_[0-9a-f]{16})\.md$/

/** 版本快照名：`<docId>.v<N>.md`。 */
const FLAT_SNAPSHOT_RE = /^(doc_[0-9a-f]{16})\.v(\d+)\.md$/

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv
 * @returns {{ root?: string, apply: boolean, json: boolean }}
 */
function parseArgs(argv) {
  /** @type {{ root?: string, apply: boolean, json: boolean }} */
  const out = { apply: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--apply') out.apply = true
    else if (arg === '--dry-run') out.apply = false
    else if (arg === '--json') out.json = true
    else if (arg === '--root') {
      index += 1
      out.root = argv[index]
    } else if (arg.startsWith('--root=')) out.root = arg.slice('--root='.length)
  }
  return out
}

/**
 * 主流程。
 *
 * @param {{ root: string, apply: boolean, json: boolean }} options
 * @returns {{ scanned: number, migrated: number, skipped: number, failed: number, applied: boolean, details: { file: string, action: string, reason?: string, to?: string }[], commit?: string }}
 */
export function migrateLayout(options) {
  const root = resolve(options.root)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`not a directory: ${root}`)
  }

  const layout = createLayout({ root })
  const repo = createDocRepo({ root, now: () => new Date().toISOString() })

  /** @type {{ file: string, action: string, reason?: string, to?: string }[]} */
  const details = []
  /** @type {{ from: string, to: string }[]} 真正要搬的文件对 */
  const moves = []
  let scanned = 0
  let skipped = 0
  let failed = 0

  /** 根目录下的全部条目（只扫一层：平铺文档一定在根）。 */
  const names = readdirSync(root)
  /** @type {Map<string, number[]>} docId → 版本号列表 */
  const snapshots = new Map()
  for (const name of names) {
    const snap = FLAT_SNAPSHOT_RE.exec(name)
    if (snap === null) continue
    const list = snapshots.get(snap[1]) ?? []
    list.push(Number(snap[2]))
    snapshots.set(snap[1], list)
  }

  for (const name of names) {
    const flat = FLAT_DOC_RE.exec(name)
    if (flat === null) continue
    scanned += 1
    const docId = flat[1]
    const from = join(root, name)

    let text = ''
    try {
      text = readFileSync(from, 'utf8')
    } catch (error) {
      failed += 1
      details.push({ file: name, action: 'failed', reason: `unreadable: ${String(error)}` })
      continue
    }

    const identity = identityOf(text)
    if (identity === undefined) {
      // 不是我们的文档（没有 doc_id）—— 不碰。
      skipped += 1
      details.push({ file: name, action: 'skipped', reason: 'no doc_id in frontmatter' })
      continue
    }
    const logical = String(identity.logical ?? '').trim()
    if (logical.length === 0) {
      // 没有逻辑地址是**合法**状态：平铺就是它的正确位置。
      skipped += 1
      details.push({ file: name, action: 'skipped', reason: 'no logical path (flat is its home)' })
      continue
    }
    const rel = physicalRelOf(logical)
    if (rel === undefined) {
      failed += 1
      details.push({ file: name, action: 'failed', reason: `invalid logical path: ${JSON.stringify(logical)}` })
      continue
    }
    const to = join(root, rel.split('/').join(process.platform === 'win32' ? '\\' : '/'))
    if (to === from) {
      skipped += 1
      details.push({ file: name, action: 'skipped', reason: 'already at the target location' })
      continue
    }
    if (existsSync(to)) {
      failed += 1
      details.push({ file: name, action: 'failed', reason: `target already exists: ${rel}` })
      continue
    }

    moves.push({ from, to })
    details.push({ file: name, action: 'would-migrate', to: rel })

    // 版本快照跟着走：与主文件同目录、同 basename。
    const base = name.slice(0, -3)
    const targetDir = dirname(to)
    for (const version of snapshots.get(docId) ?? []) {
      const snapFrom = join(root, `${base}.v${version}.md`)
      const snapTo = join(targetDir, `${base}.v${version}.md`)
      if (to === snapFrom) continue
      moves.push({ from: snapFrom, to: snapTo })
    }
  }

  let commit
  if (options.apply && moves.length > 0) {
    for (const move of moves) {
      mkdirSync(dirname(move.to), { recursive: true })
      renameSync(move.from, move.to)
    }
    // 清单是缓存，但搬完立刻重建并**落盘**（`persist: true`）——
    // 读路径不写盘，写路径才写，这里属于"搬完之后确实要更新磁盘状态"。
    layout.rebuild({ persist: true })
    const initialised = repo.init()
    if (initialised.ok) {
      const committed = repo.commit({
        paths: moves.flatMap((move) => [move.from, move.to]),
        message: 'doc: migrate to semantic directory layout',
      })
      commit = committed.sha
    }
  }

  return {
    scanned,
    migrated: options.apply ? moves.length : details.filter((entry) => entry.action === 'would-migrate').length,
    skipped,
    failed,
    applied: options.apply,
    details,
    ...(commit === undefined ? {} : { commit }),
  }
}

const invokedDirectly = process.argv[1] !== undefined && /migrate-docs-layout\.mjs$/.test(process.argv[1])
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2))
  if (args.root === undefined) {
    console.error('usage: node scripts/migrate-docs-layout.mjs --root <docs root> [--apply] [--json]')
    process.exit(2)
  }
  const result = migrateLayout(args)
  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`文档根: ${resolve(args.root)}`)
    console.log(`模式: ${result.applied ? 'APPLY（真写）' : 'DRY-RUN（预演，不写任何文件）'}`)
    console.log(`扫描 ${result.scanned} / 迁移 ${result.migrated} / 跳过 ${result.skipped} / 失败 ${result.failed}`)
    if (result.commit !== undefined) console.log(`提交: 已提交 ${result.commit}`)
    console.log('')
    for (const detail of result.details) {
      const suffix = detail.to === undefined ? '' : ` → ${detail.to}`
      const reason = detail.reason === undefined ? '' : `  — ${detail.reason}`
      console.log(`  ${detail.action.padEnd(14)} ${detail.file}${suffix}${reason}`)
    }
  }
  process.exit(result.failed > 0 ? 1 : 0)
}