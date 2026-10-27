/**
 * 每轮摘要测试。
 *
 * 重点钉住：
 * 1. **双写**：记忆（可检索）+ 时间线文档（有顺序）；
 * 2. **没有模型时不写空摘要**——那会在时间线里留一堆"无内容"；
 * 3. 一个摘要一个片段（用户明确要求）；
 * 4. 模型判断"无内容"时不落库。
 *
 * @module test/contract/digest.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import {
  DIGEST_FACET,
  DIGEST_MAX_TOKENS,
  TIMELINE_TITLE,
  buildDigestPrompt,
  parseDigest,
  renderTimelineEntry,
  summarizeTurn,
} from '../../src/digest/summary.js'

// ══════════════════════════════════════════════════════════════════
// 提示词
// ══════════════════════════════════════════════════════════════════

describe('buildDigestPrompt：摘要要保留什么', () => {
  const prompt = buildDigestPrompt({ turn: 3, user: '构建挂了怎么办', assistant: '我看了日志，是 lockfile 冲突' })

  test('包含轮次与双方发言', () => {
    assert.ok(prompt.includes('第 3 轮'))
    assert.ok(prompt.includes('构建挂了怎么办'))
    assert.ok(prompt.includes('lockfile 冲突'))
  })

  test('明确要求保留具体值', () => {
    assert.match(prompt, /保留具体值/)
  })

  test('明确要求标明未完成', () => {
    assert.match(prompt, /未完成/)
  })

  test('禁止寒暄与元叙述', () => {
    assert.match(prompt, /不要写寒暄和元叙述/)
  })

  test('规定纯文本输出', () => {
    assert.match(prompt, /纯文本/)
  })

  test('长助手发言被截断（避免提示词爆掉）', () => {
    const long = buildDigestPrompt({ turn: 1, user: 'x', assistant: 'a'.repeat(10_000) })
    assert.ok(long.includes('后略'))
    assert.ok(long.length < 6000)
  })
})

// ══════════════════════════════════════════════════════════════════
// 解析
// ══════════════════════════════════════════════════════════════════

describe('parseDigest：容错但不容忍', () => {
  test('纯文本直接采用', () => {
    assert.equal(parseDigest('修复了 lockfile 冲突').summary, '修复了 lockfile 冲突')
  })

  test('去掉 markdown 围栏', () => {
    assert.equal(parseDigest('```\n摘要内容\n```').summary, '摘要内容')
  })

  test('去掉"摘要："前缀', () => {
    assert.equal(parseDigest('摘要：构建改用 pnpm').summary, '构建改用 pnpm')
  })

  test('"无"表示这一轮没内容', () => {
    assert.deepEqual(parseDigest('无'), { summary: '', skipped: true })
  })

  test('空前缀被去掉后变空也算跳过', () => {
    assert.deepEqual(parseDigest('摘要：'), { summary: '', skipped: true })
  })

  test('空输出报错', () => {
    assert.throws(() => parseDigest(''), /empty digest/)
  })

  test('超长摘要被截断并标记', () => {
    const huge = '很长的内容。'.repeat(500)
    const result = parseDigest(huge)
    assert.ok(result.summary.includes('已截断'))
    assert.ok(result.summary.length < huge.length)
  })
})

describe('renderTimelineEntry：一个摘要一个片段', () => {
  test('含轮次与正文', () => {
    const entry = renderTimelineEntry({ turn: 2, summary: '构建改用 pnpm' })
    assert.ok(entry.includes('**第 2 轮**'))
    assert.ok(entry.includes('构建改用 pnpm'))
  })

  test('含时间（有时）', () => {
    const entry = renderTimelineEntry({ turn: 2, summary: 'x', when: '2026-10-27T00:00:00Z' })
    assert.ok(entry.includes('2026-10-27'))
  })
})

// ══════════════════════════════════════════════════════════════════
// summarizeTurn（纯函数层）
// ══════════════════════════════════════════════════════════════════

describe('summarizeTurn：没有模型是能力缺失，不是错误', () => {
  test('不传 complete 时返回 skipped', async () => {
    const result = await summarizeTurn({ turn: 1, user: 'a', assistant: 'b' })
    assert.equal(result.skipped, true)
    assert.equal(result.degraded, 'no-model')
    assert.equal(result.summary, '')
  })

  test('空轮次不做模型调用', async () => {
    let called = false
    const result = await summarizeTurn({
      turn: 1,
      user: '  ',
      assistant: '',
      complete: async () => {
        called = true
        return 'x'
      },
    })
    assert.equal(called, false, 'an empty turn must not cost a model call')
    assert.equal(result.degraded, 'empty-turn')
  })

  test('模型报错时记降级', async () => {
    const result = await summarizeTurn({
      turn: 1,
      user: 'a',
      assistant: 'b',
      complete: async () => {
        throw new Error('timeout')
      },
    })
    assert.equal(result.skipped, true)
    assert.match(String(result.degraded), /digest-failed/)
  })

  test('模型说"无"时记 model-found-nothing', async () => {
    const result = await summarizeTurn({ turn: 1, user: 'a', assistant: 'b', complete: async () => '无' })
    assert.equal(result.skipped, true)
    assert.equal(result.degraded, 'model-found-nothing')
  })
})

// ══════════════════════════════════════════════════════════════════
// 双写（端到端）
// ══════════════════════════════════════════════════════════════════

describe('双写：记忆 + 时间线文档', () => {
  /** @type {string} */
  let home
  /** @type {MemoryService} */
  let service

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mc-digest-'))
    service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    service.open()
  })

  afterEach(() => {
    service.close()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  /** 一个返回固定摘要的模型。 */
  const model = (text) => async () => text

  test('摘要同时落到记忆与时间线', async () => {
    const result = await service.summarizeTurn({
      turn: 1,
      user: '构建挂了',
      assistant: '是 lockfile 冲突，已修',
      complete: model('修复了 lockfile 冲突使构建恢复。'),
    })

    assert.equal(result.skipped, false)
    assert.ok(result.memory_id !== undefined)
    assert.ok(result.doc_id !== undefined)

    // ① 记忆里能查到。
    const recalled = service.recall({ query: 'lockfile 冲突', k: 5 })
    assert.ok(recalled.candidates.length > 0)
    assert.ok(recalled.candidates.some((candidate) => candidate.memory_id === result.memory_id))

    // ② 时间线里有。
    const digests = service.recentDigests()
    assert.equal(digests.length, 1)
    assert.equal(digests[0].turn, 1)
    assert.ok(digests[0].summary.includes('lockfile'))
  })

  test('时间线文档自动创建，且只有一个', async () => {
    const model0 = model('第一次摘要。')
    await service.summarizeTurn({ turn: 1, user: 'a', assistant: 'b', complete: model0 })
    await service.summarizeTurn({ turn: 2, user: 'c', assistant: 'd', complete: model0 })

    const timelines = service.listDocs().filter((doc) => doc.title === TIMELINE_TITLE)
    assert.equal(timelines.length, 1, 'the timeline document must not be recreated per turn')
  })

  test('多条摘要按时间升序返回', async () => {
    for (const turn of [1, 2, 3]) {
      await service.summarizeTurn({ turn, user: `u${turn}`, assistant: `a${turn}`, complete: model(`第 ${turn} 轮摘要。`) })
    }
    const digests = service.recentDigests()
    assert.deepEqual(digests.map((entry) => entry.turn), [1, 2, 3])
  })

  test('recentDigests 的 limit 取最新的若干条', async () => {
    for (const turn of [1, 2, 3, 4]) {
      await service.summarizeTurn({ turn, user: `u${turn}`, assistant: `a${turn}`, complete: model(`第 ${turn} 轮摘要。`) })
    }
    const digests = service.recentDigests({ limit: 2 })
    assert.deepEqual(digests.map((entry) => entry.turn), [3, 4], 'limit must keep the most recent ones')
  })

  test('**没有模型时不写任何东西**', async () => {
    const result = await service.summarizeTurn({ turn: 1, user: 'a', assistant: 'b' })
    assert.equal(result.skipped, true)
    assert.equal(service.recentDigests().length, 0, 'no model must not create empty timeline entries')
    assert.equal(service.listDocs().length, 0, 'no model must not create the timeline document')
  })

  test('模型判断"无内容"时也不写', async () => {
    const result = await service.summarizeTurn({ turn: 1, user: '嗯', assistant: 'OK', complete: model('无') })
    assert.equal(result.skipped, true)
    assert.equal(service.recentDigests().length, 0)
  })

  test('摘要记忆带 ns:digest 标记', async () => {
    const result = await service.summarizeTurn({ turn: 1, user: 'a', assistant: 'b', complete: model('一条摘要。') })
    const record = service.get(String(result.memory_id))
    assert.ok(record?.facets?.includes(DIGEST_FACET))
    assert.equal(record?.kind, 'task_state')
  })

  test('摘要记忆关联到时间线文档', async () => {
    const result = await service.summarizeTurn({ turn: 1, user: 'a', assistant: 'b', complete: model('一条摘要。') })
    const source = service.resolveSource(String(result.memory_id))
    assert.ok(source !== undefined, 'a digest memory must be linkable to its timeline entry')
    assert.equal(source?.doc_id, result.doc_id)
  })

  test('每次摘要让时间线版本 +1', async () => {
    const first = await service.summarizeTurn({ turn: 1, user: 'a', assistant: 'b', complete: model('一。') })
    const second = await service.summarizeTurn({ turn: 2, user: 'c', assistant: 'd', complete: model('二。') })
    assert.ok(Number(second.version) > Number(first.version))
  })

  test('摘要长度受上限约束', () => {
    assert.ok(DIGEST_MAX_TOKENS > 0 && DIGEST_MAX_TOKENS <= 300)
  })
})
