/**
 * 文档写入的并发校验（P1-3）。
 *
 * ## 这个文件要钉住什么
 *
 * `docs/store.js` 的写入原来是「原子写」但**不防覆盖**：两个写者各自读到
 * version 3、各自算出 version 4、各自写入 —— 后写者赢，前写者的增量
 * **无声消失**。
 *
 * `VERSION_CONFLICT` 这个错误码早就定义了，但**从未被抛出**。这次把它接上。
 *
 * ## 必须诚实的地方
 *
 * 这是**乐观**并发控制，不是原子 CAS：重读 version 与 `rename` 之间仍有
 * 一个微秒级窗口。所以下面同时有一条**记录残余风险**的用例，
 * 而不是假装已经解决（见 `docs/未完成清单.md` 的 `U-CAP-03`）。
 *
 * ## 三条不变量
 *
 * 1. 版本不符 → 抛 `VERSION_CONFLICT`
 * 2. 抛错时**什么都没写**（正文、版本、临时文件都不变）
 * 3. 盘上文件读不出来 → 也是冲突（宁可报错，不盲改）
 *
 * @module test/contract/docs-concurrency.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DocStore, docIdFromTitle } from '../../src/docs/store.js'
import { ERR, MemoryError } from '../../src/contract/errors.js'

/** @type {string} */
let root
/** @type {DocStore} */
let store

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-docs-conc-'))
  store = new DocStore({ root })
})

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/** 断言某个调用抛的是指定错误码。 */
function assertCode(fn, code) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, `期望抛 ${code}，实际没有抛错`)
  assert.ok(caught instanceof MemoryError, `期望 MemoryError，实际 ${caught?.constructor?.name}`)
  assert.equal(/** @type {any} */ (caught).code, code)
  return /** @type {any} */ (caught)
}

describe('VERSION_CONFLICT：版本不符必须抛，且什么都不写', () => {
  test('拿旧版本写 → 抛 VERSION_CONFLICT', () => {
    const created = store.create({ title: '构建约定', body: '一律 pnpm' })
    assert.equal(created.version, 1)

    // 第一个写者读到 version 1。
    const firstRead = store.read(created.doc_id)
    assert.equal(firstRead?.version, 1)

    // 第二个写者抢先写，版本推到 2。
    store.mutate({
      doc_id: created.doc_id,
      operation: 'append',
      payload: { text: '第二个写者的内容' },
      actor: 'writer-b',
    })
    assert.equal(store.read(created.doc_id)?.version, 2)

    // 第一个写者仍然以为自己看到的是 version 1 —— 必须被拦下。
    const error = assertCode(
      () =>
        store.mutate({
          doc_id: created.doc_id,
          operation: 'append',
          payload: { text: '第一个写者的内容' },
          actor: 'writer-a',
          expected_version: 1,
        }),
      ERR.VERSION_CONFLICT,
    )
    assert.equal(error.details.expected_version, 1)
    assert.equal(error.details.actual_version, 2)
  })

  test('抛错时正文一个字都没变（前一个写者的增量不会消失）', () => {
    const created = store.create({ title: '排序规则', body: '按时间倒序' })
    store.mutate({
      doc_id: created.doc_id,
      operation: 'append',
      payload: { text: '第二个写者的段落' },
    })
    const before = readFileSync(join(root, `${created.doc_id}.md`), 'utf8')

    assertCode(
      () =>
        store.mutate({
          doc_id: created.doc_id,
          operation: 'append',
          payload: { text: '第一个写者的段落' },
          expected_version: 1,
        }),
      ERR.VERSION_CONFLICT,
    )

    const after = readFileSync(join(root, `${created.doc_id}.md`), 'utf8')
    assert.equal(after, before, '冲突时文件必须逐字节不变')
    assert.ok(!after.includes('第一个写者的段落'))
    assert.ok(after.includes('第二个写者的段落'))
  })

  test('抛错时不留下临时文件', () => {
    const created = store.create({ title: '临时文件', body: '正文' })
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'B' } })

    assertCode(
      () => store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'A' }, expected_version: 1 }),
      ERR.VERSION_CONFLICT,
    )

    const leftovers = readdirSync(root).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], `冲突时不该写临时文件，实际留下：${leftovers.join(', ')}`)
  })

  test('版本匹配时正常写入（校验不能误伤正常路径）', () => {
    const created = store.create({ title: '正常路径', body: '初稿' })
    const result = store.mutate({
      doc_id: created.doc_id,
      operation: 'append',
      payload: { text: '追加' },
      expected_version: 1,
    })
    assert.equal(result.version, 2)
    assert.equal(store.read(created.doc_id)?.version, 2)
  })

  test('不给 expected_version 时用刚读到的版本（默认也能挡住并发）', () => {
    const created = store.create({ title: '默认校验', body: '初稿' })
    // mutate 内部先 read 拿版本再写，所以两个**串行**调用不会冲突。
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'A' } })
    store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'B' } })
    assert.equal(store.read(created.doc_id)?.version, 3)
  })
})

describe('盘上文件读不出来 → 也当冲突（不盲改）', () => {
  test('文件被外部改坏 → 抛 VERSION_CONFLICT 而不是覆盖它', () => {
    const created = store.create({ title: '会被改坏', body: '正文' })
    const path = join(root, `${created.doc_id}.md`)
    // 抹掉 frontmatter 分隔符，让 parseDocText 读不出来。
    writeFileSync(path, '这不是一个合法的文档文件\n', 'utf8')

    const error = assertCode(
      () => store.mutate({ doc_id: created.doc_id, operation: 'append', payload: { text: 'A' } }),
      ERR.VERSION_CONFLICT,
    )
    assert.equal(error.details.actual_version, null)
    assert.match(error.message, /cannot be read/i)

    // 文件仍是那个坏掉的样子 —— 没有被静默重写。
    assert.equal(readFileSync(path, 'utf8'), '这不是一个合法的文档文件\n')
  })
})

describe('create 的竞态：expectedVersion 0', () => {
  test('同一标题再创建 → 仍然报 LABEL_CONFLICT（第一道防线）', () => {
    store.create({ title: '唯一标题', body: 'A' })
    assertCode(() => store.create({ title: '唯一标题', body: 'B' }), ERR.LABEL_CONFLICT)
  })

  test('绕过 LABEL_CONFLICT 检查的竞态由 expectedVersion 兜住', () => {
    // 模拟竞态：`existsSync` 检查时文件还不在，但写入前另一个写者创建了它。
    // 直接调私有写入路径做不到，所以这里用"手工放一个文件"模拟"检查之后才出现"。
    const docId = docIdFromTitle('竞态标题')
    // 先让 store 认为不存在（此刻确实不存在），然后抢在创建前放一个文件。
    const store2 = new DocStore({
      root,
      // now() 被调用时顺手把文件放进去——精确模拟"检查之后、写入之前"。
      now: () => {
        writeFileSync(
          join(root, `${docId}.md`),
          ['---', `doc_id: ${docId}`, 'title: 竞态标题', 'version: 7', 'created_at: 2026-01-01T00:00:00.000Z', 'updated_at: 2026-01-01T00:00:00.000Z', '---', '', '# 竞态标题', '', '别人写的', ''].join('\n'),
          'utf8',
        )
        return '2026-10-27T00:00:00.000Z'
      },
    })
    const error = assertCode(() => store2.create({ title: '竞态标题', body: '我写的' }), ERR.VERSION_CONFLICT)
    assert.equal(error.details.expected_version, 0)
    assert.equal(error.details.actual_version, 7)
    // 别人那份没被覆盖。
    assert.ok(readFileSync(join(root, `${docId}.md`), 'utf8').includes('别人写的'))
  })
})

describe('残余风险要写在测试里，而不是假装已经解决', () => {
  test('这是乐观控制：重读与 rename 之间仍有窗口', () => {
    // 这条用例**不测**那个窗口（单进程下构造不出来），它存在的目的是
    // 把"我们只做到这一步"变成可执行文档的一部分。
    //
    // 真正消除窗口需要 OS 级文件锁（flock / LockFileEx），
    // 而本项目的默认档是零依赖 + 单进程。见 docs/未完成清单.md 的 U-CAP-03。
    const created = store.create({ title: '残余风险', body: 'A' })
    assert.equal(existsSync(join(root, `${created.doc_id}.md`)), true)
    // 已知残余：若两个**进程**在 #onDiskVersion 与 renameSync 之间同时写，
    // 后写者仍会覆盖。这一条是记录，不是断言修复。
    assert.ok(true)
  })
})
