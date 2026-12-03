#!/usr/bin/env node
/**
 * 把旧形态（扁平 frontmatter + 正文）的文档迁移成**三部分形态**。
 *
 * ## 为什么需要一个显式工具，而不是"读取时顺手升级"
 *
 * 读取必须无副作用：一次 `memory_docs` 查询不该改磁盘、不该产生提交。
 * 而且"升级"这件事一旦发生在读路径上，就再也没有"当前到底是哪种形态"的
 * 确定答案 —— 排查问题时你会失去唯一的对照组。
 *
 * 所以迁移是**显式的、可预演的、幂等的**。
 *
 * ## 默认 dry-run（禁止盲改）
 *
 * 不带 `--apply` 时**什么都不写**，只报告将要改哪些文件、每个文件长什么样。
 * 批量改写磁盘上的用户数据，必须先让人看见结果。
 *
 * ## 幂等
 *
 * 已经是三部分形态的文件（`parseShapedDoc` 认得出 `## 内容简介`）直接跳过。
 * 所以跑两遍、跑十遍，结果一样。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/migrate-docs-shape.mjs --root <文档根>            # 预演
 * node scripts/migrate-docs-shape.mjs --root <文档根> --apply    # 真写
 * node scripts/migrate-docs-shape.mjs --root <文档根> --json     # 机器可读
 * ```
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createDocRepo } from '../src/docs/git.js'
import { parseShapedDoc, renderShapedDoc } from '../src/docs/shape.js'
import { parseDocText } from '../src/docs/store.js'

/** 正文段的标题（与 `store.js` 的 `CONTENT_SECTION` 同义，这里独立声明避免耦合私有常量）。 */
const CONTENT_HEADING = '## 文件内容'

/**
 * 这个文件名该不该被当作"我们的文档"。
 *
 * 排除的东西各有原因：
 *
 * | 名字 | 为什么跳过 |
 * |---|---|
 * | `<id>.v<N>.md` | 版本快照，不是当前文档；单独迁移它没有意义 |
 * | `.agent.md` | 工作区指令，形态由它自己那套决定，且它**不是**文档集合成员 |
 * | `README.md` | 给用户看的说明 |
 * | 其它非 `.md` | 不是文档 |
 *
 * @param {string} name
 * @returns {boolean}
 */
function isCandidateName(name) {
  if (!name.endsWith('.md')) return false
  if (/\.v\d+\.md$/.test(name)) return false
  if (name.startsWith('.')) return false
  if (name === 'README.md') return false
  return true
}

/**
 * 把一份旧形态文档的文本转成三部分形态。
 *
 * @param {string} raw
 * @param {{ at: string }} options
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
function migrateText(raw, options) {
  const shaped = parseShapedDoc(raw)
  if (shaped !== undefined) return { ok: false, reason: 'already shaped' }

  const parsed = parseDocText(raw)
  const body = parsed.body
  // 没有 `doc_id` 的 .md 不是我们写出来的文档。硬转会把别人的笔记改成
  // 我们的格式 —— 那是越界，所以宁可报失败让人看。
  if (typeof parsed.meta.doc_id !== 'string' || parsed.meta.doc_id.length === 0) {
    return { ok: false, reason: 'no doc_id in frontmatter (not a level-memory document)' }
  }

  // 数值字段要**还原成数字**再写。`parseDocText` 把 frontmatter 一律读成字符串，
  // 直接写回去会变成 `version: "2"`（带引号）—— 读的时候 `Number()` 还能救，
  // 但那是靠调用方宽容；文件本身应该就是对的。
  /** @type {Record<string, string | number>} */
  const meta = { ...parsed.meta }
  for (const key of ['version']) {
    const value = Number(meta[key])
    if (Number.isFinite(value)) meta[key] = value
  }

  const text = renderShapedDoc({
    meta,
    summary: '',
    relations: [],
    history: [
      {
        index: 1,
        at: String(parsed.meta.created_at ?? parsed.meta.updated_at ?? options.at),
        op: 'migrate',
        note: '从旧形态迁移',
      },
    ],
    body: `${CONTENT_HEADING}\n\n${String(body).replace(/^\n+/, '')}`,
    metaComment: '',
    status: 'active',
  })
  return { ok: true, text }
}

/**
 * 主流程。
 *
 * @param {string[]} argv
 * @returns {number} 进程退出码（有 failed 时为 1）。
 */
export function main(argv) {
  /** @type {string | undefined} */
  let root
  let apply = false
  let json = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--root') {
      root = argv[index + 1]
      index += 1
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length)
    } else if (arg === '--apply') {
      apply = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        [
          '用法: node scripts/migrate-docs-shape.mjs --root <文档根> [--apply] [--json]',
          '',
          '  --root <path>  文档工作区根目录（含 <id>.md 的地方）',
          '  --apply        真正写入（默认只预演）',
          '  --json         输出机器可读的 JSON',
          '',
        ].join('\n'),
      )
      return 0
    }
  }

  if (root === undefined || root.length === 0) {
    process.stderr.write('缺少 --root <文档根>（用 --help 看用法）\n')
    return 2
  }
  if (!existsSync(root)) {
    process.stderr.write(`文档根不存在: ${root}\n`)
    return 2
  }

  const at = new Date().toISOString()
  /** @type {{ doc: string, action: string, reason?: string }[]} */
  const details = []
  let scanned = 0
  let migrated = 0
  let skipped = 0
  let failed = 0
  /** @type {string[]} */
  const written = []

  for (const name of readdirSync(root).sort()) {
    if (!isCandidateName(name)) continue
    const path = join(root, name)
    let stat
    try {
      stat = statSync(path)
      if (!stat.isFile()) continue
    } catch {
      continue
    }
    scanned += 1

    let raw
    try {
      raw = readFileSync(path, 'utf8')
    } catch (error) {
      failed += 1
      details.push({ doc: name, action: 'failed', reason: `read: ${error instanceof Error ? error.message : String(error)}` })
      continue
    }

    // 迁移时刻优先用文件自身的修改时间：它比"现在"更接近"这份内容是什么时候的"。
    const converted = migrateText(raw, { at: new Date(stat.mtimeMs).toISOString() })
    if (!converted.ok) {
      if (converted.reason === 'already shaped') {
        skipped += 1
        details.push({ doc: name, action: 'skipped', reason: 'already shaped' })
      } else {
        failed += 1
        details.push({ doc: name, action: 'failed', reason: converted.reason })
      }
      continue
    }

    if (!apply) {
      migrated += 1
      details.push({ doc: name, action: 'would-migrate' })
      continue
    }

    try {
      writeFileSync(path, converted.text, 'utf8')
      migrated += 1
      written.push(path)
      details.push({ doc: name, action: 'migrated' })
    } catch (error) {
      failed += 1
      details.push({ doc: name, action: 'failed', reason: `write: ${error instanceof Error ? error.message : String(error)}` })
    }
  }

  // ── 提交 ──
  //
  // 只在**真的写了**之后提交。dry-run 产生提交是荒谬的：那会让"我什么都没改"
  // 这句话在历史里出现一次变更。
  let commit
  if (apply && written.length > 0) {
    const repo = createDocRepo({ root })
    if (!repo.isRepo()) {
      const initialised = repo.init()
      if (!initialised.ok) commit = { committed: false, reason: initialised.reason ?? 'git init failed' }
    }
    if (commit === undefined) commit = repo.commit({ paths: written, message: 'doc: migrate to shaped form', at })
  }

  const report = {
    root,
    apply,
    scanned,
    migrated,
    skipped,
    failed,
    ...(commit === undefined ? {} : { commit }),
    details,
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(
      [
        `文档根: ${root}`,
        `模式: ${apply ? 'APPLY（真写）' : 'DRY-RUN（预演，不写任何文件）'}`,
        `扫描 ${scanned} / 迁移 ${migrated} / 跳过 ${skipped} / 失败 ${failed}`,
        ...(commit === undefined
          ? []
          : [`提交: ${commit.committed ? `已提交 ${commit.sha ?? '(sha 未知)'}` : `未提交（${commit.reason ?? '原因未知'}）`}`]),
        '',
        ...details.map((entry) => `  ${entry.action.padEnd(13)} ${entry.doc}${entry.reason === undefined ? '' : `  — ${entry.reason}`}`),
        '',
      ].join('\n'),
    )
  }

  return failed > 0 ? 1 : 0
}

// 直接被 `node scripts/...` 调用时执行；被测试 import 时不执行。
if (process.argv[1] !== undefined && process.argv[1].endsWith('migrate-docs-shape.mjs')) {
  process.exitCode = main(process.argv.slice(2))
}