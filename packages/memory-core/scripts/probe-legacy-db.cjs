// 只读探测旧库：表结构、行数、样例行。
// 刻意用 readonly 打开，且不触发 checkpoint —— 源库一个字节都不写。
const { DatabaseSync } = require('node:sqlite')

const dbPath = process.argv[2]
if (!dbPath) {
  console.error('usage: node probe-legacy-db.cjs <path-to-memory.db>')
  process.exit(1)
}

const db = new DatabaseSync(dbPath, { readOnly: true })

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
console.log('表:', tables.map((t) => t.name).join(', '))

for (const { name } of tables) {
  try {
    const count = db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()
    console.log(`  ${name}: ${count.n} 行`)
  } catch (error) {
    console.log(`  ${name}: 无法计数 (${error.message})`)
  }
}

// 关键表的 schema
for (const name of ['memories', 'memory_candidates', 'meta']) {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name)
    if (row) console.log(`\n--- ${name} schema ---\n${row.sql}`)
  } catch {
    // ignore
  }
}

// 样例数据（最多 3 条）
try {
  const rows = db.prepare('SELECT * FROM memories LIMIT 3').all()
  console.log('\n--- memories 样例 ---')
  for (const row of rows) {
    const shown = {}
    for (const [key, value] of Object.entries(row)) {
      shown[key] = typeof value === 'string' && value.length > 80 ? `${value.slice(0, 80)}…` : value
    }
    console.log(JSON.stringify(shown, null, 2))
  }
} catch (error) {
  console.log('读取 memories 失败:', error.message)
}

db.close()
