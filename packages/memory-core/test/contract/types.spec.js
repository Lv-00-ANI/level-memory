/**
 * 契约层测试 —— 钉住统一数据模型的语义。
 *
 * 这一层是地基：`facets` 的规范化方式直接决定概念 id 是否稳定，
 * `clamp01` 的边界语义曾经出过 bug（`Infinity` 被压成 0），
 * `normalizeWriteRequest` 是唯一入口，漏一个校验就会被上层放大。
 *
 * @module test/contract/types.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  MEMORY_KINDS,
  MEMORY_STATUSES,
  MEMORY_SCOPES,
  GAZES,
  CHANNELS,
  clamp01,
  isElement,
  normalizeFacets,
  normalizeScopeKey,
  normalizeWriteRequest,
} from '../../src/contract/types.js'

// ══════════════════════════════════════════════════════════════════
// 闭集
// ══════════════════════════════════════════════════════════════════

describe('闭集：枚举值就是持久化格式', () => {
  test('五个 kind 覆盖生命周期轴的全部分支', () => {
    assert.deepEqual([...MEMORY_KINDS].sort(), ['decision', 'fact', 'pitfall', 'preference', 'task_state'])
  })

  test('status 闭集不含"删除" —— 任何看不见的状态都不删数据', () => {
    assert.deepEqual([...MEMORY_STATUSES].sort(), ['active', 'expired', 'superseded', 'tombstoned'])
    assert.equal(MEMORY_STATUSES.includes('deleted'), false)
  })

  test('scope 只有三档，global 的键恒为空', () => {
    assert.deepEqual([...MEMORY_SCOPES].sort(), ['global', 'session', 'workspace'])
  })

  test('gaze 只有 up / none —— 要素是合法状态', () => {
    assert.deepEqual([...GAZES].sort(), ['none', 'up'])
  })

  test('检索通道是四通道闭集', () => {
    assert.deepEqual([...CHANNELS].sort(), ['exact', 'fca', 'lexical', 'vector'])
  })
})

// ══════════════════════════════════════════════════════════════════
// facets 规范化：概念 id 稳定性的前提
// ══════════════════════════════════════════════════════════════════

describe('normalizeFacets：同一属性集合必须得到同一个数组', () => {
  test('升序、去重、去空白', () => {
    assert.deepEqual(normalizeFacets(['b', ' a ', 'b', 'c']), ['a', 'b', 'c'])
  })

  test('顺序无关（A6：α 保结构的前提）', () => {
    const a = normalizeFacets(['domain:build', 'tool:pnpm', 'polarity:positive'])
    const b = normalizeFacets(['tool:pnpm', 'polarity:positive', 'domain:build'])
    assert.deepEqual(a, b)
  })

  test('用码位序而不是 locale 序 —— 否则不同机器会算出不同的概念 id', () => {
    // localeCompare 在部分语言环境下会把 'Z' 排在 'a' 之前；码位序里 'Z'(90) < 'a'(97)，
    // 但 'é'(233) > 'z'(122)。这里选一组能区分两种序的输入。
    const sorted = normalizeFacets(['ä', 'z', 'Z'])
    assert.deepEqual(sorted, ['Z', 'z', 'ä'], 'code-point order must not depend on locale')
  })

  test('丢弃非字符串与空串', () => {
    assert.deepEqual(normalizeFacets(['a', '', '  ', /** @type {any} */ (1), /** @type {any} */ (null)]), ['a'])
  })

  test('undefined / null 归一为空数组（= 要素）', () => {
    assert.deepEqual(normalizeFacets(undefined), [])
    assert.deepEqual(normalizeFacets(null), [])
  })

  test('不修改入参', () => {
    const input = ['b', 'a']
    normalizeFacets(input)
    assert.deepEqual(input, ['b', 'a'])
  })

  test('幂等：规范化两次等于一次', () => {
    const once = normalizeFacets(['c', 'a', 'c'])
    assert.deepEqual(normalizeFacets(once), once)
  })
})

describe('isElement：要素判据就是 facets 为空', () => {
  test('空 facets 是要素', () => {
    assert.equal(isElement([]), true)
  })

  test('有 facets 不是要素', () => {
    assert.equal(isElement(['domain:build']), false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 作用域键规范化
// ══════════════════════════════════════════════════════════════════

describe('normalizeScopeKey：同一个工作区不能分裂成两个作用域', () => {
  test('global 的键恒为空 —— 不依赖调用方传什么', () => {
    assert.equal(normalizeScopeKey('global', 'C:/whatever'), '')
    assert.equal(normalizeScopeKey('global', undefined), '')
  })

  test('session 键保留原样（只 trim）', () => {
    assert.equal(normalizeScopeKey('session', '  sess-1  '), 'sess-1')
  })

  test('workspace 统一分隔符、去掉尾斜杠、折成小写', () => {
    assert.equal(normalizeScopeKey('workspace', 'C:\\Users\\Xing\\Proj\\'), 'c:/users/xing/proj')
    assert.equal(normalizeScopeKey('workspace', 'C:/Users/Xing/Proj'), 'c:/users/xing/proj')
  })

  test('Windows 上同一路径的两种写法得到同一个键', () => {
    const a = normalizeScopeKey('workspace', 'D:\\Data\\Repo')
    const b = normalizeScopeKey('workspace', 'd:/data/repo/')
    assert.equal(a, b)
  })
})

// ══════════════════════════════════════════════════════════════════
// clamp01 的边界语义（曾经出过 bug）
// ══════════════════════════════════════════════════════════════════

describe('clamp01：NaN 与 Infinity 的处理刻意不同', () => {
  test('常规范围原样返回', () => {
    assert.equal(clamp01(0.42), 0.42)
    assert.equal(clamp01(0), 0)
    assert.equal(clamp01(1), 1)
  })

  test('越界夹到边界', () => {
    assert.equal(clamp01(-3), 0)
    assert.equal(clamp01(9), 1)
  })

  test('NaN → 0（算不出来按最低分，保守）', () => {
    assert.equal(clamp01(Number.NaN), 0)
  })

  test('+Infinity → 1，不是 0（这里的 bug 曾把满分项压成零分）', () => {
    assert.equal(clamp01(Number.POSITIVE_INFINITY), 1)
  })

  test('-Infinity → 0', () => {
    assert.equal(clamp01(Number.NEGATIVE_INFINITY), 0)
  })

  test('接受数字字符串（配置里读出来常是字符串）', () => {
    assert.equal(clamp01(/** @type {any} */ ('0.7')), 0.7)
  })
})

// ══════════════════════════════════════════════════════════════════
// 写入请求的唯一入口
// ══════════════════════════════════════════════════════════════════

describe('normalizeWriteRequest：形状校验在这里一次性做完', () => {
  /** 合法的基线请求。 */
  const base = { body: '构建用 pnpm', kind: /** @type {const} */ ('fact'), scope_key: 'sess-1' }

  test('补齐缺省值：scope=session、facets=[]、tags=[]', () => {
    const out = normalizeWriteRequest({ ...base })
    assert.equal(out.scope, 'session')
    assert.deepEqual(out.facets, [])
    assert.deepEqual(out.tags, [])
  })

  test('body 被 trim', () => {
    const out = normalizeWriteRequest({ ...base, body: '  构建用 pnpm  ' })
    assert.equal(out.body, '构建用 pnpm')
  })

  test('空 body 被拒 —— 空内容没有信息量', () => {
    assert.throws(() => normalizeWriteRequest({ ...base, body: '   ' }), /body must be a non-empty string/)
  })

  test('kind 缺失被拒 —— 缺了就无法决定寿命策略', () => {
    assert.throws(() => normalizeWriteRequest({ ...base, kind: /** @type {any} */ (undefined) }), /kind must be one of/)
  })

  test('未知 kind 被拒，消息里列出合法值', () => {
    assert.throws(() => normalizeWriteRequest({ ...base, kind: /** @type {any} */ ('note') }), /fact, preference, decision, pitfall, task_state/)
  })

  test('未知 scope 被拒', () => {
    assert.throws(() => normalizeWriteRequest({ ...base, scope: /** @type {any} */ ('tenant') }), /scope must be one of/)
  })

  test('scope=session 时 scope_key 必填 —— 否则无法隔离', () => {
    assert.throws(
      () => normalizeWriteRequest({ body: 'x', kind: 'fact', scope: 'session' }),
      /scope_key is required/,
    )
  })

  test('scope=global 时不需要 scope_key', () => {
    const out = normalizeWriteRequest({ body: 'x', kind: 'fact', scope: 'global' })
    assert.equal(out.scope_key, '')
  })

  test('facets 走规范化（排序去重）', () => {
    const out = normalizeWriteRequest({ ...base, facets: ['b', 'a', 'b'] })
    assert.deepEqual(out.facets, ['a', 'b'])
  })

  test('confidence 走 clamp01', () => {
    assert.equal(normalizeWriteRequest({ ...base, confidence: 9 }).confidence, 1)
    assert.equal(normalizeWriteRequest({ ...base, confidence: -1 }).confidence, 0)
  })

  test('confidence 缺省时不出现在结果里（区分"没给"与"给了 0"）', () => {
    const out = normalizeWriteRequest({ ...base })
    assert.equal('confidence' in out, false)
  })

  test('不修改入参', () => {
    const input = { ...base, facets: ['b', 'a'] }
    normalizeWriteRequest(input)
    assert.deepEqual(input.facets, ['b', 'a'])
  })

  test('透传调用方有资格决定的字段', () => {
    const out = normalizeWriteRequest({
      ...base,
      pin: true,
      sensitive: true,
      created_turn: 7,
      source_session: 'sess-1',
      source: { by: 'tool' },
      label: '构建约定',
    })
    assert.equal(out.pin, true)
    assert.equal(out.sensitive, true)
    assert.equal(out.created_turn, 7)
    assert.equal(out.source_session, 'sess-1')
    assert.deepEqual(out.source, { by: 'tool' })
    assert.equal(out.label, '构建约定')
  })
})
