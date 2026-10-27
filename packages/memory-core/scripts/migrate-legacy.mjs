// 在真实旧库上跑一次迁移（默认 dry-run，只报账不动盘）。
//
// 用法：
//   node scripts/migrate-legacy.mjs                    # dry-run（默认）
//   node scripts/migrate-legacy.mjs --apply            # 真正落盘
//   node scripts/migrate-legacy.mjs --db <path> --home <path>
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { MemoryService } from '../src/service.js'
import { migrateLegacyDatabase, reconcileMigration } from '../src/migrate.js'

/** 解析命令行参数（够用即可，不引依赖）。 */
function parseArgs(argv) {
  const out = { apply: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') out.apply = true
    else if (arg === '--db') out.db = argv[++i]
    else if (arg === '--home') out.home = argv[++i]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))

/** 默认路径：优先新目录，退回旧目录。 */
function defaultPaths() {
  const dshHome = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh')
  const legacyRoot = join(dshHome, 'storages', 'dsh-memory')
  const nextRoot = join(dshHome, 'storages', 'dsh-level-memory')
  return {
    db: join(legacyRoot, 'memory.db'),
    home: existsSync(nextRoot) ? nextRoot : nextRoot,
  }
}

const paths = defaultPaths()
const dbPath = args.db ?? paths.db
const home = args.home ?? paths.home

if (!existsSync(dbPath)) {
  console.error(`[migrate] legacy database not found: ${dbPath}`)
  console.error('[migrate] nothing to migrate (this is not an error)')
  process.exit(0)
}

console.log(`[migrate] legacy db : ${dbPath}`)
console.log(`[migrate] target home: ${home}`)
console.log(`[migrate] mode       : ${args.apply ? 'APPLY (writes)' : 'DRY-RUN (no writes)'}`)

const service = new MemoryService({ home })
service.open()

try {
  const report = migrateLegacyDatabase({
    dbPath,
    service,
    dryRun: !args.apply,
  })

  console.log('')
  console.log(`源库条数      : ${report.source.total}  (schema ${report.source.schema_version ?? '未知'})`)
  console.log(`迁移          : ${report.migrated}`)
  console.log(`跳过(已存在)  : ${report.skipped}`)
  console.log(`失败          : ${report.failed.length}`)
  console.log(`按状态        : ${JSON.stringify(report.by_status)}`)
  console.log(`按 kind       : ${JSON.stringify(report.by_kind)}`)

  if (report.failed.length > 0) {
    console.log('')
    console.log('失败明细:')
    for (const item of report.failed.slice(0, 20)) console.log(`  - ${item.id}: ${item.message}`)
  }

  if (report.ids.length > 0) {
    console.log('')
    console.log('映射样例（旧 → 新）:')
    for (const entry of report.ids.slice(0, 5)) {
      console.log(`  ${entry.addr || entry.legacy} → ${entry.memory_id}`)
    }
  }

  const check = reconcileMigration(report)
  console.log('')
  console.log(`对账: ${check.ok ? 'OK' : 'FAILED'} — ${check.detail}`)

  if (args.apply) {
    // 落盘后重建一次索引，确认"只靠 markdown 能恢复"这条在真实迁移上也成立。
    const rebuilt = service.rebuild()
    console.log(`重建索引: ${rebuilt.rebuilt} 条（扫描 ${rebuilt.scanned}）`)
    console.log(`索引统计: ${JSON.stringify(service.index.stats())}`)
  } else {
    console.log('')
    console.log('这是 dry-run，没有写入任何东西。确认无误后加 --apply 再跑一次。')
  }

  process.exit(check.ok ? 0 : 1)
} finally {
  service.close()
}
