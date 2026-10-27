/**
 * 写入闸门测试 —— 钉住四态语义与两处关键顺序。
 *
 * 这份测试的重点不是"覆盖率"，而是**把踩过的坑钉死**：
 * - 合并检查必须在长度检查之前（否则"还是用 pnpm"会被当太短丢掉）；
 * - 中文问句不能用 `\b`（ASCII 词边界套 CJK 永不匹配，犯过三次）；
 * - 凭据即使 bypass 也不能入库。
 *
 * @module test/contract/write-gate.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_DEFER_TTL_TURNS,
  DEFER_BELOW_CONFIDENCE,
  MIN_BODY_CHARS,
  evaluateWrite,
  gateAuditRecord,
  isBoilerplate,
  isPureCredential,
  isQuestion,
} from '../../src/gate/write.js'
import { GATE_CODES } from '../../src/contract/errors.js'

/** 造一个默认输入。 */
function input(overrides = {}) {
  return { body: '构建一律使用 pnpm 而不是 npm', kind: 'fact', ...overrides }
}

// ══════════════════════════════════════════════════════════════════
// 四态：accept
// ══════════════════════════════════════════════════════════════════

describe('accept：有信号且不重复', () => {
  test('普通陈述被接受', () => {
    const decision = evaluateWrite(input())
    assert.equal(decision.action, 'accept')
    assert.equal(decision.code, GATE_CODES.ACCEPTED)
  })

  test('中文短句不被长度门槛误杀（门槛看非空白字符数）', () => {
    // 5 个汉字 = 5 个非空白字符，高于 MIN_BODY_CHARS
    const decision = evaluateWrite(input({ body: '用 pnpm' }))
    assert.equal(decision.action, 'accept')
  })

  test('含"好的"但整体有内容时不判样板', () => {
    const decision = evaluateWrite(input({ body: '好的，我把构建脚本全改成 pnpm 了' }))
    assert.equal(decision.action, 'accept')
  })
})

// ══════════════════════════════════════════════════════════════════
// 四态：merge（顺序是关键）
// ══════════════════════════════════════════════════════════════════

describe('merge：重复强调是最强信号，必须优先于长度检查', () => {
  test('已存在时合并，即使内容很短', () => {
    const decision = evaluateWrite(input({ body: '还是 pnpm', exists: true }))
    assert.equal(decision.action, 'merge', 'a short restatement of something known must reinforce, not vanish')
    assert.equal(decision.code, GATE_CODES.MERGED)
  })

  test('已存在时合并，即使内容像样板', () => {
    const decision = evaluateWrite(input({ body: '好的', exists: true }))
    assert.equal(decision.action, 'merge')
  })

  test('已存在时合并，即使像问句', () => {
    const decision = evaluateWrite(input({ body: '为什么不用 npm？', exists: true }))
    assert.equal(decision.action, 'merge')
  })

  test('顺序反证：同样内容在不存在时会被丢（说明顺序真的起作用）', () => {
    const decision = evaluateWrite(input({ body: '好的', exists: false }))
    assert.equal(decision.action, 'drop')
  })
})

// ══════════════════════════════════════════════════════════════════
// 四态：drop
// ══════════════════════════════════════════════════════════════════

describe('drop：四类该丢的内容', () => {
  test('过短', () => {
    // 注意不能用 `ok` / `好的` 之类来测"过短"——它们会先命中**样板话**，
    // 得到 `gate-drop-boilerplate`。原因是"语义类别优先于长度兜底"，
    // 这里选一个既短又不是样板话的输入。
    //
    // 门槛是 `< 4`（非空白字符），所以 3 个字符必被丢、4 个字符会被接受：
    // 这类"4 字符英文标识符算不算有信息量"是已知的粗糙处，记在设计观察里。
    const decision = evaluateWrite(input({ body: 'x86' }))
    assert.equal(decision.action, 'drop')
    assert.equal(decision.code, GATE_CODES.DROPPED_TOO_SHORT)
  })

  test('恰好 4 个非空白字符会被接受 —— 门槛是"少于 4"', () => {
    const decision = evaluateWrite(input({ body: 'pnpm' }))
    assert.equal(decision.action, 'accept')
  })

  test('样板话', () => {
    for (const body of ['好的', '收到', '嗯嗯嗯', 'got it', 'thanks!', '继续']) {
      const decision = evaluateWrite(input({ body }))
      assert.equal(decision.action, 'drop', `${body} must be dropped as boilerplate`)
      assert.equal(decision.code, GATE_CODES.DROPPED_BOILERPLATE)
    }
  })

  test('问句（中文疑问词开头）', () => {
    for (const body of ['为什么构建要用 pnpm', '怎么改构建脚本呢', '能不能换成 npm']) {
      const decision = evaluateWrite(input({ body }))
      assert.equal(decision.action, 'drop', `${body} is a question`)
      assert.equal(decision.code, GATE_CODES.DROPPED_QUESTION)
    }
  })

  test('问句（英文疑问词开头）', () => {
    const decision = evaluateWrite(input({ body: 'why do we use pnpm here' }))
    assert.equal(decision.code, GATE_CODES.DROPPED_QUESTION)
  })

  test('问句（以问号结尾，即使开头不是疑问词）', () => {
    const decision = evaluateWrite(input({ body: '构建脚本是用 pnpm 吗？' }))
    assert.equal(decision.code, GATE_CODES.DROPPED_QUESTION)
  })

  test('中间出现疑问词的是陈述，不该被丢', () => {
    const decision = evaluateWrite(input({ body: '用 pnpm 的原因是它能避免 npm 的依赖提升问题' }))
    assert.equal(decision.action, 'accept')
  })

  test('凭据绝不入库', () => {
    const decision = evaluateWrite(input({ body: 'sk-abcdefghijklmnopqrstuvwxyz123456' }))
    assert.equal(decision.action, 'drop')
    assert.equal(decision.code, GATE_CODES.DROPPED_CREDENTIAL)
  })
})

// ══════════════════════════════════════════════════════════════════
// 四态：defer
// ══════════════════════════════════════════════════════════════════

describe('defer：置信度不足进观察期，且必须有出口', () => {
  test('低置信度新候选进观察期', () => {
    const decision = evaluateWrite(input({ confidence: 0.3 }))
    assert.equal(decision.action, 'defer')
    assert.equal(decision.code, GATE_CODES.DEFERRED_LOW_CONFIDENCE)
    assert.equal(decision.ttlTurns, DEFAULT_DEFER_TTL_TURNS)
  })

  test('恰好等于阈值时接受（阈值是"低于"）', () => {
    const decision = evaluateWrite(input({ confidence: DEFER_BELOW_CONFIDENCE }))
    assert.equal(decision.action, 'accept')
  })

  test('观察期里复现则转正 —— DEFER 的出口之一', () => {
    const decision = evaluateWrite(input({ confidence: 0.3, sightings: 1 }))
    assert.equal(decision.action, 'accept')
    assert.match(decision.reason, /reappeared/)
  })

  test('没有 confidence 时按满分处理（不因缺省而降级）', () => {
    const decision = evaluateWrite(input({ confidence: undefined }))
    assert.equal(decision.action, 'accept')
  })
})

// ══════════════════════════════════════════════════════════════════
// bypassGate：只跳过策略，不跳过底线
// ══════════════════════════════════════════════════════════════════

describe('bypassGate：整理与迁移可用，但底线不破', () => {
  test('跳过长度/样板/问句检查', () => {
    assert.equal(evaluateWrite(input({ body: '好的', bypassGate: true })).action, 'accept')
    assert.equal(evaluateWrite(input({ body: '为什么', bypassGate: true })).action, 'accept')
  })

  test('跳过置信度检查', () => {
    assert.equal(evaluateWrite(input({ confidence: 0.1, bypassGate: true })).action, 'accept')
  })

  test('**凭据仍然拦** —— bypass 不覆盖底线', () => {
    const decision = evaluateWrite(input({ body: 'sk-abcdefghijklmnopqrstuvwxyz123456', bypassGate: true }))
    assert.equal(decision.action, 'drop')
    assert.equal(decision.code, GATE_CODES.DROPPED_CREDENTIAL)
  })

  test('空正文仍然拦', () => {
    assert.equal(evaluateWrite(input({ body: '   ', bypassGate: true })).action, 'drop')
  })
})

// ══════════════════════════════════════════════════════════════════
// 判定函数单独测（它们是闸门的判据内核）
// ══════════════════════════════════════════════════════════════════

describe('isQuestion：中文分支不得依赖 \\b（犯过三次的坑）', () => {
  test('疑问词紧跟汉字时必须命中', () => {
    assert.equal(isQuestion('怎么改'), true)
    assert.equal(isQuestion('为什么要这样'), true)
  })

  test('陈述句里的疑问词不命中', () => {
    assert.equal(isQuestion('这说明为什么它会失败'), false)
  })

  test('英文仍按词边界判', () => {
    assert.equal(isQuestion('how to build'), true)
    assert.equal(isQuestion('however it works'), false, '"however" must not match "how"')
  })
})

describe('isBoilerplate：整句匹配，不做包含匹配', () => {
  test('纯应答命中', () => {
    assert.equal(isBoilerplate('好的'), true)
    assert.equal(isBoilerplate('OK'), true)
  })

  test('有内容的句子不命中', () => {
    assert.equal(isBoilerplate('好的，改成 pnpm 了'), false)
  })

  test('纯表情命中', () => {
    assert.equal(isBoilerplate('👍👍'), true)
  })
})

describe('isPureCredential：只判"纯"凭据', () => {
  test('裸令牌命中', () => {
    assert.equal(isPureCredential('sk-abcdefghijklmnopqrstuvwxyz123456'), true)
    assert.equal(isPureCredential('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), true)
  })

  test('私钥命中', () => {
    assert.equal(isPureCredential('-----BEGIN RSA PRIVATE KEY-----'), true)
  })

  test('password= 形式命中', () => {
    assert.equal(isPureCredential('password= hunter2hunter2'), true)
  })

  test('句子里提到令牌不算纯凭据（由脱敏层负责掩盖）', () => {
    assert.equal(
      isPureCredential('部署时把 sk-abcdefghijklmnopqrstuvwxyz123456 放进环境变量 DEEPSEEK_API_KEY 里'),
      false,
    )
  })
})

// ══════════════════════════════════════════════════════════════════
// 审计
// ══════════════════════════════════════════════════════════════════

describe('gateAuditRecord：四态全记（含 accept）', () => {
  test('accept 也留审计 —— 事后要能回答"这条是怎么进来的"', () => {
    const decision = evaluateWrite(input())
    const record = gateAuditRecord(decision, { memoryId: 'mem_01', kind: 'fact', turn: 3 })
    assert.equal(record.event, 'write.gate')
    assert.equal(record.action, 'accept')
    assert.equal(record.memory_id, 'mem_01')
    assert.equal(record.kind, 'fact')
    assert.equal(record.turn, 3)
    assert.equal(typeof record.at, 'string')
  })

  test('drop 记录带原因码，不带 memory_id', () => {
    const decision = evaluateWrite(input({ body: '好的' }))
    const record = gateAuditRecord(decision, { turn: 1 })
    assert.equal(record.action, 'drop')
    assert.equal(record.code, GATE_CODES.DROPPED_BOILERPLATE)
    assert.equal('memory_id' in record, false)
  })

  test('defer 记录带观察期长度', () => {
    const decision = evaluateWrite(input({ confidence: 0.2 }))
    const record = gateAuditRecord(decision)
    assert.equal(record.ttl_turns, DEFAULT_DEFER_TTL_TURNS)
  })
})

describe('常量：门槛值本身就是契约的一部分', () => {
  test('MIN_BODY_CHARS 是 4', () => {
    assert.equal(MIN_BODY_CHARS, 4)
  })

  test('DEFER 阈值是 0.6', () => {
    assert.equal(DEFER_BELOW_CONFIDENCE, 0.6)
  })
})
