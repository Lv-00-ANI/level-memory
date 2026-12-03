/**
 * 「修改中」标记的契约测试（设计 §8、§2.1）。
 *
 * ## 为什么这些判据值得逐条钉住
 *
 * 标记是并发写入的**唯一跨进程握手**，它有两处一旦写错就极难发现的失效：
 *
 * 1. `strip` 不幂等 / 多削字节 —— 正文静默变短，只表现为"锚点漂移"；
 * 2. 延长可以无限做 —— "超时→异常"的台阶永远到不了，崩溃写者永久占文件。
 *
 * 所以这里对这两条给出**性质级**的断言，而不只是样例断言。
 *
 * @module test/contract/marker.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { createMarkerStore } from '../../src/docs/marker.js'

/** 一个固定时钟，供大多数用例使用。 */
const FIXED_MS = Date.parse('2026-10-28T12:00:00.000Z')

/**
 * 造一个注入了固定时钟的存储。
 * @param {number} [ms]
 */
function makeStore(ms = FIXED_MS) {
  return createMarkerStore({ now: () => ms })
}

/** 带 frontmatter 的原始文件（无标记）。 */
const ORIGINAL_FILE = '---\ntitle: 文档标题\nkind: topic\n---\n正文第一行\n第二行\n'

/**
 * 把标记块插到 frontmatter 之后、正文之前。
 * @param {string} file
 * @param {string} markerText
 */
function insertAfterFrontmatter(file, markerText) {
  const closing = file.indexOf('\n---\n')
  const cut = closing + '\n---\n'.length
  return file.slice(0, cut) + markerText + file.slice(cut)
}

describe('begin：产出可落盘的标记与窗口', () => {
  test('返回 holder / at / deadline / text，且 deadline = at + ttlMs', () => {
    const store = makeStore()
    const result = store.begin({ holder: '文档整理服务（实例 `doc-1f3a`）', ttlMs: 15 * 60_000 })
    assert.equal(result.holder, '文档整理服务（实例 `doc-1f3a`）')
    assert.equal(result.at, '2026-10-28T12:00:00.000Z')
    assert.equal(result.deadline, '2026-10-28T12:15:00.000Z')
    assert.equal(Date.parse(result.deadline) - Date.parse(result.at), 15 * 60_000)
  })

  test('文本包含规范给定的三行（头 / 预计完成 / 若超时）', () => {
    const store = makeStore()
    const { text } = store.begin({ holder: 'H', ttlMs: 1000 })
    assert.match(text, /^> \*\*修改中\*\* —— 持有者：H$/m)
    assert.match(text, /^> 预计完成：2026-10-28T12:00:01\.000Z$/m)
    assert.ok(text.includes('> 若超时未结束，本文件将被标记为 `异常` 并由收尾服务接管。'))
  })

  test('时刻一律带 Z（ISO 8601）', () => {
    const store = makeStore()
    const { at, deadline } = store.begin({ holder: 'H', ttlMs: 1000 })
    assert.match(at, /Z$/)
    assert.match(deadline, /Z$/)
  })

  test('holder 为空或 ttlMs 非正 → 抛 TypeError（不产出半成品标记）', () => {
    const store = makeStore()
    assert.throws(() => store.begin({ holder: '', ttlMs: 1000 }), TypeError)
    assert.throws(() => store.begin({ holder: 'H', ttlMs: 0 }), TypeError)
    assert.throws(() => store.begin({ holder: 'H', ttlMs: -5 }), TypeError)
  })
})

describe('parse：从 strip 之前的完整文件取回信息', () => {
  test('parse∘begin 往返：holder / at / deadline 一致，extended=false', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const parsed = store.parse(begin.text)
    assert.ok(parsed)
    assert.equal(parsed.holder, 'H')
    assert.equal(parsed.at, begin.at)
    assert.equal(parsed.deadline, begin.deadline)
    assert.equal(parsed.extended, false)
    assert.equal(parsed.status, '修改中')
  })

  test('从带 frontmatter + 正文的完整文件里也能取回（标记紧跟 frontmatter）', () => {
    const store = makeStore()
    const begin = store.begin({ holder: '索引服务', ttlMs: 60_000 })
    const file = insertAfterFrontmatter(ORIGINAL_FILE, begin.text)
    const parsed = store.parse(file)
    assert.ok(parsed)
    assert.equal(parsed.holder, '索引服务')
    assert.equal(parsed.deadline, begin.deadline)
  })

  test('无标记 → undefined（正常状态，不抛错）', () => {
    const store = makeStore()
    assert.equal(store.parse(ORIGINAL_FILE), undefined)
    assert.equal(store.parse(''), undefined)
  })

  test('容忍不带 Z 的时刻，按 UTC 解释', () => {
    const store = makeStore()
    const file = [
      '---',
      'title: x',
      '---',
      '> **修改中** —— 持有者：H',
      '> 预计完成：2026-10-28T13:10:00',
      '> 若超时未结束，本文件将被标记为 `异常` 并由收尾服务接管。',
      '> 开始：2026-10-28T12:55:00',
      '正文',
    ].join('\n')
    const parsed = store.parse(file)
    assert.ok(parsed)
    assert.equal(parsed.deadline, '2026-10-28T13:10:00.000Z')
    assert.equal(parsed.at, '2026-10-28T12:55:00.000Z')
  })

  test('尊重显式时区偏移，不猜时区', () => {
    const store = makeStore()
    const file = [
      '> **修改中** —— 持有者：H',
      '> 预计完成：2026-10-28T21:10:00+08:00',
      '> 若超时未结束，本文件将被标记为 `异常` 并由收尾服务接管。',
    ].join('\n')
    const parsed = store.parse(file)
    assert.ok(parsed)
    // 21:10+08:00 == 13:10Z
    assert.equal(parsed.deadline, '2026-10-28T13:10:00.000Z')
  })

  test('半角冒号也能解析（人可能手改）', () => {
    const store = makeStore()
    const text = '> **修改中** —— 持有者: H\n> 预计完成: 2026-10-28T12:00:01Z\n'
    const parsed = store.parse(text)
    assert.ok(parsed)
    assert.equal(parsed.holder, 'H')
    assert.equal(parsed.deadline, '2026-10-28T12:00:01.000Z')
  })
})

describe('strip：幂等且只去标记块', () => {
  test('插回标记后再 strip，逐字节恢复原文', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const marked = insertAfterFrontmatter(ORIGINAL_FILE, begin.text)
    assert.notEqual(marked, ORIGINAL_FILE)
    assert.equal(store.strip(marked), ORIGINAL_FILE)
  })

  test('幂等：strip(strip(x)) === strip(x)', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const marked = insertAfterFrontmatter(ORIGINAL_FILE, begin.text)
    const once = store.strip(marked)
    const twice = store.strip(once)
    assert.equal(twice, once)
  })

  test('无标记时原样返回**同一个字符串**（不做任何规范化）', () => {
    const store = makeStore()
    const result = store.strip(ORIGINAL_FILE)
    assert.equal(result, ORIGINAL_FILE)
    assert.ok(Object.is(result, ORIGINAL_FILE))
  })

  test('不吃正文开头的引用块（标记只可能在头部）', () => {
    const store = makeStore()
    const file = '---\nk: v\n---\n> 这是正文里的一段引用\n引用续行\n'
    assert.equal(store.strip(file), file)
    assert.equal(store.parse(file), undefined)
  })

  test('保留 CRLF：只切掉标记字节，其余行尾不动', () => {
    const store = makeStore()
    const prefix = '---\r\ntitle: x\r\n---\r\n'
    const body = '正文\r\n第二行\r\n'
    const markerCrlf = store.begin({ holder: 'H', ttlMs: 60_000 }).text.replace(/\n/g, '\r\n')
    const marked = prefix + markerCrlf + body
    assert.equal(store.strip(marked), prefix + body)
  })

  test('没有 frontmatter 时，也能去掉开头的标记', () => {
    const store = makeStore()
    const marker = store.begin({ holder: 'H', ttlMs: 60_000 }).text
    assert.equal(store.strip(marker + '正文\n'), '正文\n')
  })

  test('异常形态的标记同样能被 strip 掉', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const abnormal = store.expire(begin)
    const marked = insertAfterFrontmatter(ORIGINAL_FILE, abnormal)
    assert.equal(store.strip(marked), ORIGINAL_FILE)
  })
})

describe('isStale：只用注入时钟', () => {
  test('未到截止时刻 → false', () => {
    const store = makeStore()
    const marker = store.begin({ holder: 'H', ttlMs: 60_000 })
    assert.equal(store.isStale(marker), false)
  })

  test('达到/超过截止时刻 → true（边界含等号）', () => {
    const store = makeStore()
    const marker = store.begin({ holder: 'H', ttlMs: 60_000 })
    assert.equal(store.isStale(marker, FIXED_MS + 59_999), false)
    assert.equal(store.isStale(marker, FIXED_MS + 60_000), true)
    assert.equal(store.isStale(marker, FIXED_MS + 60_001), true)
  })

  test('at 覆盖参数优先于注入时钟', () => {
    // 注入时钟停在 12:00，但用覆盖参数把它们推到未来，仍应按覆盖参数判。
    const store = makeStore()
    const marker = store.begin({ holder: 'H', ttlMs: 60_000 })
    assert.equal(store.isStale(marker, FIXED_MS + 120_000), true)
  })

  test('绝不读真实时钟：now()=epoch 时，即使真实时间早已过去也不 stale', () => {
    const store = makeStore(0)
    const marker = store.begin({ holder: 'H', ttlMs: 1000 }) // deadline = 1970-01-01T00:00:01Z
    assert.equal(store.isStale(marker), false)
  })
})

describe('extend：只允许延长一次', () => {
  test('第一次延长返回新文本，deadline 后移且 extended=true', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 }) // deadline 12:01
    const result = store.extend(begin, 5 * 60_000)
    assert.equal(typeof result, 'string')
    const parsed = store.parse(/** @type {string} */ (result))
    assert.ok(parsed)
    assert.equal(parsed.deadline, '2026-10-28T12:06:00.000Z')
    assert.equal(parsed.extended, true)
    assert.equal(parsed.holder, 'H')
  })

  test('新文本里出现「已延长一次」行', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const result = /** @type {string} */ (store.extend(begin, 60_000))
    assert.match(result, /^> 已延长一次$/m)
  })

  test('第二次延长返回 { ok: false, reason }，不静默成功', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const once = /** @type {string} */ (store.extend(begin, 60_000))
    const parsed = store.parse(once)
    assert.ok(parsed)
    const second = store.extend(parsed, 60_000)
    assert.equal(typeof second, 'object')
    const failure = /** @type {{ ok: false, reason: string }} */ (second)
    assert.equal(failure.ok, false)
    assert.equal(typeof failure.reason, 'string')
    assert.ok(failure.reason.length > 0)
  })

  test('延长后 parse 仍能取回同一持有者与 at（信息不丢）', () => {
    const store = makeStore()
    const begin = store.begin({ holder: '技能优化服务', ttlMs: 60_000 })
    const result = /** @type {string} */ (store.extend(begin, 60_000))
    const parsed = store.parse(result)
    assert.ok(parsed)
    assert.equal(parsed.holder, '技能优化服务')
    assert.equal(parsed.at, begin.at)
  })

  test('extraMs 非正 → 抛 TypeError', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    assert.throws(() => store.extend(begin, 0), TypeError)
    assert.throws(() => store.extend(begin, -1), TypeError)
  })
})

describe('expire：升级为异常（保留 holder 与原因）', () => {
  test('产出异常形态，parse 认出 status=异常', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const text = store.expire(begin)
    assert.match(text, /^> \*\*异常\*\* —— 持有者：H$/m)
    const parsed = store.parse(text)
    assert.ok(parsed)
    assert.equal(parsed.status, '异常')
    assert.equal(parsed.holder, 'H')
  })

  test('保留原因（默认写明超时，非空）', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const parsed = store.parse(store.expire(begin))
    assert.ok(parsed)
    assert.equal(typeof parsed.reason, 'string')
    assert.ok(/** @type {string} */ (parsed.reason).length > 0)
  })

  test('保留 deadline 与 at（能看出卡了多久）', () => {
    const store = makeStore()
    const begin = store.begin({ holder: 'H', ttlMs: 60_000 })
    const parsed = store.parse(store.expire(begin))
    assert.ok(parsed)
    assert.equal(parsed.deadline, begin.deadline)
    assert.equal(parsed.at, begin.at)
  })
})
