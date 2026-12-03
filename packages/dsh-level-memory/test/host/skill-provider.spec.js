/**
 * `.level-memory/skill/` 的原生技能 provider（`U-DOC-05`）。
 *
 * ## 为什么走 provider 而不是自己注入
 *
 * 技能是**可调用的能力**：模型要在目录里看见名字与描述、按需加载正文、
 * 用户要能 `/name` 直接调。这三件事都由宿主负责，自己注入复刻不出来。
 *
 * 所以注册到 `ctx.skills`（`dsh-skill` 是 provider 注册表），目录合并、
 * 同名裁决、正文加载、目录刷新全部交给宿主。
 *
 * ## 这里的判据都是从宿主的校验规则反推的
 *
 * `dsh-skill` 的 `validateCandidate` 要求：`name`（kebab-case）、`description`
 * 非空、`source` 是字符串、`rank` 是**有限数**、`provider` 必须等于 provider 名。
 * 少一个就抛 —— 所以下面每条都有对应测试，避免上线才发现 provider 被吞掉。
 *
 * @module test/host/skill-provider.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DOCS_DIR_NAME,
  PROVIDER_NAME,
  PROVIDER_RANK,
  SKILL_DIR_NAME,
  createSkillProvider,
  findSkillRoot,
  parseBoolean,
  parseFrontmatter,
  scanSkillRoot,
} from '../../src/host/skill-provider.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/**
 * 造一个含技能的工作区。
 *
 * @param {Record<string, string>} files 相对 `skill/` 的路径 → 内容
 * @param {string} [workspaceName]
 * @returns {string} 技能目录
 */
function makeWorkspace(files, workspaceName = 'project') {
  const workspace = join(base, workspaceName)
  const root = join(workspace, DOCS_DIR_NAME, SKILL_DIR_NAME)
  mkdirSync(root, { recursive: true })
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return root
}

/** 一份合法的 SKILL.md。 */
function skill(name, description, body = '正文') {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n')
}

describe('findSkillRoot：向上找最近的技能目录', () => {
  test('在 cwd 自己这一层', () => {
    const root = makeWorkspace({})
    assert.equal(findSkillRoot(join(base, 'project')), root)
  })

  test('在祖先目录（子目录会话也能找到）', () => {
    makeWorkspace({})
    const deep = join(base, 'project', 'packages', 'app')
    mkdirSync(deep, { recursive: true })
    assert.equal(findSkillRoot(deep), join(base, 'project', DOCS_DIR_NAME, SKILL_DIR_NAME))
  })

  test('没有 → undefined（不是错误）', () => {
    const empty = join(base, 'empty')
    mkdirSync(empty, { recursive: true })
    assert.equal(findSkillRoot(empty), undefined)
    assert.equal(findSkillRoot(undefined), undefined)
  })
})

describe('parseFrontmatter：只支持需要的子集', () => {
  test('单行标量 + 正文', () => {
    const parsed = parseFrontmatter(skill('my-skill', '一句话说明', '正文在这里'))
    assert.equal(parsed?.fields.name, 'my-skill')
    assert.equal(parsed?.fields.description, '一句话说明')
    assert.equal(parsed?.body.trim(), '正文在这里')
  })

  test('引号会被剥掉', () => {
    const parsed = parseFrontmatter(['---', 'name: "a"', "description: 'b'", '---', '', 'x'].join('\n'))
    assert.equal(parsed?.fields.name, 'a')
    assert.equal(parsed?.fields.description, 'b')
  })

  test('块标量（`|`）能吃多行', () => {
    const text = ['---', 'name: a', 'description: |', '  第一行', '  第二行', '---', '', 'x'].join('\n')
    assert.equal(parseFrontmatter(text)?.fields.description, '第一行\n第二行')
  })

  test('没有 frontmatter → undefined', () => {
    assert.equal(parseFrontmatter('# 只是一个标题'), undefined)
  })

  test('frontmatter 没闭合 → undefined', () => {
    assert.equal(parseFrontmatter('---\nname: a\n'), undefined)
  })
})

describe('parseBoolean：照宿主的严格语法', () => {
  test('六种真写法', () => {
    for (const value of ['true', 'TRUE', 'yes', 'on', '1', 'On']) assert.equal(parseBoolean(value), true)
  })

  test('六种假写法', () => {
    for (const value of ['false', 'NO', 'off', '0', 'Off']) assert.equal(parseBoolean(value), false)
  })

  test('认不出的返回 undefined（调用方据此丢弃整条）', () => {
    assert.equal(parseBoolean('maybe'), undefined)
    assert.equal(parseBoolean(''), undefined)
  })
})

describe('scanSkillRoot：只扫一层', () => {
  test('目录 bundle 与平铺文件都认', () => {
    const root = makeWorkspace({
      'alpha/SKILL.md': skill('alpha', '目录 bundle'),
      'beta.md': skill('beta', '平铺文件'),
    })
    const { candidates } = scanSkillRoot(root)
    assert.deepEqual(candidates.map((entry) => entry.name).sort(), ['alpha', 'beta'])
  })

  test('**嵌套的不发现**（照抄宿主的语义）', () => {
    const root = makeWorkspace({ 'outer/inner/SKILL.md': skill('inner', '嵌套') })
    assert.deepEqual(scanSkillRoot(root).candidates, [])
  })

  test('名字不是 kebab-case → 丢弃', () => {
    const root = makeWorkspace({ 'bad/SKILL.md': skill('Bad_Name', '非法名') })
    assert.deepEqual(scanSkillRoot(root).candidates, [])
  })

  test('没有 description → 丢弃（宿主也这么要求）', () => {
    const root = makeWorkspace({ 'x/SKILL.md': ['---', 'name: x', '---', '', '正文'].join('\n') })
    assert.deepEqual(scanSkillRoot(root).candidates, [])
  })

  test('`disable-model-invocation: true` 只留用户入口', () => {
    const root = makeWorkspace({
      'quiet/SKILL.md': ['---', 'name: quiet', 'description: 只给用户', 'disable-model-invocation: true', '---', '', 'x'].join('\n'),
    })
    const candidate = /** @type {any} */ (scanSkillRoot(root).candidates[0])
    assert.equal(candidate.invocation.modelInvocable, false)
    assert.equal(candidate.invocation.userInvocable, true)
  })

  test('`user-invocable: false` 只留模型入口', () => {
    const root = makeWorkspace({
      'auto/SKILL.md': ['---', 'name: auto', 'description: 只给模型', 'user-invocable: false', '---', '', 'x'].join('\n'),
    })
    const candidate = /** @type {any} */ (scanSkillRoot(root).candidates[0])
    assert.equal(candidate.invocation.modelInvocable, true)
    assert.equal(candidate.invocation.userInvocable, false)
  })

  test('调用键写错 → 整条丢弃（不静默放行）', () => {
    const root = makeWorkspace({
      'weird/SKILL.md': ['---', 'name: weird', 'description: 写错布尔', 'disable-model-invocation: maybe', '---', '', 'x'].join('\n'),
    })
    assert.deepEqual(scanSkillRoot(root).candidates, [])
  })
})

describe('candidate 形状：照宿主的 validateCandidate 逐字段', () => {
  test('必填五项都在，且取值合法', () => {
    const root = makeWorkspace({ 'a/SKILL.md': skill('a', '描述') })
    const candidate = /** @type {any} */ (scanSkillRoot(root).candidates[0])

    assert.equal(candidate.name, 'a')
    assert.equal(typeof candidate.description, 'string')
    assert.ok(candidate.description.length > 0)
    assert.equal(typeof candidate.source, 'string')
    assert.equal(typeof candidate.rank, 'number')
    assert.ok(Number.isFinite(candidate.rank))
    assert.equal(candidate.provider, PROVIDER_NAME, 'provider must equal the provider name')
    assert.equal(candidate.rank, PROVIDER_RANK)
  })

  test('rank 250：排在项目技能（100/200）之后、自定义（300）之前', () => {
    assert.ok(PROVIDER_RANK > 200)
    assert.ok(PROVIDER_RANK < 300)
  })
})

describe('provider：list / get', () => {
  test('list 返回当前工作区的技能', async () => {
    makeWorkspace({ 'a/SKILL.md': skill('a', '描述') })
    const provider = createSkillProvider()
    const candidates = await provider.list({ cwd: join(base, 'project') })
    assert.equal(candidates.length, 1)
    assert.equal(/** @type {any} */ (candidates[0]).name, 'a')
  })

  test('没有技能目录 → 空数组，不抛', async () => {
    const empty = join(base, 'bare')
    mkdirSync(empty, { recursive: true })
    const provider = createSkillProvider()
    assert.deepEqual(await provider.list({ cwd: empty }), [])
  })

  test('get 每次重读文件（正文改了不必失效缓存）', async () => {
    const root = makeWorkspace({ 'a/SKILL.md': skill('a', '描述', '第一版正文') })
    const provider = createSkillProvider()
    const candidates = await provider.list({ cwd: join(base, 'project') })
    const first = await provider.get(/** @type {any} */ (candidates[0]))
    assert.match(String(/** @type {any} */ (first).content), /第一版正文/)

    writeFileSync(join(root, 'a/SKILL.md'), skill('a', '描述', '第二版正文'), 'utf8')
    const second = await provider.get(/** @type {any} */ (candidates[0]))
    assert.match(String(/** @type {any} */ (second).content), /第二版正文/)
  })

  test('get 时文件没了 → undefined（不抛）', async () => {
    const root = makeWorkspace({ 'a/SKILL.md': skill('a', '描述') })
    const provider = createSkillProvider()
    const candidates = await provider.list({ cwd: join(base, 'project') })
    rmSync(join(root, 'a/SKILL.md'))
    assert.equal(await provider.get(/** @type {any} */ (candidates[0])), undefined)
  })

  test('provider 名不能用宿主的保留名 `runtime`', () => {
    assert.notEqual(PROVIDER_NAME, 'runtime')
  })

  test('dispose 后再 list 也不炸', async () => {
    makeWorkspace({ 'a/SKILL.md': skill('a', '描述') })
    const provider = createSkillProvider()
    await provider.list({ cwd: join(base, 'project') })
    provider.dispose()
    assert.ok(Array.isArray(await provider.list({ cwd: join(base, 'project') })))
  })
})