/**
 * 注入的归因指纹（R-ATTR-01 的**可行部分**）。
 *
 * ## 完整归因做不到，也不能假装做到
 *
 * 真正的归因要回答「模型**真的收到了**什么」，那需要宿主在装配之后提供
 * 最终 prompt 的快照，再与我们准备的那段逐字节比对。DSH 没有这个钩子。
 *
 * 所以那条仍然不做。但其中**一半**是可以做的，而且很值：
 *
 * | 能回答 | 不能回答 |
 * |---|---|
 * | 我们**交付**了什么（哈希 + 字节数 + 每段指纹） | 模型**收到**了什么 |
 *
 * 有了前半，事后就能问一个具体问题：「模型引用的那段话，哈希对得上任何一次
 * 注入吗？」对不上就是它编的（或来自别处）。原来审计只存
 * `memory_id@version`，这个问题**根本无法提出** —— 没有可比对的目标。
 *
 * ## 为什么存哈希而不是正文
 *
 * 正文在 markdown 里（K1：文件是真相）。审计里再存一份会让"真相"有两个
 * 副本，其中一个还会随审计清理而丢失。哈希足以比对，且不增加泄露面。
 *
 * @module test/contract/injection-attribution.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryService } from '../../src/service.js'
import { hashSegment } from '../../src/inject/compiler.js'
import { byteLength } from '../../src/contract/bytes.js'

/** @type {string} */
let home
/** @type {MemoryService} */
let service

/** 编译一次注入要用的宿主能力位。 */
const CAPACITY = {
  systemPromptSegment: false,
  runtimeContext: false,
  usage: false,
  historyRewrite: false,
  replaceInPlace: false,
  tools: true,
  instructions: true,
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-attr-'))
  service = new MemoryService({ home, now: () => '2026-10-28T00:00:00.000Z' })
})

afterEach(() => {
  try {
    service.close?.()
  } catch {
    // ignore
  }
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄可能还没释放。
  }
})

/**
 * 写一条常驻记忆并编译一次注入。
 *
 * @param {string} body
 * @returns {{ plan: any, record: any }}
 */
function compileOnce(body) {
  service.write({ body, kind: 'fact', scope: 'global', bypassGate: true, pin: true })
  const plan = service.compile({
    capacity: CAPACITY,
    turn: 1,
    session: 'sess_attr',
    query: '构建',
    scopes: [{ scope: 'global', scope_key: '' }],
    budget: { maxTokensTotal: 2048, maxTokensPerInjection: 512, maxInjectionsPerTurn: 8 },
  })
  const record = service.index.getInjection(plan.injection_id)
  return { plan, record }
}

describe('注入审计记下「我们交付了什么」', () => {
  test('payload_hash / payload_bytes 落库，且与交付内容一致', () => {
    const { plan, record } = compileOnce('构建一律使用 pnpm')

    assert.ok(record !== undefined, 'the injection must be recorded')
    const delivered = plan.segments.map((segment) => segment.content).join('\n\n')

    assert.equal(record.payload_hash, hashSegment(delivered), 'the hash must identify exactly what we handed over')
    assert.equal(Number(record.payload_bytes), byteLength(delivered))
    assert.ok(Number(record.payload_bytes) > 0)
  })

  test('每段的指纹也在（能定位到是哪一段变了）', () => {
    const { plan, record } = compileOnce('构建一律使用 pnpm')
    const segments = /** @type {any[]} */ (record.payloadSegments)

    assert.ok(Array.isArray(segments))
    assert.equal(segments.length, plan.segments.length)
    for (let index = 0; index < segments.length; index += 1) {
      assert.equal(segments[index].id, plan.segments[index].id)
      assert.equal(segments[index].hash, plan.segments[index].hash)
      assert.equal(segments[index].items, plan.segments[index].items.length)
    }
  })

  test('**同样的交付得到同样的指纹**，不同的交付得到不同的指纹', () => {
    // ① 同一状态连续编译两次（中间不写入）→ 指纹必须一致。
    //    这正是"缓存前缀有没有变"的判据。
    const first = compileOnce('构建一律使用 pnpm')
    const again = service.compile({
      capacity: CAPACITY,
      turn: 2,
      session: 'sess_attr',
      query: '构建',
      scopes: [{ scope: 'global', scope_key: '' }],
      budget: { maxTokensTotal: 2048, maxTokensPerInjection: 512, maxInjectionsPerTurn: 8 },
    })
    const recordAgain = service.index.getInjection(again.injection_id)
    assert.equal(recordAgain.payload_hash, first.record.payload_hash, 'same content ⇒ same fingerprint')

    // ② 换一份交付内容 → 指纹必须变。
    //    用**独立的实例**造另一份内容，避免"多写一条记忆但没进槽"这种
    //    与主题无关的干扰（我第一版就是被这个绊住的）。
    const otherHome = mkdtempSync(join(tmpdir(), 'dsh-attr2-'))
    const other = new MemoryService({ home: otherHome, now: () => '2026-10-28T00:00:00.000Z' })
    try {
      other.write({ body: '测试一律用 node:test', kind: 'fact', scope: 'global', bypassGate: true, pin: true })
      const otherPlan = other.compile({
        capacity: CAPACITY,
        turn: 1,
        session: 'sess_attr',
        query: '构建',
        scopes: [{ scope: 'global', scope_key: '' }],
        budget: { maxTokensTotal: 2048, maxTokensPerInjection: 512, maxInjectionsPerTurn: 8 },
      })
      const otherRecord = other.index.getInjection(otherPlan.injection_id)
      assert.notEqual(
        otherRecord.payload_hash,
        first.record.payload_hash,
        'different delivered content must produce a different fingerprint',
      )
    } finally {
      other.close()
      try {
        rmSync(otherHome, { recursive: true, force: true })
      } catch {
        // Windows 上句柄可能还没释放。
      }
    }
  })

  test('审计里**不存正文**（只存指纹，正文留在 markdown）', () => {
    const { record } = compileOnce('这是一段独一无二的正文用于检查审计')
    const asText = JSON.stringify(record)
    assert.equal(
      asText.includes('独一无二的正文'),
      false,
      'the audit must not duplicate the body — markdown is the single source of truth',
    )
  })

  test('空注入（没有任何段有内容）也不炸', () => {
    // 一条记忆都没有时编译，应当得到一个空计划的指纹而不是抛错。
    const plan = service.compile({
      capacity: CAPACITY,
      turn: 1,
      session: 'sess_empty',
      scopes: [{ scope: 'global', scope_key: '' }],
      budget: { maxTokensTotal: 2048, maxTokensPerInjection: 512, maxInjectionsPerTurn: 8 },
    })
    const record = service.index.getInjection(plan.injection_id)
    assert.ok(record !== undefined)
    assert.equal(typeof record.payload_hash, 'string')
  })
})

describe('指纹能用于事后核对（这是它存在的理由）', () => {
  test('模型引用的文字 -> 能判断它是否出现在某次交付里', () => {
    const { plan, record } = compileOnce('构建一律使用 pnpm')
    const delivered = plan.segments.map((segment) => segment.content).join('\n\n')

    // 核对方式：把待核对的文字按同样的规则算哈希，与审计里的比。
    assert.equal(hashSegment(delivered), record.payload_hash, 'a faithful quote matches')

    // 编造的文字对不上任何交付。
    const fabricated = `${delivered}\n\n另外用户还说过要用 yarn`
    assert.notEqual(hashSegment(fabricated), record.payload_hash, 'a fabricated quote cannot match')
  })
})
