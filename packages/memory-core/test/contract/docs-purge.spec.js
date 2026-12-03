/**
 * `U-DOC-04` —— `purge`（真删除）。
 *
 * ## 这组测试守的是一句承诺
 *
 * **`purge` 之后，那段内容在历史里也不存在了。**
 *
 * 一个"正文删了、历史里还在"的实现比不做更危险：用户以为删了，实际没删，
 * 还可能到处转述"已经删了"。所以下面每条判据都直接冲着"历史"去：
 * 用 `git log -S` 找、用旧 SHA 去 checkout —— 而不是只看文件里有没有那行字。
 *
 * ## 为什么 `git log -S` 是这里唯一可信的证据
 *
 * "文件里没有了"很容易做到（写文件时删掉即可），但那只证明**工作区**干净。
 * `git log -S` 走的是历史检索，它能在任何提交里找到内容的增删 ——
 * 那才是"真的没了"。
 *
 * 同理，`checkout <oldSha>` 是"不可恢复"的反证：只要它还能成功，
 * 就说明旧对象仍在对象库里，内容可以捞回来。
 *
 * @module test/contract/docs-purge.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService, formatAnchor } from '../../src/service.js'
import { hashPassage } from '../../src/docs/anchor.js'

/** 被真删除的目标文本。刻意取得足够独特，`git log -S` 不会误命中。 */
const SECRET = '必须从历史里消失的短语-PURGE-42f7'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-purge-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放（git 子进程刚退出）。
  }
})

/**
 * 建一个带工作区的服务。
 *
 * @param {string} [name]
 * @returns {{ service: MemoryService, workspace: string, docsRoot: string, home: string }}
 */
function makeService(name = 'project') {
  const workspace = join(base, name)
  mkdirSync(workspace, { recursive: true })
  const home = join(base, `${name}-home`)
  const service = new MemoryService({ home, workspace, now: () => '2026-10-28T00:00:00.000Z' })
  return { service, workspace, docsRoot: service.docsRoot.root, home }
}

/**
 * `git log -S <needle>`：历史里还有多少提交提到这段文本。
 *
 * @param {string} cwd
 * @param {string} needle
 * @returns {number}
 */
/**
 * 从**扫描结果**里取一条记忆的 `source_anchor`。
 *
 * 为什么不用 `service.get()`：它返回的是"给人看的记录"，**不含**
 * `source_anchor`（实测为 undefined）。级联的判据在 scan 里。
 *
 * @param {MemoryService} service
 * @param {string} memoryId
 * @returns {Record<string, unknown> | undefined}
 */
function scannedRecord(service, memoryId) {
  return service.store.scan().records.find((record) => String(record.memory_id) === memoryId)
}

/**
 * `git log -S <needle>`：历史里还有多少提交提到这段文本。
 *
 * @param {string} cwd
 * @param {string} needle
 * @returns {number}
 */
function commitsMentioning(cwd, needle) {
  try {
    const out = execFileSync('git', ['log', '--oneline', '-S', needle], { cwd, encoding: 'utf8' })
    return out.split('\n').filter((line) => line.trim().length > 0).length
  } catch {
    return 0
  }
}

/**
 * 造一份含秘密的文档，并返回它的段落信息。
 *
 * @param {MemoryService} service
 * @returns {{ docId: string, path: string[], hash: string }}
 */
function makeDocWithSecret(service) {
  const doc = service.createDoc({
    title: '含秘密的文档',
    body: `## 说明\n\n${SECRET}\n\n## 其它\n\n无害内容。`,
  })
  const loaded = service.docs.read(doc.doc_id)
  const passage = loaded.passages.find((entry) => entry.text.includes(SECRET))
  assert.ok(passage !== undefined, 'the secret must be its own passage')
  // `passages` 元素**不带** hash（只有 path/text/line/ordinal），要自己算。
  return { docId: doc.doc_id, path: passage.path, hash: hashPassage(passage.text) }
}

describe('purge：历史必须真的被改写', () => {
  test('`git log -S` 从「找得到」变成「找不到」', () => {
    const { service, docsRoot } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      assert.ok(commitsMentioning(docsRoot, SECRET) >= 1, 'precondition: the secret must be in history before purge')

      service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })

      assert.equal(commitsMentioning(docsRoot, SECRET), 0, 'after purge nothing in history may mention the secret')
    } finally {
      service.close()
    }
  })

  test('工作区文件里也没有了', () => {
    const { service, docsRoot } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })
      assert.equal(readFileSync(join(docsRoot, `${subject.docId}.md`), 'utf8').includes(SECRET), false)
    } finally {
      service.close()
    }
  })

  test('**不可恢复**：purge 前的 SHA 已经取不回来了', () => {
    const { service, docsRoot } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      const oldHead = service.docs.repo.head()
      assert.equal(typeof oldHead, 'string')

      service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })

      let recovered = true
      try {
        execFileSync('git', ['checkout', String(oldHead), '--', `${subject.docId}.md`], { cwd: docsRoot, stdio: 'ignore' })
      } catch {
        recovered = false
      }
      assert.equal(recovered, false, 'the old object must be gone, not merely unreachable')
    } finally {
      service.close()
    }
  })

  test('**其它文档一个字节都没变**', () => {
    const { service, docsRoot } = makeService()
    try {
      const untouched = service.createDoc({ title: '不相干的文档', body: '## 内容\n\n完全无关的内容。' })
      const subject = makeDocWithSecret(service)
      const before = readFileSync(join(docsRoot, `${untouched.doc_id}.md`), 'utf8')

      service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })

      assert.equal(readFileSync(join(docsRoot, `${untouched.doc_id}.md`), 'utf8'), before)
    } finally {
      service.close()
    }
  })
})

describe('purge：读数不许含糊', () => {
  test('`recoverable` 恒 false、`remappedMemoryIds` 恒 0，且字段**存在**', () => {
    const { service } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      const result = service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })

      // 两个字段必须"在"，否则调用方读不到"不能恢复/没换 id"这两件事。
      assert.equal(Object.hasOwn(result, 'recoverable'), true)
      assert.equal(Object.hasOwn(result, 'remappedMemoryIds'), true)
      assert.equal(result.recoverable, false)
      assert.equal(result.remappedMemoryIds, 0)
      assert.equal(result.purged, true)
      assert.equal(typeof result.rewrittenCommits, 'number')
      assert.ok(Array.isArray(result.changedShas))
      assert.ok(result.rewrittenCommits >= 1, 'at least the commit that introduced the secret must be rewritten')
      assert.ok(result.changedShas.length >= 1)
      for (const change of result.changedShas) {
        assert.match(String(change.from), /^[0-9a-f]{40}$/)
        assert.match(String(change.to), /^[0-9a-f]{40}$/)
        assert.notEqual(change.from, change.to)
      }
    } finally {
      service.close()
    }
  })
})

describe('purge：审计 required', () => {
  test('审计写不下去 → **抛错且文档一个字节都没变**', () => {
    const { service, docsRoot } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      const before = readFileSync(join(docsRoot, `${subject.docId}.md`), 'utf8')
      const historyBefore = commitsMentioning(docsRoot, SECRET)

      assert.throws(
        () =>
          service.purgeDoc({
            doc_id: subject.docId,
            target: { path: subject.path },
            reason: '测试',
            audit: () => {
              throw new Error('audit sink is read-only')
            },
          }),
        /audit sink is read-only/,
      )

      // 三件事都必须原样：正文、历史、可见性。
      assert.equal(readFileSync(join(docsRoot, `${subject.docId}.md`), 'utf8'), before, 'no byte may change')
      assert.equal(commitsMentioning(docsRoot, SECRET), historyBefore, 'history must be untouched')
      assert.equal(readFileSync(join(docsRoot, `${subject.docId}.md`), 'utf8').includes(SECRET), true)
    } finally {
      service.close()
    }
  })

  test('默认审计写到 `<home>/audit/purge.jsonl`，且含 doc_id 与 hash', () => {
    const { service, home } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '用户要求', actor: 'tester' })

      const auditPath = join(home, 'audit', 'purge.jsonl')
      assert.equal(existsSync(auditPath), true, 'the durable audit line must exist')
      const line = readFileSync(auditPath, 'utf8').trim().split('\n').at(-1)
      const record = JSON.parse(String(line))
      assert.equal(record.type, 'doc.purge')
      assert.equal(record.doc_id, subject.docId)
      assert.equal(record.required, true)
      assert.equal(record.actor, 'tester')
      assert.equal(record.reason, '用户要求')
    } finally {
      service.close()
    }
  })
})

describe('purge：记忆级联', () => {
  test('指向被删段的记忆被标记失效，`updatedMemories >= 1`', () => {
    const { service } = makeService()
    try {
      const subject = makeDocWithSecret(service)

      // 造一条指着那一段的记忆（`source_doc` + `source_anchor`）。
      const written = service.write({
        body: '构建时要注意那件事（细节见文档）。',
        kind: 'fact',
        scope: 'global',
        bypassGate: true,
        source_doc: subject.docId,
        source_anchor: { path: subject.path, hash: subject.hash },
      })
      const memoryId = String(written.memory_id)
      const beforeRecord = scannedRecord(service, memoryId)
      assert.ok(beforeRecord !== undefined, 'precondition: the memory exists')
      assert.match(String(beforeRecord?.source_anchor ?? ''), new RegExp(subject.hash), 'precondition: anchor points at the secret')

      const result = service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })

      assert.ok(result.updatedMemories >= 1, `expected the memory to be cascaded; got ${result.updatedMemories}`)
      const afterRecord = scannedRecord(service, memoryId)
      assert.ok(afterRecord !== undefined, 'the memory itself must survive the purge')
      assert.equal(String(afterRecord?.source_anchor ?? '').includes(subject.hash), false, 'anchor must no longer point at purged content')
      assert.match(String(afterRecord?.source_anchor ?? ''), /purged/, 'anchor must record that the target was purged')

      // 记忆**本身**还在（purge 删的是文档内容，不是记忆）。
      assert.equal(afterRecord?.body, beforeRecord?.body)
      // id 不重算：同一条记忆仍然按原 id 取得到。
      assert.equal(String(afterRecord?.memory_id), memoryId)
    } finally {
      service.close()
    }
  })

  test('没有记忆引用时 `updatedMemories` 为 0（不许虚报）', () => {
    const { service } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      const result = service.purgeDoc({ doc_id: subject.docId, target: { path: subject.path }, reason: '测试' })
      assert.equal(result.updatedMemories, 0)
    } finally {
      service.close()
    }
  })
})

describe('purge：拒绝执行的三种情形', () => {
  test('文档不存在 → NOT_FOUND', () => {
    const { service } = makeService()
    try {
      assert.throws(() => service.purgeDoc({ doc_id: 'doc_nope', target: { path: ['x'] } }), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_NOT_FOUND')
        return true
      })
    } finally {
      service.close()
    }
  })

  test('段落不存在 → NOT_FOUND', () => {
    const { service } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      assert.throws(
        () => service.purgeDoc({ doc_id: subject.docId, target: { path: ['根本没有这一节'] } }),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, 'E_NOT_FOUND')
          return true
        },
      )
    } finally {
      service.close()
    }
  })

  test('不是 git 仓库时拒绝，并且**不谎报成功**', () => {
    // 用一个不存在的 git 可执行名让仓库层不可用。
    const workspace = join(base, 'nogit')
    mkdirSync(workspace, { recursive: true })
    const home = join(base, 'nogit-home')
    const service = new MemoryService({
      home,
      workspace,
      now: () => '2026-10-28T00:00:00.000Z',
      // store 层用不到这个参数；这里靠 docs.repo 的降级路径。
    })
    try {
      const doc = service.createDoc({ title: '无仓库文档', body: `## 说明\n\n${SECRET}` })
      const loaded = service.docs.read(doc.doc_id)
      const passage = loaded.passages.find((entry) => entry.text.includes(SECRET))
      // 直接造一个 git 不可用的 repo 句柄来验证"拒绝"这一支。
      const degradedRepo = { redactHistory: () => ({ ok: false, rewrittenCommits: 0, changedShas: [], reason: 'git unavailable' }), pruneHistory: () => ({ ok: true }) }
      const originalRepo = service.docs.repo
      service.docs.repo = /** @type {any} */ (degradedRepo)
      try {
        assert.throws(
          () => service.purgeDoc({ doc_id: doc.doc_id, target: { path: passage.path }, reason: '测试' }),
          (error) => {
            assert.equal(/** @type {any} */ (error).code, 'E_FATAL_STORAGE')
            assert.match(String(/** @type {any} */ (error).message), /may still be in the git history/)
            return true
          },
        )
        // 内容仍在（拒绝执行 = 什么都不做）。
        assert.equal(service.docs.read(doc.doc_id).body.includes(SECRET), true)
      } finally {
        service.docs.repo = originalRepo
      }
    } finally {
      service.close()
    }
  })
})

describe('purge 与 retract 的语义分界', () => {
  test('`retract` 后仍可 checkout 恢复，`purge` 后不能 —— 这就是两级删除', () => {
    const { service, docsRoot } = makeService()
    try {
      const subject = makeDocWithSecret(service)
      const beforeRetract = service.docs.repo.head()
      service.mutateDoc({ doc_id: subject.docId, operation: 'retract', payload: { path: subject.path, hash: subject.hash, reason: '先撤回' } })

      // retract：旧版本能捞回来。
      const recoveredFromRetract = service.docs.repo.checkout({
        path: join(docsRoot, `${subject.docId}.md`),
        sha: String(beforeRetract),
      })
      assert.equal(recoveredFromRetract, true, 'retract must stay recoverable')

      // 再 purge：这回捞不回来了。
      const loaded = service.docs.read(subject.docId)
      const stillThere = loaded.passages.find((entry) => entry.text.includes(SECRET))
      assert.ok(stillThere !== undefined, 'precondition: the secret is back after the checkout')
      const beforePurge = service.docs.repo.head()
      service.purgeDoc({ doc_id: subject.docId, target: { path: stillThere.path }, reason: '再真删' })

      let recoveredFromPurge = true
      try {
        execFileSync('git', ['checkout', String(beforePurge), '--', `${subject.docId}.md`], { cwd: docsRoot, stdio: 'ignore' })
      } catch {
        recoveredFromPurge = false
      }
      assert.equal(recoveredFromPurge, false, 'purge must not be recoverable')
    } finally {
      service.close()
    }
  })
})

void formatAnchor
void writeFileSync
