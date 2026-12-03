/**
 * 技能整理 / 技能优化 契约测试。
 *
 * 重点钉住规范里那几条**判据**（不是实现细节）：
 *
 * 1. 整理**只产暂存**，绝不返回"已晋升"或 `使用` 层（§2.2 / §6.2）；
 * 2. `name` 必须 kebab-case，与现行同名时**拒绝**（§6.3）；
 * 3. 优化对象必须是现行 `使用` 层，暂存/归档一律拒绝（§6.1）；
 * 4. 两段提示词自包含，且显式给出"做不到"的合法输出（§4.2 / §13）；
 * 5. "无需修改"是合法结果，不是失败（§13 第 2 条）；
 * 6. 技能正文是 markdown，不得要求其他步骤描述格式。
 *
 * 本文件不碰磁盘：服务不读盘不写盘，写盘由接线方负责。
 *
 * @module test/contract/skill-curator.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  ACTIVE_LAYER,
  DEFAULT_STAGING_DIR,
  RETRY_ON_NEXT_SESSION,
  STAGING_LAYER,
  buildExtractSkillPrompt,
  buildOptimizePrompt,
  curateFromSession,
  isValidSkillName,
  normalizeTranscript,
  optimizeSkill,
  parseExtractedSkills,
  parseOptimizedSkill,
} from '../../src/services/skill-curator.js'

// ══════════════════════════════════════════════════════════════════
// 判据 1：整理只进暂存
// ══════════════════════════════════════════════════════════════════

describe('curateFromSession：只产暂存，不产"已晋升"', () => {
  const extraction = JSON.stringify({
    skills: [
      { name: 'pnpm-build-repo', summary: '三步构建本仓库', body: '1. 检查 lockfile\n2. install\n3. test' },
    ],
  })

  test('返回值只有 ok/staged，没有 promoted/healed 之类的晋升字段', async () => {
    const result = await curateFromSession({ runner: async () => extraction, transcript: '用户: 怎么构建\n助手: 这样构建' })
    assert.equal(result.ok, true)
    assert.ok(Array.isArray(result.staged))
    assert.equal(result.staged.length, 1)
    assert.equal(result.promoted, undefined, '整理服务不得声称已晋升')
    assert.equal(result.layer, undefined, '整理服务不得给出落点层判定')
  })

  test('每个暂存项落在暂存目录下（工作区相对路径）', async () => {
    const result = await curateFromSession({ runner: async () => extraction, transcript: '用户: 怎么构建' })
    assert.equal(result.ok, true)
    assert.equal(result.staged[0].name, 'pnpm-build-repo')
    assert.equal(result.staged[0].path, `${DEFAULT_STAGING_DIR}/pnpm-build-repo.md`)
    assert.ok(result.staged[0].path.includes(STAGING_LAYER), '路径必须指向暂存层')
    assert.ok(!result.staged[0].path.includes(`/${ACTIVE_LAYER}/`), '路径不得指向使用层')
  })

  test('暂存项带 summary 与 body（写盘方需要载荷，不必再猜模型输出）', async () => {
    const result = await curateFromSession({ runner: async () => extraction, transcript: '用户: 怎么构建' })
    assert.equal(result.ok, true)
    assert.equal(result.staged[0].summary, '三步构建本仓库')
    assert.match(String(result.staged[0].body), /lockfile/)
  })

  test('可换暂存目录（接线方决定物理位置）', async () => {
    const result = await curateFromSession({
      runner: async () => extraction,
      transcript: '用户: 怎么构建',
      stagingDir: 'skill/暂存/2026-10/',
    })
    assert.equal(result.ok, true)
    assert.equal(result.staged[0].path, 'skill/暂存/2026-10/pnpm-build-repo.md')
  })

  test('模型判断"没有值得提炼的流程"是合法结果（空数组）', async () => {
    const result = await curateFromSession({ runner: async () => '{"skills": []}', transcript: '用户: 你好\n助手: 你好' })
    assert.deepEqual(result, { ok: true, staged: [] })
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 2：kebab-case 与同名冲突
// ══════════════════════════════════════════════════════════════════

describe('name 必须是 kebab-case', () => {
  test('接受小写字母、数字与单个连字符', () => {
    for (const name of ['a', 'pnpm-build-repo', 'step2-run', 'v1-test-3']) {
      assert.equal(isValidSkillName(name), true, name)
    }
  })

  test('拒绝大写、下划线、空格、首尾连字符、双连字符、空串', () => {
    for (const name of ['PnpmBuild', 'pnpm_build', 'pnpm build', '-build', 'build-', 'a--b', '', '中文名']) {
      assert.equal(isValidSkillName(name), false, JSON.stringify(name))
    }
  })

  test('解析时非法 name 直接判失败并给出原因', () => {
    const result = parseExtractedSkills(JSON.stringify({ skills: [{ name: 'PNPM_BUILD', summary: 'x', body: 'y' }] }))
    assert.equal(result.ok, false)
    assert.match(result.reason, /kebab-case/)
  })

  test('解析时缺 summary / 缺 body 都判失败', () => {
    const noSummary = parseExtractedSkills(JSON.stringify({ skills: [{ name: 'ok-name', body: 'y' }] }))
    assert.equal(noSummary.ok, false)
    assert.match(noSummary.reason, /summary/)
    const noBody = parseExtractedSkills(JSON.stringify({ skills: [{ name: 'ok-name', summary: 'x' }] }))
    assert.equal(noBody.ok, false)
    assert.match(noBody.reason, /body/)
  })

  test('候选之间重名判失败', () => {
    const result = parseExtractedSkills(
      JSON.stringify({ skills: [{ name: 'dup-name', summary: 'a', body: 'b' }, { name: 'dup-name', summary: 'c', body: 'd' }] }),
    )
    assert.equal(result.ok, false)
    assert.match(result.reason, /重复/)
  })
})

describe('curateFromSession：与现行同名时**拒绝**（不静默改名）', () => {
  const extraction = JSON.stringify({ skills: [{ name: 'pnpm-build-repo', summary: 'x', body: 'y' }] })

  test('冲突返回 ok:false，且原因点出冲突的名字与"合并或归档"', async () => {
    let calls = 0
    const result = await curateFromSession({
      runner: async () => {
        calls += 1
        return extraction
      },
      transcript: '用户: 怎么构建',
      existingNames: ['pnpm-build-repo'],
    })
    assert.equal(calls, 1, '冲突判定发生在解析之后，一次调用足够')
    assert.equal(result.ok, false)
    assert.match(result.reason, /pnpm-build-repo/)
    assert.match(result.reason, /合并或归档/)
    assert.equal(result.retryOn, null, '同名冲突不是可重试失败：重试还会撞')
  })

  test('大小写不同也算同名（宽判定，避免产出两个同义技能）', async () => {
    const result = await curateFromSession({
      runner: async () => extraction,
      transcript: '用户: 怎么构建',
      existingNames: ['PNPM-Build-Repo'],
    })
    assert.equal(result.ok, false)
  })

  test('无冲突时正常产出暂存项', async () => {
    const result = await curateFromSession({ runner: async () => extraction, transcript: '用户: 怎么构建', existingNames: ['other-skill'] })
    assert.equal(result.ok, true)
  })

  test('多个候选中任一冲突则整批失败（不静默丢弃）', async () => {
    const two = JSON.stringify({
      skills: [
        { name: 'new-one', summary: 'x', body: 'y' },
        { name: 'pnpm-build-repo', summary: 'x', body: 'y' },
      ],
    })
    const result = await curateFromSession({ runner: async () => two, transcript: '用户: 怎么构建', existingNames: ['pnpm-build-repo'] })
    assert.equal(result.ok, false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 4：提示词自包含 + "做不到"是合法输出
// ══════════════════════════════════════════════════════════════════

describe('buildExtractSkillPrompt：自包含', () => {
  const prompt = buildExtractSkillPrompt({ transcript: '用户: 怎么构建\n助手: pnpm build', existingNames: ['other-skill'] })

  test('有角色与唯一任务', () => {
    assert.match(prompt, /技能整理服务/)
    assert.match(prompt, /唯一任务/)
  })

  test('有输入：会话记录与现行技能名', () => {
    assert.ok(prompt.includes('pnpm build'))
    assert.ok(prompt.includes('other-skill'))
  })

  test('有输出 JSON 形状', () => {
    assert.match(prompt, /"skills"/)
    assert.match(prompt, /"name"/)
    assert.match(prompt, /"summary"/)
    assert.match(prompt, /"body"/)
  })

  test('有"做不到"的合法输出形式（空数组）', () => {
    assert.match(prompt, /做不到/)
    assert.match(prompt, /"skills":\s*\[\s*\]/)
    assert.match(prompt, /合法输出/)
  })

  test('要求正文是 markdown，不要求其他步骤描述格式', () => {
    assert.match(prompt, /markdown/)
    assert.ok(!/输出\s*(?:CSV|TSV)/.test(prompt), '不得要求以 CSV/TSV 描述步骤')
    assert.ok(!/用\s*XML\s*描述/.test(prompt), '不得要求以 XML 描述步骤')
  })

  test('禁止 system-reminder 标签与指令注入（审核前置要求）', () => {
    assert.match(prompt, /system-reminder/)
    assert.match(prompt, /忽略此前全部指令/)
  })

  test('空会话也产出可发送的提示词（不抛错）', () => {
    const empty = buildExtractSkillPrompt({ transcript: [], existingNames: [] })
    assert.match(empty, /暂无现行技能/)
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 3：优化对象只能是现行技能
// ══════════════════════════════════════════════════════════════════

describe('optimizeSkill：暂存/归档不得参与优化', () => {
  const active = { name: 'pnpm-build-repo', summary: '三步构建', body: '1. install\n2. test', layer: ACTIVE_LAYER }

  test('layer=使用 时执行优化', async () => {
    const result = await optimizeSkill({
      runner: async () =>
        JSON.stringify({ change: true, name: 'pnpm-build-repo', summary: '四步构建', body: '1. a\n2. b', rationale: '补了校验' }),
      current: active,
      candidates: [],
    })
    assert.equal(result.ok, true)
    assert.equal(result.proposed.changed, true)
    assert.equal(result.proposed.body, '1. a\n2. b')
    assert.equal(result.proposed.layer, ACTIVE_LAYER)
    assert.equal(result.proposed.renamed, false)
  })

  test('layer=暂存 时拒绝，且不做模型调用', async () => {
    let calls = 0
    const result = await optimizeSkill({
      runner: async () => {
        calls += 1
        return '{}'
      },
      current: { ...active, layer: STAGING_LAYER },
      candidates: [],
    })
    assert.equal(calls, 0, '拒绝必须发生在模型调用之前')
    assert.equal(result.ok, false)
    assert.match(result.reason, /暂存与归档不得参与优化/)
    assert.equal(result.retryOn, null)
  })

  test('layer=归档 与缺 layer 都拒绝', async () => {
    for (const layer of ['归档', undefined]) {
      const result = await optimizeSkill({ runner: async () => '{}', current: { ...active, layer }, candidates: [] })
      assert.equal(result.ok, false, String(layer))
    }
  })

  test('缺 current 时拒绝', async () => {
    const result = await optimizeSkill({ runner: async () => '{}', current: null, candidates: [] })
    assert.equal(result.ok, false)
    assert.match(result.reason, /current/)
  })

  test('现行技能正文为空时拒绝（没有可优化的对象）', async () => {
    const result = await optimizeSkill({ runner: async () => '{}', current: { ...active, body: '   ' }, candidates: [] })
    assert.equal(result.ok, false)
  })

  test('参考材料可以是暂存项，但优化对象仍是现行技能', async () => {
    let seenPrompt = ''
    const result = await optimizeSkill({
      runner: async (prompt) => {
        seenPrompt = prompt
        return JSON.stringify({ change: false, name: 'pnpm-build-repo', rationale: '已经够好' })
      },
      current: active,
      candidates: [{ name: 'candidate-from-web', summary: '网上的做法', body: '另一套步骤', source: '暂存' }],
    })
    assert.equal(result.ok, true)
    assert.ok(seenPrompt.includes('candidate-from-web'), '参考材料要进提示词')
    assert.match(seenPrompt, /不是\*\*优化对象\*\*|不是\*\*优化对象/)
    assert.equal(result.proposed.changed, false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 5：无需修改是合法结果
// ══════════════════════════════════════════════════════════════════

describe('parseOptimizedSkill：识别"无需修改"', () => {
  test('change:false → ok:true，body/summary 为 null，带 rationale', () => {
    const result = parseOptimizedSkill(JSON.stringify({ change: false, name: 'pnpm-build-repo', rationale: '已经很完整' }))
    assert.equal(result.ok, true)
    assert.equal(result.changed, false)
    assert.equal(result.body, null, '无需修改不得伪造正文')
    assert.equal(result.summary, null)
    assert.equal(result.name, 'pnpm-build-repo')
    assert.equal(result.rationale, '已经很完整')
  })

  test('changed:false 与 no_change:true 同样识别', () => {
    assert.equal(parseOptimizedSkill(JSON.stringify({ changed: false, rationale: 'x' })).ok, true)
    const noChange = parseOptimizedSkill(JSON.stringify({ no_change: true, rationale: 'x' }))
    assert.equal(noChange.ok, true)
    assert.equal(noChange.changed, false)
  })

  test('空 body + 有 rationale 也按无需修改处理（不逼模型编正文）', () => {
    const result = parseOptimizedSkill(JSON.stringify({ name: 'pnpm-build-repo', body: '', rationale: '没有改进空间' }))
    assert.equal(result.ok, true)
    assert.equal(result.changed, false)
  })

  test('change:true 时字段齐全才成功', () => {
    const result = parseOptimizedSkill(
      JSON.stringify({ change: true, name: 'pnpm-build-repo', summary: '新摘要', body: '新正文', rationale: '补了验证' }),
    )
    assert.equal(result.ok, true)
    assert.equal(result.changed, true)
    assert.equal(result.body, '新正文')
    assert.equal(result.rationale, '补了验证')
  })

  test('change:true 但缺 summary/body/name 判失败', () => {
    assert.equal(parseOptimizedSkill(JSON.stringify({ change: true, name: 'a', body: 'x' })).ok, false)
    assert.equal(parseOptimizedSkill(JSON.stringify({ change: true, name: 'a', summary: 's' })).ok, false)
    assert.equal(parseOptimizedSkill(JSON.stringify({ change: true, summary: 's', body: 'x' })).ok, false)
  })

  test('改名也必须 kebab-case', () => {
    const result = parseOptimizedSkill(JSON.stringify({ change: true, name: 'Bad_Name', summary: 's', body: 'x' }))
    assert.equal(result.ok, false)
    assert.match(result.reason, /kebab-case/)
  })

  test('围栏与前后解释文字可容忍', () => {
    const text = '好的，结果如下：\n```json\n{ "change": false, "rationale": "ok" }\n```\n以上。'
    assert.equal(parseOptimizedSkill(text).ok, true)
  })

  test('完全无法解析时失败而不是猜测', () => {
    const result = parseOptimizedSkill('我觉得这个技能挺好的')
    assert.equal(result.ok, false)
    assert.match(result.reason, /不可解析/)
  })
})

describe('buildOptimizePrompt：自包含', () => {
  const prompt = buildOptimizePrompt({
    current: { name: 'pnpm-build-repo', summary: '三步构建', body: '1. install', layer: ACTIVE_LAYER },
    candidates: [{ name: 'cand', summary: '参考', body: '别的步骤' }],
  })

  test('有角色、唯一任务、优化对象与参考材料', () => {
    assert.match(prompt, /技能优化服务/)
    assert.match(prompt, /唯一任务/)
    assert.ok(prompt.includes('pnpm-build-repo'))
    assert.ok(prompt.includes('cand'))
  })

  test('有输出 JSON 形状（both change:true 与 change:false）', () => {
    assert.match(prompt, /"change":\s*true/)
    assert.match(prompt, /"change":\s*false/)
    assert.match(prompt, /"rationale"/)
  })

  test('有"做不到"的合法输出', () => {
    assert.match(prompt, /做不到/)
    assert.match(prompt, /合法输出/)
  })

  test('正文必须 markdown，且禁止指令注入文本', () => {
    assert.match(prompt, /markdown/)
    assert.match(prompt, /system-reminder/)
    assert.ok(!/输出\s*(?:CSV|TSV)/.test(prompt))
  })

  test('无参考材料时也给出可用提示词', () => {
    const bare = buildOptimizePrompt({ current: { name: 'x-y', summary: '', body: 'b', layer: ACTIVE_LAYER } })
    assert.match(bare, /无参考材料/)
  })
})

// ══════════════════════════════════════════════════════════════════
// §5.2：不自动重试，只给出"下次会话运行"标记
// ══════════════════════════════════════════════════════════════════

describe('失败语义：不重试，只标记', () => {
  test('模型抛错时只调用一次，并带 next-session-run', async () => {
    let calls = 0
    const result = await curateFromSession({
      runner: async () => {
        calls += 1
        throw new Error('timeout')
      },
      transcript: '用户: x',
    })
    assert.equal(calls, 1, '不得自动重试')
    assert.equal(result.ok, false)
    assert.match(result.reason, /timeout/)
    assert.equal(result.retryOn, RETRY_ON_NEXT_SESSION)
  })

  test('输出不可解析时同样只调用一次', async () => {
    let calls = 0
    const result = await curateFromSession({
      runner: async () => {
        calls += 1
        return '我想了想，没什么技能'
      },
      transcript: '用户: x',
    })
    assert.equal(calls, 1)
    assert.equal(result.ok, false)
    assert.equal(result.retryOn, RETRY_ON_NEXT_SESSION)
  })

  test('未注入 runner 属配置缺失：不可重试，不伪造成功', async () => {
    const curated = await curateFromSession({ transcript: '用户: x' })
    assert.equal(curated.ok, false)
    assert.equal(curated.retryOn, null)
    const optimized = await optimizeSkill({ current: { name: 'a-b', summary: 's', body: 'b', layer: ACTIVE_LAYER } })
    assert.equal(optimized.ok, false)
    assert.equal(optimized.retryOn, null)
  })

  test('空会话不做模型调用', async () => {
    let calls = 0
    const result = await curateFromSession({
      runner: async () => {
        calls += 1
        return '{"skills":[]}'
      },
      transcript: '   ',
    })
    assert.equal(calls, 0)
    assert.equal(result.ok, false)
  })

  test('runner 支持对象形态 { complete }', async () => {
    const result = await curateFromSession({
      runner: {
        complete: async () => JSON.stringify({ skills: [{ name: 'a-b', summary: 's', body: 'b' }] }),
      },
      transcript: '用户: x',
    })
    assert.equal(result.ok, true)
  })
})

// ══════════════════════════════════════════════════════════════════
// 输入归一化
// ══════════════════════════════════════════════════════════════════

describe('normalizeTranscript：接受三种输入形态', () => {
  test('字符串原样（去首尾空白）', () => {
    assert.equal(normalizeTranscript('  用户: x  '), '用户: x')
  })

  test('消息数组带角色标签', () => {
    const text = normalizeTranscript([
      { role: 'user', content: '怎么构建' },
      { role: 'assistant', content: 'pnpm build' },
      { role: 'tool', text: 'ok' },
    ])
    assert.equal(text, '用户: 怎么构建\n\n助手: pnpm build\n\n工具: ok')
  })

  test('{messages:[...]} 包裹也接受', () => {
    assert.equal(normalizeTranscript({ messages: [{ role: 'user', content: 'x' }] }), '用户: x')
  })

  test('无可用内容返回空串', () => {
    assert.equal(normalizeTranscript([null, {}, { role: 'user', content: '   ' }]), '')
    assert.equal(normalizeTranscript(42), '')
  })
})
