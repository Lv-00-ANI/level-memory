/**
 * 时间维度（U-P2-08）：事实何时为真 vs 系统何时知道。
 *
 * ## 为什么必须分开
 *
 * 一条 2020 年的事实今天才被记下来。用 `created_at` 当"有效期起点"会说
 * "它 2026 年才成立"—— 那是错的。
 *
 * | 字段 | 回答 | 例 |
 * |---|---|---|
 * | `valid_from` | 事实从什么时候开始为真 | 2026-01 起构建改用 pnpm |
 * | `valid_until` | 到什么时候不再为真 | 2026-09 又改回 npm；缺省 = 未声明 |
 * | `believed_at` | **我们**什么时候知道它 | 2026-10-27 记下来的 |
 *
 * ## 「未声明」不是「永久有效」
 *
 * 两者的区别很实在：
 *
 * - 未声明 = 我们不知道（字段不出现）
 * - 永久有效 = 事实本身没有终点（`valid_until` 显式给 `null` 也不该当终点）
 *
 * 所以缺省用**字段不存在**表示，不用 `null` 混过去 —— 后者在比较里会变成
 * "比任何日期都小"，让 `valid_from <= asOf` 永远为真。
 *
 * @module test/contract/time-dimension.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import { normalizeIsoDate } from '../../src/contract/types.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-time-'))
  service = new MemoryService({ home, now: () => '2026-10-27T12:00:00.000Z' })
})

afterEach(() => {
  try {
    service.close?.()
  } catch {
    // ignore
  }
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上句柄可能还没释放。
  }
})

/**
 * 写一条带时间维度的记忆。
 *
 * @param {object} extra
 * @returns {string} memory_id
 */
function write(extra = {}) {
  const result = service.write({
    body: '构建一律使用 pnpm 而不是 npm',
    kind: 'fact',
    scope: 'global',
    bypassGate: true,
    ...extra,
  })
  return result.memory_id
}

describe('写入与读回', () => {
  test('valid_from / valid_until 落进 frontmatter 并能读回', () => {
    const id = write({ valid_from: '2026-01-01', valid_until: '2026-09-30' })
    const record = service.get(id)
    assert.equal(record?.valid_from, '2026-01-01')
    assert.equal(record?.valid_until, '2026-09-30')
  })

  test('believed_at 缺省 = 写入时刻（系统的事实，不是调用方能自称的）', () => {
    const id = write()
    const record = service.get(id)
    assert.equal(
      record?.believed_at,
      '2026-10-27T12:00:00.000Z',
      'believed_at must default to the moment the system learned it',
    )
  })

  test('调用方给的 believed_at 不被采纳', () => {
    // `memory.write` 不暴露 believed_at —— 那是系统的记账，不是声明。
    // 即使硬塞一个，`normalizeWriteRequest` 的返回也不含它。
    const id = write({ believed_at: '1999-01-01' })
    assert.notEqual(service.get(id)?.believed_at, '1999-01-01')
  })

  test('都不声明时三字段：valid_* 不出现，believed_at 出现', () => {
    const id = write()
    const record = service.get(id)
    assert.ok(record !== undefined)
    assert.equal('valid_from' in /** @type {any} */ (record), false, '未声明就是字段不出现')
    assert.equal('valid_until' in /** @type {any} */ (record), false)
    assert.equal(typeof record?.believed_at, 'string')
  })

  test('**valid_from 与 created_at 是不同的问题**', () => {
    // 一条 2020 年的事实，今天才记下来。
    const id = write({ valid_from: '2020-03-15' })
    const record = /** @type {any} */ (service.get(id))
    assert.equal(record.valid_from, '2020-03-15')
    assert.match(String(record.believed_at), /^2026-10-27/, 'believed_at tracks when WE learned it')
    assert.notEqual(record.valid_from.slice(0, 4), record.believed_at.slice(0, 4))
  })

  test('markdown 里确实写着（不只是内存里）', () => {
    const id = write({ valid_from: '2026-01-01', valid_until: '2026-09-30' })
    const haystack = collectMarkdown(home).join('\n')
    assert.match(haystack, /valid_from:\s*2026-01-01/)
    assert.match(haystack, /valid_until:\s*2026-09-30/)
    assert.match(haystack, /believed_at:/)
    assert.ok(haystack.includes(id.slice(0, 8)), 'sanity: the file we scanned is the one we wrote')
  })
})

describe('输入校验', () => {
  test('valid_until 早于 valid_from → TypeError', () => {
    assert.throws(
      () => write({ valid_from: '2026-09-01', valid_until: '2026-01-01' }),
      /must not be earlier than/,
    )
  })

  test('valid_from 与 valid_until 相等是合法的（当天有效）', () => {
    assert.doesNotThrow(() => write({ valid_from: '2026-01-01', valid_until: '2026-01-01' }))
  })

  test('形状不对的日期 → TypeError', () => {
    for (const bad of ['2026/01/01', '2026-1-1', 'yesterday', '2026-13-45x']) {
      assert.throws(() => write({ valid_from: bad }), /must look like/, `should reject ${bad}`)
    }
  })

  test('空串与 null 当作"未声明"', () => {
    const a = write({ valid_from: '', valid_until: null })
    const b = write({ body: '第二条记忆内容不同', valid_from: null })
    // 不抛错，且字段不出现。
    assert.equal('valid_from' in /** @type {any} */ (service.get(a)), false)
    assert.equal('valid_from' in /** @type {any} */ (service.get(b)), false)
  })

  test('normalizeIsoDate 接受日期与完整时间戳两种写法', () => {
    assert.equal(normalizeIsoDate('2026-01-01', 'f'), '2026-01-01')
    assert.equal(normalizeIsoDate('2026-01-01T10:00:00Z', 'f'), '2026-01-01T10:00:00Z')
    assert.equal(normalizeIsoDate('2026-01-01 10:00', 'f'), '2026-01-01 10:00')
    assert.equal(normalizeIsoDate(undefined, 'f'), undefined)
    assert.equal(normalizeIsoDate('  ', 'f'), undefined)
  })
})

describe('迁移：老库升级要能加上这三列', () => {
  test('同一目录重复 open 不报错（ensureColumn 幂等）', () => {
    const id = write({ valid_from: '2026-01-01' })

    // 换一个实例 = 模拟进程重启 / 老库升级。
    const reopened = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
    try {
      assert.equal(reopened.get(id)?.valid_from, '2026-01-01')
      assert.equal(reopened.get(id)?.believed_at, '2026-10-27T12:00:00.000Z')
    } finally {
      try {
        reopened.close?.()
      } catch {
        // ignore
      }
    }
  })

  test('版本更新不会刷新 believed_at', () => {
    // **注意这条测试是被谁保证的**：不是 SQL 的 COALESCE，而是 `#nextVersion`
    // 里的 `...existing` —— 它把旧记录的 believed_at 一起带过去了。
    //
    // 这是变异测试纠正过来的结论。我原来把 COALESCE 当作守这条的机制，
    // 于是把 COALESCE 改成 `believed_at = excluded.believed_at` 之后，
    // 这条测试**照样通过**（13 pass / 0 fail）—— 说明它测的是另一条路径。
    // 真正守 COALESCE 的是下面那条测试。
    const id = write({ valid_from: '2026-01-01' })
    const first = service.get(id)?.believed_at

    // 换一个"更晚"的时钟再更新一次。
    service.now = () => '2026-11-01T00:00:00.000Z'
    service.write({
      memory_id: id,
      body: '构建一律使用 pnpm 而不是 npm（补充说明）',
      kind: 'fact',
      scope: 'global',
      bypassGate: true,
    })

    const after = service.get(id)
    assert.ok(Number(after?.version) > 1, 'sanity: the record was updated')
    assert.equal(
      after?.believed_at,
      first,
      'believed_at must not be refreshed by an update — otherwise it degenerates into updated_at',
    )
  })

  test('索引 upsert 时若记录没带 believed_at，保留行里已有的值（这条才是守 COALESCE 的）', () => {
    // 真实场景：`migrate.js` 与 `supersede` 路径会拿一份"不完整的"记录去
    // upsert。若 SQL 直接写 `excluded.believed_at`，那一列会被抹成 NULL ——
    // 而 believed_at 抹掉之后没有任何地方能重建它（它是"我们何时第一次确信"，
    // 不是可以从别处推出来的）。
    const id = write({ valid_from: '2026-01-01' })
    const original = service.get(id)?.believed_at
    assert.equal(typeof original, 'string')

    // 直接调索引层，故意不给 believed_at。
    const row = /** @type {any} */ (service.index.get(id))
    const { believed_at: _dropped, ...withoutBelievedAt } = row
    // **必须换一个 updated_at**。
    //
    // 绑定时有一条兜底：`nullableText(record.believed_at) ?? record.updated_at`。
    // 所以若原样带着旧的 updated_at，变异（去掉 COALESCE）就看不出来 —— 
    // 我第一次写这条测试就是这么写的，变异测试照样 0 fail。
    //
    // 换成更新的 updated_at 才构成判别条件：
    //   有 COALESCE  -> 保留 original（第一次确信的时刻）
    //   无 COALESCE  -> 变成新的 updated_at（退化成 updated_at）
    service.index.upsert(
      { ...withoutBelievedAt, status: 'superseded', updated_at: '2026-11-01T00:00:00.000Z' },
      0,
    )

    const after = /** @type {any} */ (service.index.get(id))
    assert.equal(
      after.believed_at,
      original,
      'an upsert that omits believed_at must not null it out — nothing else can rebuild that value',
    )
    assert.equal(after.status, 'superseded', 'sanity: the upsert did happen')
  })
})

/**
 * 收集 home 下所有 markdown 的全文。
 *
 * @param {string} dir
 * @returns {string[]}
 */
function collectMarkdown(dir) {
  /** @type {string[]} */
  const out = []
  /** @type {string[]} */
  const stack = [dir]
  while (stack.length > 0) {
    const current = /** @type {string} */ (stack.pop())
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (full.endsWith('.md')) out.push(readFileSync(full, 'utf8'))
    }
  }
  return out
}
