/**
 * 时间点检索（U-CAP-05）。
 *
 * ## 两个维度，用错会「技术正确、意思全错」
 *
 * | 选项 | 问的是 |
 * |---|---|
 * | `asOf` | 这条**事实**在那一刻为真吗 |
 * | `believedBy` | 我们那一刻**已经知道**它吗 |
 *
 * 只给 `asOf`：「2026-01 的构建方式是什么」—— 允许今天才知道的答案。
 * 加上 `believedBy`：「2026-01 时我们**以为**构建方式是什么」—— 只许当时的认知。
 *
 * ## 最要紧的一条：过滤必须在 SQL 层
 *
 * 后置过滤会让 top-k **欠返回**：前 k 条全被时间条件滤掉时，后面还有合规的
 * 却拿不到，而调用方会以为"只有这么多"。
 *
 * 所以下面专门有一条测试构造那个形状：让**排名最高的几条**全部落在时间窗
 * 之外，再看能不能拿到窗内的。后置过滤会返回 0 条，SQL 过滤返回 2 条。
 *
 * ## 「未声明」还是「永久有效」
 *
 * `valid_from` 为空 = 我们不知道它从什么时候开始为真 → **放行**（不知道不等于
 * 不满足）。`valid_until` 为空 = 真的没有终点 → 放行。两者被区别对待，
 * 因为前者是信息缺失，后者是事实本身的性质。
 *
 * @module test/contract/recall-as-of.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-asof-'))
  service = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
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
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 写一条带有效期的记忆。
 *
 * @param {string} body
 * @param {{ from?: string, until?: string }} window
 * @returns {string}
 */
function write(body, window = {}) {
  const result = service.write({
    body,
    kind: 'fact',
    scope: 'global',
    bypassGate: true,
    ...(window.from === undefined ? {} : { valid_from: window.from }),
    ...(window.until === undefined ? {} : { valid_until: window.until }),
  })
  return result.memory_id
}

/**
 * 检索。
 *
 * @param {string} query
 * @param {object} [extra]
 * @returns {string[]} memory_id 列表
 */
function recall(query, extra = {}) {
  const result = service.recall({
    query,
    scopes: [{ scope: 'global', scope_key: '' }],
    k: 8,
    ...extra,
  })
  return result.candidates.map((candidate) => candidate.memory_id)
}

describe('asOf：事实在那一刻为真', () => {
  test('窗口内的记忆能查到，窗口外的不返回', () => {
    const inside = write('构建工具用 pnpm', { from: '2026-01-01', until: '2026-12-31' })
    const before = write('构建工具用 npm', { from: '2020-01-01', until: '2020-12-31' })
    void before

    const hits = recall('构建工具')
    assert.ok(hits.includes(inside))

    const atMid = recall('构建工具', { asOf: '2026-06-01' })
    assert.ok(atMid.includes(inside), 'inside the window must match')

    const atPast = recall('构建工具', { asOf: '2021-06-01' })
    assert.equal(atPast.includes(inside), false, 'outside the window must not match')
  })

  test('valid_until 为空 = 真的没有终点', () => {
    const forever = write('长期有效的约定', { from: '2020-01-01' })
    assert.ok(recall('长期有效的约定', { asOf: '2030-01-01' }).includes(forever))
  })

  test('valid_from 为空 = 我们不知道起点 → **放行**', () => {
    // 这是刻意的取舍：不知道不等于不满足。若排除，绝大多数老记忆会永远
    // 被时间查询挡住，用户会以为"那时候没有这件事"。
    const unknown = write('没声明起点的记忆')
    assert.ok(recall('没声明起点', { asOf: '2020-01-01' }).includes(unknown))
  })

  test('边界是闭区间（valid_until 当天仍然为真）', () => {
    const id = write('到期当天', { from: '2026-01-01', until: '2026-06-30' })
    assert.ok(recall('到期当天', { asOf: '2026-06-30' }).includes(id), 'the last day is still valid')
    assert.equal(recall('到期当天', { asOf: '2026-07-01' }).includes(id), false)
  })
})

describe('believedBy：我们那一刻已经知道', () => {
  test('今天才记下的事实，不能出现在"过去我们知道什么"里', () => {
    const id = write('2020 年的事实，今天才记下来', { from: '2020-03-15' })

    // 只问"当时什么是真的" → 能查到。
    assert.ok(recall('今天才记下来', { asOf: '2021-01-01' }).includes(id))

    // 问"当时我们以为什么是真的" → 那时我们根本还不知道。
    assert.equal(
      recall('今天才记下来', { asOf: '2021-01-01', believedBy: '2021-01-01' }).includes(id),
      false,
      'we could not have believed it before we learned it',
    )

    // 现在问 → 知道了。
    assert.ok(recall('今天才记下来', { believedBy: '2027-01-01' }).includes(id))
  })
})

describe('**过滤必须在 SQL 层**（否则 top-k 欠返回）', () => {
  test('排名最高的几条都在窗外时，窗内的仍拿得到', () => {
    // 造 5 条同样包含关键词的记忆，其中 3 条时间窗在很久以前。
    // 词面距离几乎一样，所以"谁排前面"由 SQLite 的排序决定 —— 但无论
    // 怎么排，窗内的 2 条都必须能拿到。
    for (let index = 0; index < 3; index += 1) {
      write(`构建工具的选择旧记录第${index}号`, { from: '2018-01-01', until: '2019-12-31' })
    }
    const fresh = []
    for (let index = 0; index < 2; index += 1) {
      fresh.push(write(`构建工具的选择新记录第${index}号`, { from: '2026-01-01', until: '2026-12-31' }))
    }

    // k 很小（2），只够装窗内的两条。后置过滤会先取前 2 条（可能是旧的）
    // 再滤掉，于是返回 0 条；SQL 过滤先缩集合，返回 2 条。
    const hits = recall('构建工具的选择记录', { asOf: '2026-06-01', k: 2 })
    assert.equal(
      hits.length,
      2,
      `expected both in-window memories with k=2, got ${hits.length}: ${JSON.stringify(hits)}`,
    )
    assert.deepEqual([...hits].sort(), [...fresh].sort())
  })

  test('fca 通道也遵守时间过滤（不是只有词面通道）', () => {
    // 用 facets 让 fca 通道能命中。
    const stale = service.write({
      body: '分类记忆：旧的时间窗',
      kind: 'fact',
      facets: ['domain:build'],
      scope: 'global',
      bypassGate: true,
      valid_from: '2018-01-01',
      valid_until: '2019-12-31',
    })
    const fresh = service.write({
      body: '分类记忆：新的时间窗',
      kind: 'fact',
      facets: ['domain:build'],
      scope: 'global',
      bypassGate: true,
      valid_from: '2026-01-01',
    })

    const hits = recall('分类记忆', { asOf: '2026-06-01' })
    assert.ok(hits.includes(fresh.memory_id), 'the fresh one must be reachable')
    assert.equal(hits.includes(stale.memory_id), false, 'the stale one must be filtered')
  })
})

describe('输入校验', () => {
  test('形状不对的 asOf 当场抛，而不是静默不过滤', () => {
    write('随便一条记忆用来占位')
    for (const bad of ['2026/06/01', 'yesterday', '2026-13-45x']) {
      assert.throws(
        () => recall('记忆', { asOf: bad }),
        /must look like/,
        `should reject asOf=${bad}`,
      )
    }
  })

  test('不给时间参数时行为完全不变（默认关闭）', () => {
    const id = write('默认行为不变')
    assert.ok(recall('默认行为不变').includes(id))
  })
})
