/**
 * 抽取状态码的两份声明必须一致。
 *
 * ## 为什么有两份
 *
 * 插件的 legacy 后端（`host/facade.js`）**不依赖** `@level0000x/memory-core`——
 * core 对本插件是**可选**的（只有 `backend/bridge.js` 用动态 import 接它）。
 * 所以 legacy 路径需要自己的 `ExtractionCode` 声明，而 core 的
 * `EXTRACTION_CODES` 是同一语义的另一个载体。
 *
 * ## 为什么这条测试必须存在
 *
 * 「同一语义的两处实现」是这个项目里出现最多的结构性缺陷（缺陷记录 39/47）。
 * 它的形态是：改了一处忘了另一处，结果只在某条路径上错。
 *
 * 允许复制的前提是**有一条测试把两份钉在一起**。这就是那条测试。
 *
 * 断言内容：
 * 1. 键集合完全相同（少一个、多一个都算漂移）
 * 2. 每个键的值逐字相同
 *
 * 只检查"值相同"不够——如果一边删了一个码，值集合仍可能恰好相等（重复值），
 * 所以键集合也要比。
 *
 * @module test/contracts/extraction-codes.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { ExtractionCode, EXTRACTION_CODES } from '../../src/contracts/index.js'
import { resolveCoreModule } from '../../src/backend/bridge.js'

/** core 的 `EXTRACTION_CODES`（可能解析不出来——那本身就是一条信息）。 */
const resolved = await resolveCoreModule()

describe('ExtractionCode 与 core 的 EXTRACTION_CODES 必须一致', () => {
  test('core 可解析（否则这条守卫是空转）', () => {
    assert.ok(
      !('error' in resolved),
      `core 解析失败，无法做一致性校验：${'error' in resolved ? resolved.error : ''}`,
    )
  })

  test('键集合相同', () => {
    if ('error' in resolved) return
    const coreCodes = /** @type {Record<string, string>} */ (resolved.module.EXTRACTION_CODES)
    const localKeys = Object.keys(ExtractionCode).sort()
    const coreKeys = Object.keys(coreCodes).sort()
    assert.deepEqual(
      localKeys,
      coreKeys,
      '两个包的抽取状态码键集必须相同；少一个说明一边加了新码另一边没跟上',
    )
  })

  test('每个码的值逐字相同', () => {
    if ('error' in resolved) return
    const coreCodes = /** @type {Record<string, string>} */ (resolved.module.EXTRACTION_CODES)
    /** @type {string[]} */
    const mismatches = []
    for (const [key, value] of Object.entries(ExtractionCode)) {
      if (coreCodes[key] !== value) {
        mismatches.push(`${key}: 插件 "${value}" ≠ core "${String(coreCodes[key])}"`)
      }
    }
    assert.deepEqual(mismatches, [], `\n  ${mismatches.join('\n  ')}\n`)
  })

  test('EXTRACTION_CODES 枚举覆盖 ExtractionCode 的全部值', () => {
    const values = /** @type {readonly string[]} */ (EXTRACTION_CODES)
    for (const [key, value] of Object.entries(ExtractionCode)) {
      assert.ok(values.includes(value), `${key}（${value}）不在 EXTRACTION_CODES 枚举里`)
    }
    assert.equal(values.length, Object.keys(ExtractionCode).length, '枚举有重复项或漏项')
  })

  test('值都足够独特（不用会与其它语义相撞的通用词）', () => {
    // 判据不是"必须多词"，而是"不能是那种到处都在用的词"。
    // 具体教训：`EXTRACTION_CODES.ERROR` 原本值是 `'error'`，而日志级别、
    // 配置状态也都在用 `'error'`——于是「码值不得以裸字符串出现」这条
    // 机械检查无法把它和无关用法区分开，报了 20 多条假阳性。
    const GENERIC = new Set(['error', 'ok', 'fail', 'failed', 'done', 'none', 'null', 'undefined', 'success'])
    for (const [key, value] of Object.entries(ExtractionCode)) {
      assert.equal(
        GENERIC.has(String(value)),
        false,
        `${key} 的值 "${value}" 是通用词，会和日志级别/配置状态等语义相撞；` +
          '应改成能一眼认出它来自抽取状态的形式（例如 "extraction-error"）',
      )
    }
  })

  test('值要么带连字符，要么足够长（降低与其它语义撞名的概率）', () => {
    for (const [key, value] of Object.entries(ExtractionCode)) {
      const text = String(value)
      const distinctive = text.includes('-') || text.length >= 6
      assert.ok(distinctive, `${key} 的值 "${text}" 太短且无连字符，容易撞名`)
    }
  })
})
