/**
 * 技能三层存储（`docs/skills.js`）的契约测试。
 *
 * 设计依据：`00-设计/文档工作区与自主整理设计-v1.0.md` §6 / §7。
 *
 * 这里守的是**判据**，不是"函数能跑"：
 *
 * | 判据 | 为什么重要 |
 * |---|---|
 * | 文件名与层：`<root>/skill/<层>/<name>.md` + kebab 校验 | 文件名即身份；大小写/空格会让同一技能落成不同文件 |
 * | `summary` 必填 | 没有摘要的技能目录退化成一串文件名，选择成本比不用还高 |
 * | 来源必须落 `source_origin` + `source_path`/`source_url` | 来源决定可信度与再审策略 |
 * | `promote` 必须先归档旧版 | 直接覆盖会让"上一个被认可的行为"彻底消失 |
 * | `archive` 只移动、不改内容 | 归档是证据，被改写就不是证据 |
 * | `validate` 返回**全部**理由 | 否则调用方要"改一条报一条"地往返 |
 * | `git` 可选、失败降级 | 技能是真相，git 只是历史 |
 *
 * @module test/contract/skills-store.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SKILL_LAYERS, createSkillStore } from '../../src/docs/skills.js'
import { parseShapedDoc } from '../../src/docs/shape.js'
import { ERR } from '../../src/contract/errors.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上句柄偶发未释放。
  }
})

/**
 * 造一个带可控时钟的存储。
 *
 * @param {{ git?: object, fixedNow?: boolean, dir?: string }} [options]
 * @returns {{ root: string, store: ReturnType<typeof createSkillStore> }}
 */
function makeStore(options = {}) {
  const root = options.dir ?? join(base, 'ws')
  let tick = 0
  const now = options.fixedNow === true
    ? () => '2026-10-28T10:00:00.000Z'
    : () => `2026-10-28T10:00:${String(tick++).padStart(2, '0')}.000Z`
  const store = createSkillStore({ root, now, ...(options.git === undefined ? {} : { git: options.git }) })
  return { root, store }
}

/** 最小合法记录。 */
function record(overrides = {}) {
  return {
    layer: '使用',
    name: 'pnpm-build',
    summary: '三步完成构建，适用于本地与 CI',
    body: '1. 检查 lock\n2. pnpm install --frozen-lockfile\n3. pnpm test',
    source: { source_origin: 'session', source_path: 'C:\\work\\proj\\flow.md' },
    ...overrides,
  }
}

describe('SKILL_LAYERS / layers()', () => {
  test('三层常量顺序固定且只读', () => {
    assert.deepEqual([...SKILL_LAYERS], ['使用', '暂存', '归档'])
    assert.equal(Object.isFrozen(SKILL_LAYERS), true)
  })

  test('layers() 返回只读的三层', () => {
    const { store } = makeStore()
    assert.deepEqual([...store.layers()], ['使用', '暂存', '归档'])
  })
})

describe('write：落点、kebab、summary、来源', () => {
  test('写入落到 <root>/skill/使用/<name>.md，created=true', () => {
    const { root, store } = makeStore()
    const result = store.write(record())
    assert.equal(result.created, true)
    assert.equal(result.path, join(root, 'skill', '使用', 'pnpm-build.md'))
    assert.equal(readFileSync(result.path, 'utf8').length > 0, true)
  })

  test('meta 含 doc_id/version/title/kind 与来源字段，summary 落盘', () => {
    const { store } = makeStore()
    const { path } = store.write(record({
      source: { source_origin: 'session', source_path: 'C:\\work\\a.md', source_repo: 'me/repo@abc123' },
    }))
    const shaped = parseShapedDoc(readFileSync(path, 'utf8'))
    assert.equal(shaped.meta.kind, 'skill')
    assert.match(String(shaped.meta.doc_id), /^doc_[0-9a-f]{16}$/)
    assert.equal(Number(shaped.meta.version), 1)
    assert.equal(shaped.meta.title, 'pnpm-build')
    assert.equal(shaped.meta.source_origin, 'session')
    assert.equal(shaped.meta.source_path, 'C:\\work\\a.md')
    assert.equal(shaped.meta.source_repo, 'me/repo@abc123')
    assert.equal(shaped.summary, '三步完成构建，适用于本地与 CI')
  })

  test('合法 kebab 名逐个接受', () => {
    const { store } = makeStore()
    for (const name of ['a', 'a1', 'pnpm-build', 'a-b-c-1']) {
      const result = store.write(record({ name }))
      assert.equal(result.created, true)
    }
  })

  test('非法 name 抛 E_INVALID_REQUEST（不做自动改写）', () => {
    const { store } = makeStore()
    for (const name of ['Build It', 'a_b', 'A', 'a--b', '-a', 'a-', '', '技能']) {
      assert.throws(
        () => store.write(record({ name })),
        (error) => error.code === ERR.INVALID_REQUEST,
        `expected ${JSON.stringify(name)} to be rejected`,
      )
    }
  })

  test('summary 缺失 / 空白 → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    for (const summary of [undefined, '', '   ', '\n\t']) {
      assert.throws(
        () => store.write(record({ summary })),
        (error) => error.code === ERR.INVALID_REQUEST,
      )
    }
  })

  test('缺 source_origin → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.write(record({ source: { source_path: 'C:\\a.md' } })),
      (error) => error.code === ERR.INVALID_REQUEST,
    )
  })

  test('source_origin 非 session/web → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.write(record({ source: { source_origin: 'ftp', source_url: 'http://x' } })),
      (error) => error.code === ERR.INVALID_REQUEST,
    )
  })

  test('source_path 与 source_url 都缺 → E_INVALID_REQUEST，只有 url 则通过', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.write(record({ source: { source_origin: 'web' } })),
      (error) => error.code === ERR.INVALID_REQUEST,
    )
    const ok = store.write(record({ name: 'web-copy', source: { source_origin: 'web', source_url: 'https://x/y' } }))
    assert.equal(ok.created, true)
  })

  test('body 为空 → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.write(record({ body: '   ' })),
      (error) => error.code === ERR.INVALID_REQUEST,
    )
  })

  test('同名再写：created=false、version 递增、历史累加', () => {
    const { store } = makeStore()
    store.write(record({ name: 'dup' }))
    const second = store.write(record({ name: 'dup', summary: '新版摘要', body: '新版步骤' }))
    assert.equal(second.created, false)
    const shaped = parseShapedDoc(readFileSync(second.path, 'utf8'))
    assert.equal(Number(shaped.meta.version), 2)
    assert.equal(shaped.summary, '新版摘要')
    assert.equal(shaped.history.length, 2)
    assert.deepEqual(shaped.history.map((row) => row.op).sort(), ['create', 'update'])
  })

  test('正文前有 `## 文件内容` 标题，read().body 不含该标题（§7.2 形态）', () => {
    const { store } = makeStore()
    const { path } = store.write(record({ body: '第一步\n第二步' }))
    assert.match(readFileSync(path, 'utf8'), /## 文件内容/)
    const got = store.read({ layer: '使用', name: 'pnpm-build' })
    assert.equal(got.body, '第一步\n第二步')
    assert.doesNotMatch(got.body, /## 文件内容/)
  })
})

describe('read', () => {
  test('读回 meta/summary/body/text', () => {
    const { store } = makeStore()
    store.write(record())
    const got = store.read({ layer: '使用', name: 'pnpm-build' })
    assert.equal(got.summary, '三步完成构建，适用于本地与 CI')
    assert.equal(got.meta.kind, 'skill')
    assert.equal(got.meta.source_origin, 'session')
    assert.match(got.text, /pnpm install/)
  })

  test('不存在的技能 → undefined', () => {
    const { store } = makeStore()
    assert.equal(store.read({ layer: '使用', name: 'nope' }), undefined)
  })

  test('非三部分形态的文件 → undefined（不装懂）', () => {
    const { root, store } = makeStore()
    const dir = join(root, 'skill', '使用')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'legacy.md'), '# 只有一行标题\n', 'utf8')
    assert.equal(store.read({ layer: '使用', name: 'legacy' }), undefined)
  })

  test('未知层 → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.read({ layer: '不存在', name: 'x' }),
      (error) => error.code === ERR.INVALID_REQUEST,
    )
  })

  test('目录穿越名 → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    for (const name of ['../x', 'a/b', 'a\\b', '..']) {
      assert.throws(
        () => store.read({ layer: '使用', name }),
        (error) => error.code === ERR.INVALID_REQUEST,
      )
    }
  })
})

describe('list', () => {
  test('按层列举，字段齐全；不传 layer 时列全部层', () => {
    const { root, store } = makeStore()
    store.write(record({ name: 'one' }))
    store.write(record({ layer: '暂存', name: 'two', summary: '候选技能' }))

    const inUse = store.list({ layer: '使用' })
    assert.equal(inUse.length, 1)
    assert.deepEqual(Object.keys(inUse[0]).sort(), ['layer', 'name', 'path', 'source_origin', 'summary'].sort())
    assert.equal(inUse[0].name, 'one')
    assert.equal(inUse[0].layer, '使用')
    assert.equal(inUse[0].source_origin, 'session')
    assert.equal(inUse[0].path, join(root, 'skill', '使用', 'one.md'))

    const all = store.list()
    assert.deepEqual(all.map((entry) => `${entry.layer}/${entry.name}`).sort(), ['使用/one', '暂存/two'])
  })

  test('空目录 → 空数组', () => {
    const { store } = makeStore()
    assert.deepEqual(store.list(), [])
  })
})

describe('validate', () => {
  test('齐全记录 → { ok: true }', () => {
    const { store } = makeStore()
    assert.deepEqual(store.validate(record()), { ok: true })
  })

  test('返回全部理由，而不是只返回第一条', () => {
    const { store } = makeStore()
    const verdict = store.validate({ name: 'Bad Name', summary: '  ', source: {}, body: '' })
    assert.equal(verdict.ok, false)
    assert.ok(verdict.reasons.length >= 4, `reasons 太少: ${JSON.stringify(verdict.reasons)}`)
    const joined = verdict.reasons.join(' | ')
    assert.match(joined, /name/)
    assert.match(joined, /summary/)
    assert.match(joined, /source_origin/)
    assert.match(joined, /source_path/)
    assert.match(joined, /body/)
  })

  test('来源只有未知名 → 报 origin 不合法', () => {
    const { store } = makeStore()
    const verdict = store.validate({
      name: 'x',
      summary: 's',
      body: 'b',
      source: { source_origin: 'repo', source_url: 'u' },
    })
    assert.equal(verdict.ok, false)
    assert.ok(verdict.reasons.some((reason) => reason.includes('source_origin')))
  })
})

describe('promote：必须归档旧版再写新版', () => {
  test('暂存→使用：无同名旧版时只移动，不产生归档', () => {
    const { store } = makeStore()
    store.write(record({ layer: '暂存', name: 'fresh' }))
    const result = store.promote({ name: 'fresh' })
    assert.equal(result.archived, undefined)
    assert.equal(store.read({ layer: '暂存', name: 'fresh' }), undefined, '源层文件应被移走')
    const got = store.read({ layer: '使用', name: 'fresh' })
    assert.ok(got, '目标层应有新版本')
    assert.equal(got.meta.source_origin, 'session')
    assert.equal(got.meta.source_path, 'C:\\work\\proj\\flow.md')
    assert.equal(got.body, record().body)
  })

  test('使用已有同名：旧版进归档（时间戳后缀，内容保留），新版覆盖使用', () => {
    const { root, store } = makeStore()
    store.write(record({ name: 'dup', body: '旧版步骤' }))
    store.write(record({ layer: '暂存', name: 'dup', body: '新版步骤' }))

    const result = store.promote({ name: 'dup' })
    assert.ok(result.archived, '必须报出归档了哪个文件')
    assert.equal(result.path, join(root, 'skill', '使用', 'dup.md'))
    assert.match(result.archived, /[\\/]skill[\\/]归档[\\/]dup\./)

    // 旧版正文（证据）在归档里原样保留
    const archivedText = readFileSync(result.archived, 'utf8')
    assert.match(archivedText, /旧版步骤/)
    // 新版在使用层
    const current = store.read({ layer: '使用', name: 'dup' })
    assert.equal(current.body, '新版步骤')
    // 暂存被清空（晋升是移动）
    assert.equal(store.read({ layer: '暂存', name: 'dup' }), undefined)

    // 归档文件名带时间戳后缀，且是一个可被 list 看到的独立文件
    const archived = store.list({ layer: '归档' })
    assert.equal(archived.length, 1)
    assert.match(archived[0].name, /^dup\./)
  })

  test('暂存没有该技能 → E_NOT_FOUND', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.promote({ name: 'ghost' }),
      (error) => error.code === ERR.NOT_FOUND,
    )
  })

  test('from 与 to 相同 → E_INVALID_REQUEST', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.promote({ name: 'x', from: '使用', to: '使用' }),
      (error) => error.code === ERR.INVALID_REQUEST,
    )
  })

  test('晋升后历史记一条 promote，版本 +1', () => {
    const { store } = makeStore()
    store.write(record({ layer: '暂存', name: 'h' }))
    store.promote({ name: 'h' })
    const shaped = parseShapedDoc(readFileSync(join(base, 'ws', 'skill', '使用', 'h.md'), 'utf8'))
    assert.equal(Number(shaped.meta.version), 2)
    assert.equal(shaped.history[0].op, 'promote')
    assert.match(shaped.history[0].note, /暂存.*使用/)
  })
})

describe('archive：只移动、不改内容', () => {
  test('移动后源消失、归档文件字节不变、返回归档路径', () => {
    const { store } = makeStore()
    const { path } = store.write(record({ name: 'keep' }))
    const before = readFileSync(path, 'utf8')

    const result = store.archive({ name: 'keep' })
    assert.match(result.path, /[\\/]skill[\\/]归档[\\/]keep\./)
    assert.equal(readFileSync(result.path, 'utf8'), before, '归档不得改写内容')
    assert.equal(store.read({ layer: '使用', name: 'keep' }), undefined)
  })

  test('同一时刻多次归档不互相覆盖', () => {
    const { store } = makeStore({ fixedNow: true })
    store.write(record({ name: 'same' }))
    const first = store.archive({ name: 'same' }).path
    store.write(record({ name: 'same' }))
    const second = store.archive({ name: 'same' }).path
    assert.notEqual(first, second)
    assert.equal(readFileSync(first, 'utf8'), readFileSync(second, 'utf8'))
  })

  test('归档不存在的技能 → E_NOT_FOUND', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.archive({ name: 'ghost' }),
      (error) => error.code === ERR.NOT_FOUND,
    )
  })
})

describe('git 可选：传了提交、失败降级', () => {
  test('传 git 时以写入路径与消息调用 commit', () => {
    /** @type {{ paths?: string[], message: string }[]} */
    const calls = []
    const git = { commit: (input) => { calls.push(input) } }
    const { store } = makeStore({ git })
    const { path } = store.write(record({ name: 'with-git' }))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].paths, [path])
    assert.match(calls[0].message, /with-git/)
  })

  test('git.commit 抛错时写入仍成功（降级不抛）', () => {
    const git = { commit: () => { throw new Error('no repo') } }
    const { store } = makeStore({ git })
    const result = store.write(record({ name: 'resilient' }))
    assert.equal(result.created, true)
    assert.ok(store.read({ layer: '使用', name: 'resilient' }))
  })

  test('不传 git 时只写文件，不报错', () => {
    const { store } = makeStore()
    const result = store.write(record({ name: 'no-git' }))
    assert.equal(result.created, true)
  })
})
