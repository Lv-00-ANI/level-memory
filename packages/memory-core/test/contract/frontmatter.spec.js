/**
 * 内容层测试 —— frontmatter 的解析/序列化必须**往返无损**。
 *
 * 这一层是"文本是唯一真相"的实现细节；一旦往返有损，就意味着一份记忆在
 * 落盘再读回之后变了样，而索引是从它派生的，于是索引与真相也会不一致。
 *
 * @module test/contract/frontmatter.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_FIELD_ORDER,
  normalizeFrontmatter,
  parseMemoryFile,
  serializeMemoryFile,
} from '../../src/content/frontmatter.js'

// ══════════════════════════════════════════════════════════════════
// 往返
// ══════════════════════════════════════════════════════════════════

describe('序列化 / 解析往返', () => {
  /** 一条字段齐全的 frontmatter。 */
  const full = {
    memory_id: 'mem_01ABC',
    version: 3,
    content_hash: 'deadbeef',
    kind: 'decision',
    status: 'active',
    facets: ['domain:build', 'tool:pnpm'],
    gaze: 'up',
    concept_id: 'c0ffee',
    label: '构建约定',
    scope: 'workspace',
    scope_key: 'c:/repo',
    weight: 0.82,
    reinforce_count: 4,
    pin: true,
    sensitive: false,
    tags: ['build', 'tooling'],
    related: ['mem_02DEF'],
    source_session: 'sess-1',
    created_turn: 12,
    created_at: '2026-10-27T00:00:00.000Z',
    updated_at: '2026-10-27T01:00:00.000Z',
  }

  test('字段齐全时往返一致', () => {
    const text = serializeMemoryFile(full, '构建一律用 pnpm。')
    const parsed = parseMemoryFile(text)
    for (const [key, value] of Object.entries(full)) {
      assert.deepEqual(parsed.frontmatter[key], value, `field ${key} must survive the round trip`)
    }
    assert.equal(parsed.body, '构建一律用 pnpm。\n')
  })

  test('正文里的 --- 不会切断 frontmatter', () => {
    const body = '示例：\n---\n这是一个分隔线\n---\n结束'
    const text = serializeMemoryFile({ memory_id: 'mem_01', version: 1 }, body)
    const parsed = parseMemoryFile(text)
    assert.equal(parsed.frontmatter.memory_id, 'mem_01')
    assert.equal(parsed.body, `${body}\n`)
  })

  test('含特殊字符的字符串被引号保住', () => {
    const tricky = 'a: b, "c" #d [e]'
    const text = serializeMemoryFile({ memory_id: 'mem_01', version: 1, label: tricky }, 'x')
    const parsed = parseMemoryFile(text)
    assert.equal(parsed.frontmatter.label, tricky)
  })

  test('看起来像布尔的字符串不会被解析成布尔', () => {
    const text = serializeMemoryFile({ memory_id: 'mem_01', version: 1, label: 'true' }, 'x')
    const parsed = parseMemoryFile(text)
    assert.equal(parsed.frontmatter.label, 'true')
    assert.equal(typeof parsed.frontmatter.label, 'string')
  })

  test('数组里的逗号与引号不被切坏', () => {
    const facets = ['a,b', 'c"d']
    const text = serializeMemoryFile({ memory_id: 'mem_01', version: 1, facets }, 'x')
    const parsed = parseMemoryFile(text)
    assert.deepEqual(parsed.frontmatter.facets, facets)
  })

  test('同样的记录序列化成同样的字节（内容寻址的前提）', () => {
    const a = serializeMemoryFile(full, '相同的正文')
    const b = serializeMemoryFile({ ...full }, '相同的正文')
    assert.equal(a, b)
  })

  test('键序不影响输出（按固定顺序写）', () => {
    const shuffled = Object.fromEntries(Object.entries(full).reverse())
    assert.equal(serializeMemoryFile(shuffled, 'x'), serializeMemoryFile(full, 'x'))
  })

  test('undefined / null 字段不写行', () => {
    const text = serializeMemoryFile({ memory_id: 'mem_01', version: 1, label: undefined, superseded_by: null }, 'x')
    assert.equal(text.includes('label'), false)
    assert.equal(text.includes('superseded_by'), false)
  })

  test('CRLF 与 BOM 被归一', () => {
    const text = '\uFEFF---\r\nmemory_id: mem_01\r\nversion: 1\r\n---\r\n正文\r\n'
    const parsed = parseMemoryFile(text)
    assert.equal(parsed.frontmatter.memory_id, 'mem_01')
    assert.equal(parsed.body.trim(), '正文')
  })
})

// ══════════════════════════════════════════════════════════════════
// 严格性：认不出来就报错，不猜
// ══════════════════════════════════════════════════════════════════

describe('解析严格性：宁可报错，不静默猜', () => {
  test('没有开始分隔符 ⇒ 报错', () => {
    assert.throws(() => parseMemoryFile('memory_id: mem_01\n'), /must start with a "---" frontmatter fence/)
  })

  test('没有结束分隔符 ⇒ 报错', () => {
    assert.throws(() => parseMemoryFile('---\nmemory_id: mem_01\n'), /no closing frontmatter fence/)
  })

  test('行内没有冒号 ⇒ 报错（而不是当成正文）', () => {
    assert.throws(() => parseMemoryFile('---\nmemory_id mem_01\n---\n'), /malformed frontmatter line/)
  })

  test('数组未闭合 ⇒ 报错', () => {
    assert.throws(() => parseMemoryFile('---\nfacets: [a, b\n---\n'), /unclosed array/)
  })

  test('引号未闭合 ⇒ 报错', () => {
    assert.throws(() => parseMemoryFile('---\nlabel: "abc\n---\n'), /unclosed quote/)
  })

  test('对象值不被支持 ⇒ 序列化时报错（实现半个 YAML 比报错危险）', () => {
    assert.throws(
      () => serializeMemoryFile({ memory_id: 'mem_01', version: 1, source: { by: 'x' } }, 'x'),
      /cannot store object/,
    )
  })

  test('非有限数字不被支持', () => {
    assert.throws(() => serializeMemoryFile({ memory_id: 'mem_01', version: Number.NaN }, 'x'), /non-finite/)
  })
})

// ══════════════════════════════════════════════════════════════════
// normalizeFrontmatter：默认值与一致性
// ══════════════════════════════════════════════════════════════════

describe('normalizeFrontmatter：补齐默认值，并保证 gaze 与 facets 一致', () => {
  /** 最小合法 frontmatter。 */
  const minimal = { memory_id: 'mem_01', version: 1 }

  test('补齐默认值', () => {
    const out = normalizeFrontmatter({ ...minimal })
    assert.deepEqual(out.facets, [])
    assert.deepEqual(out.tags, [])
    assert.deepEqual(out.related, [])
    assert.equal(out.gaze, 'none')
    assert.equal(out.weight, 1)
    assert.equal(out.reinforce_count, 0)
    assert.equal(out.pin, false)
    assert.equal(out.sensitive, false)
    assert.equal(out.created_turn, 0)
  })

  test('有 facets ⇒ gaze 必须是 up', () => {
    const out = normalizeFrontmatter({ ...minimal, facets: ['a'], gaze: 'up' })
    assert.equal(out.gaze, 'up')
  })

  test('有 facets 却声明 gaze=none ⇒ 报错（矛盾的数据不该被接受）', () => {
    assert.throws(
      () => normalizeFrontmatter({ ...minimal, facets: ['a'], gaze: 'none' }),
      /gaze must follow facets/,
    )
  })

  test('没 facets 却声明 gaze=up ⇒ 报错', () => {
    assert.throws(() => normalizeFrontmatter({ ...minimal, gaze: 'up' }), /gaze must follow facets/)
  })

  test('不声明 gaze 时按 facets 推导', () => {
    assert.equal(normalizeFrontmatter({ ...minimal, facets: ['a'] }).gaze, 'up')
    assert.equal(normalizeFrontmatter({ ...minimal }).gaze, 'none')
  })

  test('memory_id 形状不对 ⇒ 报错', () => {
    assert.throws(() => normalizeFrontmatter({ memory_id: 'x', version: 1 }), /must look like "mem_/)
  })

  test('version 必须是正整数', () => {
    assert.throws(() => normalizeFrontmatter({ memory_id: 'mem_01', version: 0 }), /positive integer/)
    assert.throws(() => normalizeFrontmatter({ memory_id: 'mem_01', version: 1.5 }), /positive integer/)
  })

  test('facets 走了规范化（排序去重）', () => {
    const out = normalizeFrontmatter({ ...minimal, facets: ['b', 'a', 'b'] })
    assert.deepEqual(out.facets, ['a', 'b'])
  })
})

describe('DEFAULT_FIELD_ORDER：人读顺序稳定', () => {
  test('身份字段在最前', () => {
    assert.equal(DEFAULT_FIELD_ORDER[0], 'memory_id')
  })

  test('时间戳之后是派生属性（形态档 + 来源位点）', () => {
    // 派生属性放在最后：人读时最先想看的是身份、状态、正文相关字段。
    // 顺序：形态档 → 来源位点（来源指向文档层的具体位置）。
    const tail = DEFAULT_FIELD_ORDER.slice(-5)
    assert.deepEqual(tail, ['length_tier', 'structure_tier', 'body_tokens', 'source_doc', 'source_anchor'])
  })

  test('包含全部关键字段', () => {
    for (const key of ['kind', 'status', 'facets', 'gaze', 'scope', 'weight', 'updated_at']) {
      assert.ok(DEFAULT_FIELD_ORDER.includes(key), `${key} must be in the field order`)
    }
  })
})
