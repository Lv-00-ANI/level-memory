/**
 * `U-DOC-06`：语义目录布局。
 *
 * ## 这条测试守的是"文件在哪"这件事
 *
 * 布局之前，`<root>/<doc_id>.md` 是**唯一**答案，谁都能自己拼出来。
 * 布局之后位置由 `path` 决定，于是有两个新风险：
 *
 * | 风险 | 判据 |
 * |---|---|
 * | 清单成了新的单点 —— 丢了就找不到文件 | **删掉清单 / 写坏清单，`list` 与 `read` 仍然正确**（从目录树自愈） |
 * | "移动"只是改了字符串，文件没动 | **`move` 之后旧路径不存在、新路径存在、只 +1 提交** |
 *
 * 第一条是本任务最关键的设计要求：**清单是缓存，不是真相**。如果它不能自愈，
 * 那么"删一个 json 文件"就等于"所有文档消失"——这比平铺布局更糟。
 *
 * ## 为什么还要测"平铺兼容"
 *
 * 存量文档（没有 `path`）必须继续能读。它们的位置就是根目录，布局不该把它们
 * 赶到别处，也不该让它们读不出来。这条是**升级不破坏**的判据。
 *
 * @module test/contract/docs-layout.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DocStore } from '../../src/docs/store.js'
import { LAYOUT_FILE_NAME, createLayout, physicalRelOf } from '../../src/docs/layout.js'
import { parseShapedDoc, renderShapedDoc } from '../../src/docs/shape.js'
import { migrateLayout } from '../../scripts/migrate-docs-layout.mjs'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-layout-'))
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

describe('物理路径换算', () => {
  test('剥掉 `.level-memory/` 前缀（逻辑路径是项目根相对，磁盘上是文档根相对）', () => {
    assert.equal(physicalRelOf('.level-memory/build/工具链.md'), 'build/工具链.md')
    assert.equal(physicalRelOf('build/工具链.md'), 'build/工具链.md')
  })

  test('归一化反斜杠与 `./`', () => {
    assert.equal(physicalRelOf('.\\level-memory\\build\\x.md'), 'build/x.md')
    assert.equal(physicalRelOf('./build//x.md'), 'build/x.md')
  })

  test('**拒绝**绝对路径、`..`、非 markdown', () => {
    for (const bad of ['/etc/x.md', 'C:\\x.md', '\\\\server\\x.md', '../x.md', 'a/../../x.md', 'x.txt', '']) {
      assert.equal(physicalRelOf(bad), undefined, `must reject ${JSON.stringify(bad)}`)
    }
    assert.equal(physicalRelOf('.level-memory'), undefined, 'bare docs dir is not a document path')
  })
})

describe('布局生效', () => {
  test('带 path 创建 → 文件真的在 `<root>/build/构建约定.md`', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })

    assert.equal(existsSync(join(root, 'build', '构建约定.md')), true)
    assert.equal(existsSync(join(root, `${doc.doc_id}.md`)), false, 'must not also leave a flat copy')
    assert.equal(store.pathOf(doc.doc_id), join(root, 'build', '构建约定.md'))
  })

  test('往返：`read` 能找到，`list` 能列出且带对 path', () => {
    const { store } = makeStore()
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })

    const loaded = store.read(doc.doc_id)
    assert.ok(loaded !== undefined)
    assert.match(String(loaded.body), /正文/)

    const listed = store.list().find((entry) => entry.doc_id === doc.doc_id)
    assert.ok(listed !== undefined)
    assert.equal(listed.path, 'build/构建约定.md')
  })

  test('深目录（三层）也能创建与读取', () => {
    const { store } = makeStore()
    const doc = store.create({ title: '深层', body: '正文。', path: 'a/b/c/深层.md' })
    assert.ok(store.read(doc.doc_id) !== undefined)
    assert.equal(store.pathOf(doc.doc_id), join(base, 'docs', 'a', 'b', 'c', '深层.md'))
  })

  test('**版本快照与当前版本同目录**，不撒到根', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '构建约定', body: '第一版。', path: 'build/构建约定.md' })
    store.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { text: '第二段' } })

    const inDir = readdirSync(join(root, 'build'))
    assert.ok(inDir.some((name) => /\.v1\.md$/.test(name)), `snapshot must live beside the doc; got ${inDir.join(',')}`)
    const atRoot = readdirSync(root).filter((name) => /\.v\d+\.md$/.test(name))
    assert.deepEqual(atRoot, [], 'snapshots must not be scattered at the root')
  })
})

describe('清单是缓存：能从目录树自愈', () => {
  test('删掉清单 → `list`/`read`/`pathOf` 仍然正确，**但读不写盘**', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })
    assert.equal(existsSync(join(root, LAYOUT_FILE_NAME)), true)

    // 模拟"新进程 + 清单被删"：换一个 store 实例（内存缓存也没了）。
    rmSync(join(root, LAYOUT_FILE_NAME))
    const fresh = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })

    assert.ok(fresh.read(doc.doc_id) !== undefined, 'read must survive a missing manifest')
    const listed = fresh.list().find((entry) => entry.doc_id === doc.doc_id)
    assert.ok(listed !== undefined, 'list must survive a missing manifest')
    assert.ok(fresh.pathOf(doc.doc_id) !== undefined, 'pathOf must survive a missing manifest')

    // **读不该有副作用**：三次读之后清单仍然不存在。
    // 早先 `rebuild()` 无条件 `save()`，于是"删清单后读一次它就回来了" ——
    // 那是读操作偷偷改磁盘，而且会在文档仓库里留下一个未跟踪文件。
    assert.equal(existsSync(join(root, LAYOUT_FILE_NAME)), false, 'reads must not write the manifest')

    // 持久化发生在**下一次写入**。
    fresh.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { text: '再补一句' } })
    assert.equal(existsSync(join(root, LAYOUT_FILE_NAME)), true, 'a write must persist the manifest')
    const parsed = JSON.parse(readFileSync(join(root, LAYOUT_FILE_NAME), 'utf8'))
    assert.equal(parsed.entries[doc.doc_id], 'build/构建约定.md')
  })

  test('清单损坏（非法 JSON）→ 自愈，不抛死', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })

    writeFileSync(join(root, LAYOUT_FILE_NAME), '{ this is not json ', 'utf8')
    const fresh = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    assert.ok(fresh.read(doc.doc_id) !== undefined)
    assert.equal(fresh.list().length >= 1, true)
  })

  test('清单里出现**越界路径** → 查找时忽略那一条（清单是磁盘文件，可能被手改）', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })

    writeFileSync(
      join(root, LAYOUT_FILE_NAME),
      JSON.stringify({ version: 1, entries: { [doc.doc_id]: '../../etc/passwd', evil: '../../../x.md' } }),
      'utf8',
    )
    const fresh = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })

    // 越界条目被丢弃 → 走目录扫描找回真实位置。**读不写盘**，所以磁盘上那份
    // 手改的清单此刻仍是原样（这是预期的：读没有副作用）。
    assert.ok(fresh.read(doc.doc_id) !== undefined, 'an out-of-bounds entry must not hide the real file')
    assert.equal(fresh.pathOf(doc.doc_id), join(root, 'build', '构建约定.md'))

    // 下一次写入才重写清单，越界条目被清掉。
    fresh.mutate({ doc_id: doc.doc_id, operation: 'append', payload: { text: '补一句' } })
    const manifest = JSON.parse(readFileSync(join(root, LAYOUT_FILE_NAME), 'utf8'))
    for (const rel of Object.values(manifest.entries)) {
      assert.equal(String(rel).includes('..'), false, `manifest must never keep ${rel}`)
    }
    assert.equal(manifest.entries[doc.doc_id], 'build/构建约定.md')
  })

  test('清单指向不存在的文件 → 丢掉该条并重建', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '构建约定', body: '正文。', path: 'build/构建约定.md' })

    writeFileSync(
      join(root, LAYOUT_FILE_NAME),
      JSON.stringify({ version: 1, entries: { [doc.doc_id]: 'ghost/不存在.md' } }),
      'utf8',
    )
    const fresh = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    assert.ok(fresh.read(doc.doc_id) !== undefined, 'a stale entry must not hide the real file')
  })
})

describe('move 现在真的搬文件', () => {
  test('旧路径消失、新路径存在、只 +1 提交、入边已改', () => {
    const projectRoot = join(base, 'proj')
    mkdirSync(projectRoot, { recursive: true })
    const { store, root } = makeStore({ projectRoot })

    const target = store.create({ title: '被移动的文档', body: '正文。', path: 'build/工具链.md' })
    const oldPath = join(root, 'build', '工具链.md')
    assert.equal(existsSync(oldPath), true)

    // 造一个引用者（直接改它的文档关系段）。
    const referrer = store.create({ title: '引用者', body: '正文。', path: 'onboarding/新同事.md' })
    const referrerPath = store.pathOf(referrer.doc_id)
    const shaped = parseShapedDoc(readFileSync(referrerPath, 'utf8'))
    writeFileSync(
      referrerPath,
      renderShapedDoc({ ...shaped, relations: [{ kind: '依赖', target: 'build/工具链.md', note: '入边' }] }),
      'utf8',
    )

    const commitsBefore = store.repo.log().length
    const result = store.move({ doc_id: target.doc_id, to: 'toolchain/工具链.md' })

    assert.equal(result.rewroteInbound, 1)
    assert.equal(store.repo.log().length, commitsBefore + 1, 'move must be exactly one commit')
    assert.equal(existsSync(oldPath), false, 'the old path must be gone')
    assert.equal(existsSync(join(root, 'toolchain', '工具链.md')), true, 'the new path must exist')
    assert.equal(store.read(target.doc_id).shaped.meta.path, 'toolchain/工具链.md')
    assert.equal(store.read(referrer.doc_id).shaped.relations[0].target, 'toolchain/工具链.md')
  })

  test('**失败整体回滚**：提交失败时文件回到原位、正文不变', () => {
    const projectRoot = join(base, 'proj-rollback')
    mkdirSync(projectRoot, { recursive: true })
    const { store, root } = makeStore({ projectRoot, name: 'docs-rb' })

    const doc = store.create({ title: '回滚目标', body: '原始正文。', path: 'build/回滚.md' })
    const oldPath = join(root, 'build', '回滚.md')
    const before = readFileSync(oldPath, 'utf8')

    const originalCommit = store.repo.commit
    // **必须让它抛出**（而不是返回 `committed:false`）。
    //
    // 提交失败在正常路径上是"降级"而非异常（markdown 是真相，git 只是历史）。
    // 但这里要验的是**回滚**：回滚只在异常路径上执行。若用返回值模拟失败，
    // 回滚代码根本不会跑 —— 测试会绿，却什么都没验证。
    store.repo.commit = () => {
      throw new Error('injected commit explosion')
    }
    try {
      assert.throws(() => store.move({ doc_id: doc.doc_id, to: 'toolchain/回滚.md' }), /injected commit explosion/)
    } finally {
      store.repo.commit = originalCommit
    }

    assert.equal(existsSync(oldPath), true, 'the file must be back at its original path')
    assert.equal(readFileSync(oldPath, 'utf8'), before, 'the original bytes must be intact')
    assert.equal(existsSync(join(root, 'toolchain', '回滚.md')), false, 'the new location must not be left behind')
  })

  test('目标位置被别的文档占着 → 拒绝，且不动任何文件', () => {
    const projectRoot = join(base, 'proj-conflict')
    mkdirSync(projectRoot, { recursive: true })
    const { store, root } = makeStore({ projectRoot, name: 'docs-cf' })

    store.create({ title: '占位者', body: '正文。', path: 'toolchain/工具链.md' })
    const mover = store.create({ title: '要移动的', body: '正文。', path: 'build/工具链.md' })
    const moverPath = store.pathOf(mover.doc_id)
    const before = readFileSync(moverPath, 'utf8')

    assert.throws(
      () => store.move({ doc_id: mover.doc_id, to: 'toolchain/工具链.md' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_LABEL_CONFLICT')
        return true
      },
    )
    assert.equal(readFileSync(moverPath, 'utf8'), before, 'a refused move must not touch the file')
  })
})

describe('入边的两种写法都必须认得（`move`）', () => {
  /**
   * 造一对文档，把 B 的「文档关系」写成给定的 targets，然后 move A。
   *
   * @param {string[]} targets
   * @returns {{ rewroteInbound: number, rewroteDocuments: number, after: string[] }}
   */
  function moveWithInbound(targets) {
    // `move` 需要 `projectRoot`：引用是项目根相对的，拿不到就**拒绝而不是猜**。
    const projectRoot = join(base, `proj-inbound-${targets.length}-${Math.random().toString(16).slice(2)}`)
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: `docs-inbound-${Math.random().toString(16).slice(2)}` })
    const a = store.create({ title: 'A文档', body: 'A 正文', path: 'a/A.md' })
    const b = store.create({ title: 'B文档', body: 'B 正文', path: 'b/B.md' })

    const bPath = store.pathOf(b.doc_id)
    const shaped = parseShapedDoc(readFileSync(bPath, 'utf8'))
    writeFileSync(
      bPath,
      renderShapedDoc({
        ...shaped,
        relations: targets.map((target, index) => ({ kind: '依赖', target, note: `n${index}` })),
      }),
      'utf8',
    )

    const result = store.move({ doc_id: a.doc_id, to: 'c/A.md' })
    const after = store.read(b.doc_id).shaped.relations.map((relation) => relation.target)
    return { rewroteInbound: result.rewroteInbound, rewroteDocuments: result.rewroteDocuments ?? -1, after }
  }

  test('**项目根相对**（`.level-memory/a/A.md`，设计 §5.1 的规定写法）必须能改', () => {
    const result = moveWithInbound(['.level-memory/a/A.md'])
    assert.equal(result.rewroteInbound, 1)
    assert.deepEqual(result.after, ['.level-memory/c/A.md'], 'the project-root prefix must be preserved')
  })

  test('文档根相对（`a/A.md`）仍然能改（不许为了修上一条而破坏这条）', () => {
    const result = moveWithInbound(['a/A.md'])
    assert.equal(result.rewroteInbound, 1)
    assert.deepEqual(result.after, ['c/A.md'], 'no prefix must be invented')
  })

  test('同一份文档里**两种写法都有** → 两条都改，计数是**条数**', () => {
    const result = moveWithInbound(['.level-memory/a/A.md', 'a/A.md'])
    assert.equal(result.rewroteInbound, 2, 'rewroteInbound counts relations, not documents')
    assert.equal(result.rewroteDocuments, 1, 'but only one document was touched')
    assert.deepEqual(result.after, ['.level-memory/c/A.md', 'c/A.md'])
  })

  test('反斜杠写法（`.level-memory\\a\\A.md`）也认；写回统一用正斜杠', () => {
    const result = moveWithInbound(['.level-memory\\a\\A.md'])
    assert.equal(result.rewroteInbound, 1)
    // 只保留"前缀有无"，不做"还原反斜杠"——`\` 在 markdown 里是转义字符，
    // 写回反斜杠反而可能把链接写坏。
    assert.deepEqual(result.after, ['.level-memory/c/A.md'])
  })

  test('指向别处的入边**不许动**（不猜）', () => {
    const result = moveWithInbound(['z/Z.md', 'https://example.com/x.md'])
    assert.equal(result.rewroteInbound, 0)
    assert.deepEqual(result.after, ['z/Z.md', 'https://example.com/x.md'])
  })

  test('`create({ path: ".level-memory/a/A.md" })` 被接受，且与 `list()` 读数一致', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '带前缀', body: '正文。', path: '.level-memory/build/带前缀.md' })

    // 原样保存（不擅自改成文档根相对），于是 `list()` 报出的就是用户写的那串。
    assert.equal(store.read(doc.doc_id).shaped.meta.path, '.level-memory/build/带前缀.md')
    assert.equal(store.list().find((entry) => entry.doc_id === doc.doc_id).path, '.level-memory/build/带前缀.md')
    // 磁盘位置只落一层：`<root>/build/…`，不会多套一个 `.level-memory`。
    assert.equal(store.pathOf(doc.doc_id), join(root, 'build', '带前缀.md'))
    assert.equal(existsSync(join(root, '.level-memory')), false)
  })
})

describe('冲突拒绝：两份文档不能指向同一个文件', () => {
  test('第二个 create 同 path → 报错且不留半成品', () => {
    const { store, root } = makeStore()
    store.create({ title: '文档甲', body: '正文。', path: 'build/共享.md' })
    const filesBefore = readdirSync(join(root, 'build'))

    assert.throws(
      () => store.create({ title: '文档乙', body: '正文。', path: 'build/共享.md' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_LABEL_CONFLICT')
        return true
      },
    )
    assert.deepEqual(readdirSync(join(root, 'build')), filesBefore, 'no partial file may be left')
  })

  test('磁盘上已有同名文件（清单不知情）→ 拒绝覆盖', () => {
    const { store, root } = makeStore()
    mkdirSync(join(root, 'build'), { recursive: true })
    writeFileSync(join(root, 'build', '别人放的.md'), '手工放的文件\n', 'utf8')

    assert.throws(
      () => store.create({ title: '抢名', body: '正文。', path: 'build/别人放的.md' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_LABEL_CONFLICT')
        return true
      },
    )
    assert.equal(readFileSync(join(root, 'build', '别人放的.md'), 'utf8'), '手工放的文件\n')
  })

  test('清单里已登记、但文件被手工删掉 → 仍然拒绝别人占用这个位置', () => {
    const { store, root } = makeStore()
    const owner = store.create({ title: '原主', body: '正文。', path: 'build/位置.md' })

    // 模拟"用户手工删了文件"：清单还在，磁盘空了。
    rmSync(join(root, 'build', '位置.md'))

    assert.throws(
      () => store.create({ title: '后来者', body: '正文。', path: 'build/位置.md' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_LABEL_CONFLICT')
        assert.match(String(/** @type {any} */ (error).message), new RegExp(owner.doc_id))
        return true
      },
      'a stale manifest entry must still reserve the path — otherwise two documents silently share one file',
    )
  })
})

describe('平铺兼容（升级不破坏）', () => {
  test('不带 path 创建 → 仍在根目录平铺，且可读', () => {
    const { store, root } = makeStore()
    const doc = store.create({ title: '没有地址', body: '正文。' })

    assert.equal(existsSync(join(root, `${doc.doc_id}.md`)), true, 'no-path documents stay flat')
    assert.ok(store.read(doc.doc_id) !== undefined)
    assert.ok(store.list().some((entry) => entry.doc_id === doc.doc_id))
  })

  test('平铺文档与新布局文档**共存**，`list` 两份都在', () => {
    const { store } = makeStore()
    const flat = store.create({ title: '平铺的', body: '正文。' })
    const nested = store.create({ title: '带目录的', body: '正文。', path: 'build/带目录的.md' })

    const ids = store.list().map((entry) => entry.doc_id)
    assert.ok(ids.includes(flat.doc_id))
    assert.ok(ids.includes(nested.doc_id))
  })

  test('没有 path 的文档 `move` 仍被拒绝', () => {
    const projectRoot = join(base, 'proj-nopath')
    mkdirSync(projectRoot, { recursive: true })
    const { store } = makeStore({ projectRoot, name: 'docs-np' })
    const doc = store.create({ title: '没有地址二', body: '正文。' })

    assert.throws(() => store.move({ doc_id: doc.doc_id, to: 'x/y.md' }), /no logical path/)
  })
})

describe('迁移工具', () => {
  test('默认预演不动文件；`--apply` 真搬；再跑幂等', () => {
    const root = join(base, 'migrate-docs')
    mkdirSync(root, { recursive: true })
    const store = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    const doc = store.create({ title: '待迁移', body: '正文。', path: 'build/待迁移.md' })

    // 手工把它"退回"平铺：模拟布局生效之前的存量文档。
    const flat = join(root, `${doc.doc_id}.md`)
    mkdirSync(join(root, 'build'), { recursive: true })
    const nested = join(root, 'build', '待迁移.md')
    writeFileSync(flat, readFileSync(nested, 'utf8'), 'utf8')
    rmSync(nested)

    const dry = migrateLayout({ root, apply: false, json: true })
    assert.equal(dry.migrated, 1)
    assert.equal(existsSync(flat), true, 'dry-run must not move anything')
    assert.equal(existsSync(nested), false)

    const applied = migrateLayout({ root, apply: true, json: true })
    assert.equal(applied.migrated, 1)
    assert.equal(existsSync(flat), false, 'the flat file must be gone after apply')
    assert.equal(existsSync(nested), true, 'the document must be at its semantic location')

    const again = migrateLayout({ root, apply: true, json: true })
    assert.equal(again.migrated, 0, 'migration must be idempotent')
    assert.equal(again.failed, 0)
  })

  test('没有 `path` 的平铺文档不被搬（那是它的正确位置）', () => {
    const root = join(base, 'migrate-nopath')
    mkdirSync(root, { recursive: true })
    const store = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    const doc = store.create({ title: '无路径', body: '正文。' })

    const result = migrateLayout({ root, apply: true, json: true })
    assert.equal(result.migrated, 0)
    assert.equal(existsSync(join(root, `${doc.doc_id}.md`)), true)
  })

  test('迁移后 `read` 仍然正确', () => {
    const root = join(base, 'migrate-read')
    mkdirSync(root, { recursive: true })
    const store = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    const doc = store.create({ title: '迁移后可读', body: '唯一正文。', path: 'deep/a/b/迁移后可读.md' })

    // 退回平铺
    const nested = join(root, 'deep', 'a', 'b', '迁移后可读.md')
    const flat = join(root, `${doc.doc_id}.md`)
    writeFileSync(flat, readFileSync(nested, 'utf8'), 'utf8')
    rmSync(nested)

    migrateLayout({ root, apply: true, json: true })

    const fresh = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    const loaded = fresh.read(doc.doc_id)
    assert.ok(loaded !== undefined)
    assert.match(String(loaded.body), /唯一正文/)
    assert.equal(loaded.shaped.meta.path, 'deep/a/b/迁移后可读.md')
  })
})

describe('createLayout 的读数', () => {
  test('全新目录：`absent`；创建后 `ok`', () => {
    const root = join(base, 'state')
    mkdirSync(root, { recursive: true })
    const layout = createLayout({ root })
    assert.equal(layout.state().state, 'absent')
    const store = new DocStore({ root, now: () => '2026-10-28T00:00:00.000Z' })
    store.create({ title: '读数', body: '正文。', path: 'a/读数.md' })
    assert.equal(store.layout.state().state, 'ok')
    assert.equal(store.layout.state().entries, 1)
  })
})