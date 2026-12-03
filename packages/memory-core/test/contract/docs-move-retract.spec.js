/**
 * `U-DOC-03`：`retract`（撤回）与 `move`（移动）。
 *
 * ## 这条测试守的是两个**不可逆**的动作
 *
 * | 动作 | 不可逆的是什么 | 所以判据是 |
 * |---|---|---|
 * | `retract` | 内容离开正文 | **能 checkout 回来**，且锚点落 `superseded` 而不是 `missing` |
 * | `move` | 入边被改写 | **一次提交原子完成**，失败**整体回滚**，路径拿不准就**拒绝** |
 *
 * ## 为什么 `retract` 的判据是 `superseded` 而不是 `missing`
 *
 * `missing` 只说"没了"，调用方分不清"被撤回"与"文档被改坏"。前者该停止引用，
 * 后者该去查事故。混成一种状态，就是把可诊断性丢掉 —— 所以墓碑里必须留原哈希。
 *
 * ## 为什么 `move` 要测"只产生一个提交"
 *
 * 设计 §5.2 的原话是"不允许先移了再说"。若移动和入边改写分两次提交，
 * 中间那一刻的历史里就有一个**没有入边的孤儿** —— 任何人都可能 checkout 到它。
 *
 * @module test/contract/docs-move-retract.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DocStore, normalizeRef } from '../../src/docs/store.js'
import { parseShapedDoc, renderShapedDoc } from '../../src/docs/shape.js'
import { hashPassage } from '../../src/docs/anchor.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-mr-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/**
 * 造一个 store。
 *
 * @param {{ projectRoot?: string, name?: string }} [options]
 * @returns {{ store: DocStore, root: string }}
 */
function makeStore(options = {}) {
  const root = join(base, options.name ?? 'docs')
  mkdirSync(root, { recursive: true })
  const store = new DocStore({
    root,
    now: () => '2026-10-28T00:00:00.000Z',
    ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
  })
  return { store, root }
}

/** 建一份带正文段落的文档。 */
function makeDoc(store, title, body, extra = {}) {
  return store.create({ title, body, ...extra })
}

describe('normalizeRef：比较用的规范化', () => {
  test('反斜杠、`./`、重复斜杠都归一', () => {
    assert.equal(normalizeRef('.level-memory\\a.md'), '.level-memory/a.md')
    assert.equal(normalizeRef('./.level-memory/a.md'), '.level-memory/a.md')
    assert.equal(normalizeRef('.level-memory//a.md'), '.level-memory/a.md')
  })

  test('不改变路径的语义内容', () => {
    assert.equal(normalizeRef('  .level-memory/a.md  '), '.level-memory/a.md')
  })
})

describe('retract：从正文移除，但可恢复', () => {
  test('段落从正文移除，原位留下墓碑', () => {
    const { store } = makeStore()
    const doc = makeDoc(store, '撤回测试', '## 构建\n\n用 npm。\n\n## 测试\n\n用 jest。')

    store.mutate({
      doc_id: doc.doc_id,
      operation: 'retract',
      payload: { path: ['构建'], reason: '这个结论已经过时' },
      actor: 'model',
    })

    const after = store.read(doc.doc_id)
    assert.ok(after !== undefined)
    assert.equal(after.body.includes('用 npm。'), false, 'the retracted text must leave the current body')
    assert.match(after.body, /\*\*已撤回\*\*/, 'a tombstone must be left behind')
    assert.match(after.body, /这个结论已经过时/, 'the reason must be recorded')
    assert.match(after.body, /用 jest。/, 'sibling sections must survive')
  })

  test('**锚点解析成 superseded，不是 missing**（核心判据）', () => {
    const { store } = makeStore()
    const doc = makeDoc(store, '锚点测试', '## 构建\n\n用 npm。')

    const before = store.read(doc.doc_id)
    const target = before.passages.find((passage) => passage.path.join('/') === '构建')
    assert.ok(target !== undefined, 'sanity: the passage must exist before retract')
    const hash = hashPassage(target.text)

    store.mutate({
      doc_id: doc.doc_id,
      operation: 'retract',
      payload: { path: ['构建'], hash },
    })

    const resolved = store.resolve({ doc: doc.doc_id, path: ['构建'], hash })
    assert.equal(resolved.state, 'superseded', `expected superseded, got ${resolved.state}`)
    assert.equal(resolved.withdrawn, true, 'the resolution must say it was withdrawn, not superseded by choice')
  })

  test('文档仍然存在（retract 不是 delete）', () => {
    const { store, root } = makeStore()
    const doc = makeDoc(store, '仍在测试', '## A\n\n内容。')
    store.mutate({ doc_id: doc.doc_id, operation: 'retract', payload: { path: ['A'] } })

    assert.equal(existsSync(join(root, `${doc.doc_id}.md`)), true, 'retract must never remove the file')
    assert.ok(store.read(doc.doc_id) !== undefined)
  })

  test('历史里留下这次操作，且 git 多一个提交', () => {
    const { store } = makeStore()
    const doc = makeDoc(store, '历史测试', '## A\n\n内容。')
    const commitsBefore = store.repo.log().length

    store.mutate({ doc_id: doc.doc_id, operation: 'retract', payload: { path: ['A'], reason: 'x' } })

    const shaped = store.read(doc.doc_id).shaped
    const latest = shaped.history[0]
    assert.equal(latest.op, 'retract')
    assert.equal(store.repo.log().length, commitsBefore + 1, 'retract must be one commit')
  })

  test('**可恢复**：checkout 回 retract 之前的 sha，正文逐字节一致', () => {
    const { store, root } = makeStore()
    const doc = makeDoc(store, '可恢复测试', '## 构建\n\n用 npm。')
    const path = join(root, `${doc.doc_id}.md`)
    const beforeText = readFileSync(path, 'utf8')
    const shaBefore = store.repo.head()

    store.mutate({ doc_id: doc.doc_id, operation: 'retract', payload: { path: ['文件内容', '构建'] } })
    assert.notEqual(readFileSync(path, 'utf8'), beforeText, 'sanity: the file must have changed')

    assert.equal(store.repo.checkout({ path, sha: shaBefore }), true)
    assert.equal(readFileSync(path, 'utf8'), beforeText, 'checkout must restore it byte for byte')
  })

  test('拒绝撤回结构段（不许用撤回绕开结构约束）', () => {
    const { store } = makeStore()
    const doc = makeDoc(store, '结构测试', '## A\n\n内容。')

    for (const section of ['内容简介', '文档关系', '编辑历史', '元评论', '文件状态']) {
      assert.throws(
        () => store.mutate({ doc_id: doc.doc_id, operation: 'retract', payload: { path: [section] } }),
        (error) => {
          assert.match(String(/** @type {any} */ (error).message), /structural section|no passage matching/)
          return true
        },
        `retracting ${section} must be refused`,
      )
    }
  })

  test('找不到段落 → NOT_FOUND，不写坏文档', () => {
    const { store, root } = makeStore()
    const doc = makeDoc(store, '不存在测试', '## A\n\n内容。')
    const path = join(root, `${doc.doc_id}.md`)
    const before = readFileSync(path, 'utf8')

    assert.throws(
      () => store.mutate({ doc_id: doc.doc_id, operation: 'retract', payload: { path: ['不存在'] } }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_NOT_FOUND')
        return true
      },
    )
    assert.equal(readFileSync(path, 'utf8'), before, 'a failed retract must not touch the file')
  })
})

describe('move：原子移动 + 改写入边', () => {
  /**
   * 造一份"引用别处"的文档。
   *
   * @param {DocStore} store
   * @param {string} title
   * @param {string} target 项目根相对路径
   * @param {string} [ownPath]
   */
  function makeReferrer(store, root, title, target, ownPath) {
    const doc = makeDoc(store, title, '正文。', ownPath === undefined ? {} : { path: ownPath })
    // 语义目录布局（U-DOC-06）之后，位置由 `path` 决定 —— 不能自己拼
    // `<root>/<docId>.md`：带 path 创建的文档已经落到子目录里了。
    const path = store.pathOf(doc.doc_id)
    assert.ok(path !== undefined, 'the document must be locatable through the layout')
    const shaped = parseShapedDoc(readFileSync(path, 'utf8'))
    writeFileSync(
      path,
      renderShapedDoc({
        ...shaped,
        relations: [{ kind: '依赖', target, note: '被测入边' }],
      }),
      'utf8',
    )
    return doc
  }

  test('移动改 meta.path，并在**一次提交**里改完入边', () => {
    const projectRoot = join(base, 'proj')
    mkdirSync(projectRoot, { recursive: true })
    const { store, root } = makeStore({ projectRoot })

    const target = makeDoc(store, '被移动的文档', '正文。', { path: '.level-memory/build/工具链.md' })
    makeReferrer(store, root, '引用者', '.level-memory/build/工具链.md', '.level-memory/onboarding/新同事.md')

    const commitsBefore = store.repo.log().length
    const result = store.move({ doc_id: target.doc_id, to: '.level-memory/toolchain/工具链.md' })

    assert.equal(result.from, '.level-memory/build/工具链.md')
    assert.equal(result.to, '.level-memory/toolchain/工具链.md')
    assert.equal(result.rewroteInbound, 1, 'the referrer must have been rewritten')
    assert.equal(store.repo.log().length, commitsBefore + 1, 'move must be exactly one commit')

    // 被移动文档记下了新地址
    const moved = store.read(target.doc_id)
    assert.equal(moved.shaped.meta.path, '.level-memory/toolchain/工具链.md')

    // 入边已改写
    const referrer = store.list().find((entry) => entry.title === '引用者')
    const referrerShaped = store.read(referrer.doc_id).shaped
    assert.equal(referrerShaped.relations[0].target, '.level-memory/toolchain/工具链.md')
    assert.equal(referrerShaped.history[0].op, 'move-inbound', 'the rewritten document must record why it changed')
  })

  test('入边写法不一致也能对上（`./` 与反斜杠）', () => {
    const projectRoot = join(base, 'proj2')
    mkdirSync(projectRoot, { recursive: true })
    const { store, root } = makeStore({ projectRoot, name: 'docs2' })

    const target = makeDoc(store, '目标二', '正文。', { path: '.level-memory/a.md' })
    const referrer = makeReferrer(store, root, '引用者二', './.level-memory\\a.md', '.level-memory/b.md')

    const result = store.move({ doc_id: target.doc_id, to: '.level-memory/c.md' })
    assert.equal(result.rewroteInbound, 1, 'normalized comparison must catch ./ and backslashes')

    const shaped = parseShapedDoc(readFileSync(store.pathOf(referrer.doc_id), 'utf8'))
    assert.equal(shaped.relations[0].target, '.level-memory/c.md')
  })

  test('没有 projectRoot → **拒绝，不猜**', () => {
    const { store } = makeStore()
    const doc = makeDoc(store, '无项目根', '正文。', { path: '.level-memory/a.md' })

    assert.throws(
      () => store.move({ doc_id: doc.doc_id, to: '.level-memory/b.md' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_INVALID_REQUEST')
        assert.match(String(/** @type {any} */ (error).message), /without `projectRoot`/)
        return true
      },
    )
  })

  test('文档没有逻辑路径 → 拒绝并说清怎么补', () => {
    const projectRoot = join(base, 'proj3')
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: 'docs3' })
    const doc = makeDoc(store, '没有路径', '正文。')

    assert.throws(
      () => store.move({ doc_id: doc.doc_id, to: '.level-memory/x.md' }),
      (error) => {
        assert.match(String(/** @type {any} */ (error).message), /no logical path/)
        return true
      },
    )
  })

  test('**失败整体回滚**：入边改写途中断掉时，文件全部保持原样', () => {
    const projectRoot = join(base, 'proj4')
    mkdirSync(projectRoot, { recursive: true })
    const { store, root } = makeStore({ projectRoot, name: 'docs4' })

    const target = makeDoc(store, '回滚目标', '正文。', { path: '.level-memory/a.md' })
    const referrer = makeReferrer(store, root, '回滚引用者', '.level-memory/a.md', '.level-memory/b.md')

    const targetPath = store.pathOf(target.doc_id)
    const referrerPath = store.pathOf(referrer.doc_id)
    const targetBefore = readFileSync(targetPath, 'utf8')
    const referrerBefore = readFileSync(referrerPath, 'utf8')
    const headBefore = store.repo.head()

    // 让**提交**这一步失败：提交是流程的最后一步，此刻两个文件都已经被改写
    // —— 正好用来检验回滚是否真的把它们都恢复了。
    //
    // 为什么不改成"删文件/改权限"来制造失败：那些会让失败发生在写入**之前**，
    // 回滚代码根本不会被执行，测试就成了假的（通过但什么都没验证）。
    const realCommit = store.repo.commit
    store.repo.commit = () => {
      throw new Error('simulated commit explosion')
    }

    assert.throws(() => store.move({ doc_id: target.doc_id, to: '.level-memory/z.md' }), /simulated commit explosion/)

    store.repo.commit = realCommit
    assert.equal(readFileSync(targetPath, 'utf8'), targetBefore, 'the moved document must be rolled back')
    assert.equal(readFileSync(referrerPath, 'utf8'), referrerBefore, 'the rewritten referrer must be rolled back')
    assert.equal(store.repo.head(), headBefore, 'no new commit may exist after a failed move')
  })

  test('目标与源相同 → 空操作（不产生提交）', () => {
    const projectRoot = join(base, 'proj5')
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: 'docs5' })
    const doc = makeDoc(store, '同路径', '正文。', { path: '.level-memory/a.md' })

    const commitsBefore = store.repo.log().length
    const result = store.move({ doc_id: doc.doc_id, to: './.level-memory/a.md' })
    assert.equal(result.rewroteInbound, 0)
    assert.equal(store.repo.log().length, commitsBefore, 'a no-op move must not commit')
  })

  test('返回 pendingMemoryUpdates（记忆侧的路径改写留给 service）', () => {
    const projectRoot = join(base, 'proj6')
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: 'docs6' })
    const doc = makeDoc(store, '待办记忆', '正文。', { path: '.level-memory/a.md' })

    const result = store.move({ doc_id: doc.doc_id, to: '.level-memory/b.md' })
    assert.deepEqual(result.pendingMemoryUpdates, [
      { doc_id: doc.doc_id, from: '.level-memory/a.md', to: '.level-memory/b.md' },
    ])
  })
})

describe('create({ path })：逻辑路径的入口与校验', () => {
  test('给了 path → 写进 frontmatter，read 能取到', () => {
    const { store } = makeStore()
    const doc = store.create({ title: '带路径', body: '正文。', path: 'build/构建约定.md' })
    const shaped = store.read(doc.doc_id).shaped
    assert.equal(shaped.meta.path, 'build/构建约定.md')
  })

  test('归一化：反斜杠、`./`、重复斜杠都收', () => {
    const { store } = makeStore()
    const doc = store.create({ title: '归一化路径', body: '正文。', path: './build\\\\工具链//构建.md' })
    assert.equal(store.read(doc.doc_id).shaped.meta.path, 'build/工具链/构建.md')
  })

  test('**端到端**：create({path}) → move → 成功且只多一个提交', () => {
    const projectRoot = join(base, 'proj-e2e')
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: 'docs-e2e' })

    // 这一条就是"有实现但走不到"的判据：按**真实用法**创建（带 path），
    // 然后移动。若 create 不收 path，这里会直接撞上"没有逻辑路径"。
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })
    const before = store.repo.log().length

    const result = store.move({ doc_id: doc.doc_id, to: 'toolchain/构建约定.md' })

    assert.equal(result.from, 'build/构建约定.md')
    assert.equal(result.to, 'toolchain/构建约定.md')
    assert.equal(store.repo.log().length, before + 1, 'move must be exactly one commit')
    assert.equal(store.read(doc.doc_id).shaped.meta.path, 'toolchain/构建约定.md')
  })

  test('拒绝绝对路径（POSIX 与 Windows 盘符）', () => {
    const { store } = makeStore()
    for (const path of ['/etc/x.md', 'C:\\\\x.md', 'D:/x.md']) {
      assert.throws(
        () => store.create({ title: `绝对-${path}`, body: 'x', path }),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, 'E_INVALID_REQUEST')
          assert.match(String(/** @type {any} */ (error).message), /relative to the project root/)
          return true
        },
        `absolute path ${path} must be rejected`,
      )
    }
  })

  test('拒绝 `..` 越界', () => {
    const { store } = makeStore()
    assert.throws(
      () => store.create({ title: '越界', body: 'x', path: '../../outside.md' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_INVALID_REQUEST')
        assert.match(String(/** @type {any} */ (error).message), /must not escape the project root/)
        return true
      },
    )
  })

  test('拒绝空串 / 只有空白（"给了但没设"必须报错）', () => {
    const { store } = makeStore()
    for (const path of ['', '   ', String.fromCharCode(9)]) {
      assert.throws(
        () => store.create({ title: `空-${path.length}-${path.trim()}`, body: 'x', path }),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, 'E_INVALID_REQUEST')
          assert.match(String(/** @type {any} */ (error).message), /empty/)
          return true
        },
        `empty path ${JSON.stringify(path)} must be rejected`,
      )
    }
  })

  test('不传 path 仍能创建（向后兼容），且此时 move 拒绝', () => {
    const projectRoot = join(base, 'proj-compat')
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: 'docs-compat' })

    const doc = store.create({ title: '兼容', body: '正文。' })
    assert.equal(store.read(doc.doc_id).shaped.meta.path, undefined, 'no path must stay absent')

    assert.throws(
      () => store.move({ doc_id: doc.doc_id, to: 'x.md' }),
      (error) => {
        assert.match(String(/** @type {any} */ (error).message), /no logical path/)
        return true
      },
    )
  })

  test('非法 path 不留半成品：失败后没有文件、没有提交', () => {
    const { store, root } = makeStore({ name: 'docs-nofile' })
    const before = store.repo.log().length
    assert.throws(() => store.create({ title: '别留痕', body: 'x', path: '/abs/x.md' }))
    assert.equal(store.repo.log().length, before, 'a rejected create must not commit')
    assert.equal(existsSync(join(root, 'doc_别留痕.md')), false)
  })
})

describe('passages 不带状态（状态只从 resolve 取）', () => {
  test('**passages[i].state 是 undefined** —— 别指望它', () => {
    const { store } = makeStore()
    const doc = store.create({ title: '状态探测', body: '## A\n\n内容。' })
    const read = store.read(doc.doc_id)
    assert.ok(read.passages.length > 0)
    for (const passage of read.passages) {
      assert.equal(passage.state, undefined, 'passages must not carry an anchor state')
    }
  })

  test('状态只能从 resolve 取，且同一个片段对不同锚点可以是不同状态', () => {
    const { store } = makeStore()
    const doc = store.create({ title: '两锚点', body: '## A\n\n内容。' })
    const passage = store.read(doc.doc_id).passages.find((item) => item.path.join('/') === 'A')
    assert.ok(passage !== undefined)

    const exact = store.resolve({ doc: doc.doc_id, path: ['A'], hash: hashPassage(passage.text) })
    assert.equal(exact.state, 'exact')

    // 同一个片段，换一个不存在的哈希 → 变成 drifted（路径还在、内容对不上）。
    const drifted = store.resolve({ doc: doc.doc_id, path: ['A'], hash: 'ffffffffffffffff' })
    assert.equal(drifted.state, 'drifted')
  })
})