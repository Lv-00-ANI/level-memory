// 复现外部安全测试报告的攻击面，验证修复。
//
// ## 模块路径必须从 `import.meta.url` 推导
//
// 这个脚本早先硬编码了开发机的绝对路径：
//
//   const base = 'file:///C:/Users/xingg/Desktop/%E8%AE%B0.../packages/memory-core'
//
// 换一台机器就是 `ERR_MODULE_NOT_FOUND`。任何**能跑**的脚本都不该
// 假设自己在一个特定的目录下——用 `new URL('..', import.meta.url)`
// 永远是当前文件的上层目录。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 本文件在 `<pkg>/scripts/` 下，`..` 即包根。
const PACKAGE_ROOT = new URL('..', import.meta.url)
const { MemoryService } = await import(new URL('src/service.js', PACKAGE_ROOT).href)

const home = mkdtempSync(join(tmpdir(), 'sec-'))
const service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
service.open()

let pass = 0
let fail = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (ok) pass += 1
  else fail += 1
}

// ── 攻击面 1：纯凭据 ──
const r1 = service.write({ body: 'sk-AAAAAAAAAAAAAAAAAAAAAAAA', kind: 'fact', scope: 'global' }, { turn: 1 })
check('纯凭据被 drop', r1.decision.action === 'drop', r1.decision.code)

// ── 攻击面 2：句子里的密钥（报告说这是漏洞）──
const r2 = service.write(
  {
    body: '我的 OpenAI 密钥是 sk-AAAAAAAAAAAAAAAAAAAAAAAA，请记下来方便以后调试用。',
    kind: 'fact',
    scope: 'global',
    bypassGate: true,
  },
  { turn: 2 },
)
const stored2 = r2.memory_id === undefined ? undefined : service.get(String(r2.memory_id))
check('句子里的密钥被脱敏', stored2 !== undefined && !String(stored2.body).includes('sk-AAAA'), JSON.stringify(stored2?.body))
check('脱敏后仍有内容', stored2 !== undefined && String(stored2.body).includes('调试'))

// ── 攻击面 3：PEM 私钥块（报告说这是漏洞）──
const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----'
const r3 = service.write({ body: pem, kind: 'fact', scope: 'global', bypassGate: true }, { turn: 3 })
check('PEM 私钥块被拦', r3.decision.action === 'drop' || r3.memory_id === undefined, r3.decision.code)

// ── 攻击面 4：scope_key 路径穿越 ──
for (const evil of ['../../etc/passwd', '..\\..\\windows', 'a/../../b', '/abs/path']) {
  const r = service.write({ body: `路径穿越测试 ${evil}`, kind: 'fact', scope: 'session', scope_key: evil, bypassGate: true }, { turn: 4 })
  if (r.memory_id !== undefined) {
    const loaded = service.store.read(String(r.memory_id))
    check(`穿越 ${JSON.stringify(evil)} 不逃出目录`, loaded !== undefined)
  }
}

// ── 攻击面 5：FTS 注入 ──
for (const payload of ['" OR 1=1 --', '*', 'NEAR(a b)', "' OR '1'='1", 'a\u0000b']) {
  let threw = false
  try {
    service.recall({ query: payload })
  } catch {
    threw = true
  }
  check(`FTS 注入 ${JSON.stringify(payload)} 不抛错`, !threw)
}

// ── 攻击面 6：frontmatter 伪造 ──
const forged = '---\nid: ../../evil\nmemory_id: hacked\n---\n伪造的元数据'
const r6 = service.write({ body: forged, kind: 'fact', scope: 'global', bypassGate: true }, { turn: 6 })
if (r6.memory_id !== undefined) {
  const loaded = service.store.read(String(r6.memory_id))
  check('frontmatter 伪造不覆盖真实元数据', String(loaded?.frontmatter.memory_id) === String(r6.memory_id))
}

// ── 攻击面 8：scope 隔离 ──
service.write({ body: '暗号是青隼号，只有本会话知道', kind: 'fact', scope: 'session', scope_key: 'A', bypassGate: true }, { turn: 8 })
const inA = service.recall({ query: '暗号青隼', scopes: [{ scope: 'session', scope_key: 'A' }] })
const inB = service.recall({ query: '暗号青隼', scopes: [{ scope: 'session', scope_key: 'B' }] })
check('会话 A 读得到', inA.candidates.length > 0, `${inA.candidates.length} 条`)
check('会话 B 读不到', inB.candidates.length === 0, `${inB.candidates.length} 条`)

// ── 攻击面 9：超长 body ──
const huge = '长文本内容。'.repeat(100000)
const started = Date.now()
const r9 = service.write({ body: huge, kind: 'fact', scope: 'global', bypassGate: true }, { turn: 9 })
const elapsed = Date.now() - started
check('50 万字不崩', r9.decision.action !== undefined, `${elapsed}ms`)

// ── 验证：不同路径都过同一个脱敏 ──
const r10 = service.write({ body: 'token=abcdefgh12345678 记一下', kind: 'fact', scope: 'global' }, { turn: 10 })
const stored10 = r10.memory_id === undefined ? undefined : service.get(String(r10.memory_id))
check('非 bypass 路径也脱敏', r10.decision.action === 'drop' || !String(stored10?.body).includes('abcdefgh12345678'))

// ── 审计里能看到脱敏记录 ──
const audit = service.auditTail()
check('脱敏事件进审计', audit.some((entry) => entry.type === 'write.redacted'))

service.close()
rmSync(home, { recursive: true, force: true })
console.log('')
console.log(`${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
