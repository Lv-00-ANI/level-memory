/**
 * 每轮摘要与时间线 —— 服务契约测试。
 *
 * 判据直接对应任务里的五条硬性语义：
 * 1. 提示词**自包含**（身份 + 唯一任务 + 输入 + 输出形状 + 做不到的输出形式）；
 * 2. "做不到"是**合法输出**，解析要识别它而**不得**当成解析错误或硬编摘要；
 * 3. `deterministicSummary` **不读时钟、不用随机数、不编造**；
 * 4. `summarizeTurn` 的**降级链**：模型失败一律回退确定性，绝不因模型失败而失败；
 * 5. `renderTimelineEntry` **一个摘要一个片段**（不得出现空行分段）。
 *
 * @module test/contract/summary-service.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DETERMINISTIC_MAX_BULLETS,
  HEADLINE_CHARS,
  buildSummaryPrompt,
  deterministicSummary,
  parseSummaryOutput,
  renderTimelineEntry,
  summarizeTurn,
} from '../../src/services/summary.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(HERE, '..', '..', 'src', 'services', 'summary.js'), 'utf8')

const SAMPLE = '用户问构建为什么挂了。助手查日志发现 lockfile 冲突，把 pnpm-lock.yaml 重新生成后恢复。还没验证 CI。'

// ══════════════════════════════════════════════════════════════════
// 判据 1：提示词自包含（§4.2 / §13）
// ══════════════════════════════════════════════════════════════════

describe('buildSummaryPrompt：一次说全，不得先问再补', () => {
  const prompt = buildSummaryPrompt({
    turn: 3,
    transcript: SAMPLE,
    previousHeadlines: ['第 1 轮修了依赖', '第 2 轮补了测试'],
  })

  test('含身份：这是每轮摘要服务', () => {
    assert.match(prompt, /每轮摘要/u)
  })

  test('含本次唯一任务', () => {
    assert.match(prompt, /本次唯一任务/u)
    assert.match(prompt, /一句话摘要/u)
  })

  test('含输入：轮次与转录原文都在提示词里', () => {
    assert.ok(prompt.includes('第 3 轮'))
    assert.ok(prompt.includes('lockfile 冲突'))
  })

  test('含输入：历史 headline 被带入供去重', () => {
    assert.ok(prompt.includes('第 1 轮修了依赖'))
    assert.ok(prompt.includes('第 2 轮补了测试'))
  })

  test('含输出形状：headline / bullets / JSON', () => {
    assert.match(prompt, /headline/u)
    assert.match(prompt, /bullets/u)
    assert.match(prompt, /JSON/u)
  })

  test('含"无法完成"的合法输出形式', () => {
    assert.match(prompt, /无法完成/u)
    assert.match(prompt, /cannotSummarize/u)
    assert.match(prompt, /合法结果/u)
  })

  test('显式声明没有共享上下文、不会再有补充问答（反"先问再补"）', () => {
    assert.match(prompt, /共享上下文/u)
    assert.match(prompt, /不会再有补充问答/u)
  })

  test('长转录被截断，提示词不爆掉', () => {
    const long = buildSummaryPrompt({ turn: 1, transcript: '字'.repeat(50_000) })
    assert.ok(long.includes('后略'))
    assert.ok(long.length < 50_000)
  })

  test('空历史显示为"（无）"，空转录显示为"（空）"', () => {
    const minimal = buildSummaryPrompt({ turn: 1, transcript: '' })
    assert.ok(minimal.includes('（无）'))
    assert.ok(minimal.includes('（空）'))
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 2："做不到"是合法输出
// ══════════════════════════════════════════════════════════════════

describe('parseSummaryOutput：正常输出', () => {
  test('标准 JSON → ok，headline/bullets 就位', () => {
    const result = parseSummaryOutput('{"headline":"修了 lockfile 冲突","bullets":["重建 pnpm-lock","CI 未验证"]}')
    assert.deepEqual(result, { ok: true, headline: '修了 lockfile 冲突', bullets: ['重建 pnpm-lock', 'CI 未验证'] })
  })

  test('带 markdown 围栏也能解析', () => {
    const result = parseSummaryOutput('```json\n{"headline":"一条摘要","bullets":[]}\n```')
    assert.equal(result.ok, true)
    assert.equal(result.headline, '一条摘要')
    assert.deepEqual(result.bullets, [])
  })

  test('JSON 外包了说明文字也能解析（取花括号片段）', () => {
    const result = parseSummaryOutput('好的，结果如下：{"headline":"x","bullets":[]} 完毕')
    assert.equal(result.ok, true)
    assert.equal(result.headline, 'x')
  })

  test('bullets 非数组/含非字符串 → 容忍，只留字符串项', () => {
    const result = parseSummaryOutput('{"headline":"x","bullets":["a",2,null,"b","  "]}')
    assert.deepEqual(result.bullets, ['a', 'b'])
  })

  test('纯文本（模型没给 JSON）→ 容错当成一句 headline', () => {
    const result = parseSummaryOutput('摘要：修了 lockfile 冲突')
    assert.deepEqual(result, { ok: true, headline: '修了 lockfile 冲突', bullets: [] })
  })
})

describe('parseSummaryOutput："做不到"必须被识别为合法结果', () => {
  test('JSON 的 cannotSummarize:true → ok:false，不当解析错误', () => {
    const result = parseSummaryOutput('{"headline":"","bullets":[],"cannotSummarize":true,"reason":"全是寒暄"}')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'model-cannot-summarize')
    assert.equal(result.detail, '全是寒暄')
  })

  test('纯文本"无法概括…" → ok:false', () => {
    const result = parseSummaryOutput('无法概括这一轮：内容被截断，看不出发生了什么。')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'model-cannot-summarize')
  })

  test('"信息不足" → ok:false', () => {
    assert.equal(parseSummaryOutput('信息不足，无法生成摘要').reason, 'model-cannot-summarize')
  })

  test('英文 cannot summarize → ok:false', () => {
    assert.equal(parseSummaryOutput('cannot summarize this turn').reason, 'model-cannot-summarize')
  })

  test('headline 本身是"无法概括"时也判为做不到', () => {
    const result = parseSummaryOutput('{"headline":"无法概括","bullets":[]}')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'model-cannot-summarize')
  })

  test('正常摘要里出现"无法连接"不得误判为做不到', () => {
    const result = parseSummaryOutput('{"headline":"无法连接数据库，已修复重试逻辑","bullets":[]}')
    assert.equal(result.ok, true)
    assert.equal(result.headline, '无法连接数据库，已修复重试逻辑')
  })
})

describe('parseSummaryOutput：不可用输出的边界', () => {
  test('空输出 → empty-output', () => {
    assert.equal(parseSummaryOutput('   ').reason, 'empty-output')
    assert.equal(parseSummaryOutput('').reason, 'empty-output')
  })

  test('有 JSON 但缺 headline → missing-headline', () => {
    assert.equal(parseSummaryOutput('{"bullets":["a"]}').reason, 'missing-headline')
    assert.equal(parseSummaryOutput('{"headline":"","bullets":[]}').reason, 'missing-headline')
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 3：确定性退路（纯函数、不读时钟、不用随机数、不编造）
// ══════════════════════════════════════════════════════════════════

describe('deterministicSummary：纯函数退路', () => {
  test('headline 取原文前 N 字符（内容派生，不是时钟）', () => {
    const { headline } = deterministicSummary({ turn: 1, transcript: SAMPLE })
    assert.equal(headline, `${SAMPLE.slice(0, HEADLINE_CHARS)}…`)
  })

  test('短文本不截断、不加省略号', () => {
    const short = '只改了一行配置'
    assert.equal(deterministicSummary({ turn: 1, transcript: short }).headline, short)
  })

  test('相同输入两次调用结果完全一致（可复现）', () => {
    const a = deterministicSummary({ turn: 7, transcript: SAMPLE })
    const b = deterministicSummary({ turn: 7, transcript: SAMPLE })
    assert.deepEqual(a, b)
    assert.equal(a.deterministic, true)
  })

  test('bullets 是按句切分的原文句子，且有条数上限', () => {
    const { bullets } = deterministicSummary({ turn: 1, transcript: SAMPLE })
    assert.ok(bullets.length > 0 && bullets.length <= DETERMINISTIC_MAX_BULLETS)
    assert.ok(bullets.every((bullet) => SAMPLE.includes(bullet.replace(/…$/u, ''))))
  })

  test('空转录 → 空 headline、空 bullets，不编造', () => {
    assert.deepEqual(deterministicSummary({ turn: 1, transcript: '' }), {
      headline: '',
      bullets: [],
      deterministic: true,
    })
  })

  test('源码里不出现时钟与随机数（机械守住"纯函数"）', () => {
    // 只看**代码行**：注释里允许提到这些名字（正是为了解释为什么不用它们）。
    const code = SOURCE.split('\n')
      .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/u.test(line))
      .join('\n')
    assert.ok(!/Math\.random/u.test(code), '不得使用随机数')
    assert.ok(!/Date\.now/u.test(code), '不得读时钟')
    assert.ok(!/new\s+Date\b/u.test(code), '不得构造时钟值')
    assert.ok(!/node:fs/u.test(code), '不得读盘/写盘')
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 4：summarizeTurn 的降级链（模型失败绝不返回失败）
// ══════════════════════════════════════════════════════════════════

/** 造一个成功返回文本的 runner。 */
function okRunner(text) {
  return { run: async () => ({ ok: true, text }) }
}

describe('summarizeTurn：模型成功用模型结果', () => {
  test('模型可解析 → deterministic:false，采用模型 headline/bullets', async () => {
    const runner = okRunner('{"headline":"修了 lockfile","bullets":["重建锁文件"]}')
    const result = await summarizeTurn({ runner, turn: 2, transcript: SAMPLE })
    assert.equal(result.ok, true)
    assert.deepEqual(result.summary, {
      headline: '修了 lockfile',
      bullets: ['重建锁文件'],
      deterministic: false,
    })
  })

  test('runner 收到的入参是 { service:"summary", prompt }，prompt 即 buildSummaryPrompt 输出', async () => {
    let seen
    const runner = {
      run: async (input) => {
        seen = input
        return { ok: true, text: '{"headline":"x","bullets":[]}' }
      },
    }
    const transcript = 'abc'
    const previousHeadlines = ['旧标题']
    await summarizeTurn({ runner, turn: 5, transcript, previousHeadlines })
    assert.equal(seen.service, 'summary')
    assert.equal(seen.prompt, buildSummaryPrompt({ turn: 5, transcript, previousHeadlines }))
  })
})

describe('summarizeTurn：模型失败一律回退确定性，绝不返回失败', () => {
  test('runner 返回 ok:false → deterministic:true，保留 reason', async () => {
    const runner = { run: async () => ({ ok: false, reason: 'rate-limited', retryOn: true }) }
    const result = await summarizeTurn({ runner, turn: 1, transcript: SAMPLE })
    assert.equal(result.ok, true)
    assert.equal(result.summary.deterministic, true)
    assert.equal(result.reason, 'rate-limited')
    assert.equal(result.retryOn, true)
    assert.equal(result.summary.headline, deterministicSummary({ turn: 1, transcript: SAMPLE }).headline)
  })

  test('runner 抛错 → deterministic:true，reason 含 runner-threw', async () => {
    const runner = {
      run: async () => {
        throw new Error('timeout')
      },
    }
    const result = await summarizeTurn({ runner, turn: 1, transcript: SAMPLE })
    assert.equal(result.ok, true)
    assert.equal(result.summary.deterministic, true)
    assert.match(result.reason, /runner-threw: timeout/u)
  })

  test('输出不可解析（空）→ deterministic:true', async () => {
    const result = await summarizeTurn({ runner: okRunner('   '), turn: 1, transcript: SAMPLE })
    assert.equal(result.ok, true)
    assert.equal(result.summary.deterministic, true)
    assert.equal(result.reason, 'empty-output')
  })

  test('模型说"做不到"→ deterministic:true，reason=model-cannot-summarize', async () => {
    const result = await summarizeTurn({
      runner: okRunner('{"headline":"","bullets":[],"cannotSummarize":true}'),
      turn: 1,
      transcript: SAMPLE,
    })
    assert.equal(result.ok, true)
    assert.equal(result.summary.deterministic, true)
    assert.equal(result.reason, 'model-cannot-summarize')
  })

  test('不传 runner（无模型）→ deterministic:true，reason=no-runner', async () => {
    const result = await summarizeTurn({ turn: 1, transcript: SAMPLE })
    assert.equal(result.ok, true)
    assert.equal(result.summary.deterministic, true)
    assert.equal(result.reason, 'no-runner')
  })
})

describe('summarizeTurn：只有输入契约问题才 ok:false', () => {
  test('transcript 类型不可处理 → ok:false + retryOn:false', async () => {
    const result = await summarizeTurn({ runner: okRunner('{"headline":"x","bullets":[]}'), turn: 1, transcript: 42 })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'invalid-transcript')
    assert.equal(result.retryOn, false)
  })

  test('transcript 为 null/undefined 视为合法空输入，仍 ok:true', async () => {
    assert.equal((await summarizeTurn({ turn: 1, transcript: null })).ok, true)
    assert.equal((await summarizeTurn({ turn: 1 })).ok, true)
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 5：时间线一个摘要一个片段
// ══════════════════════════════════════════════════════════════════

describe('renderTimelineEntry：单段，不产生多片段', () => {
  test('含时间、headline 与 bullets', () => {
    const entry = renderTimelineEntry({ at: '2026-10-27T00:00:00Z', headline: '修了 lockfile', bullets: ['重建锁文件', 'CI 未验证'] })
    assert.ok(entry.includes('2026-10-27'))
    assert.ok(entry.includes('修了 lockfile'))
    assert.ok(entry.includes('- 重建锁文件'))
    assert.ok(entry.includes('- CI 未验证'))
  })

  test('绝不出现空行（否则会被切成多片段）', () => {
    const entry = renderTimelineEntry({ at: 't', headline: 'a\n\nb', bullets: ['x\n\ny'] })
    assert.ok(!entry.includes('\n\n'))
  })

  test('bullets 可缺省，headline 仍成段', () => {
    const entry = renderTimelineEntry({ at: undefined, headline: '只有一句话' })
    assert.ok(entry.includes('只有一句话'))
    assert.ok(!entry.includes('\n\n'))
  })
})
