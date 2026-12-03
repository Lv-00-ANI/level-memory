/**
 * 三部分文档形态的纯函数层（`docs/shape.js`）。
 *
 * 这条测试守的是设计 §3/§4 的**两条硬约束**，不是"函数能跑"：
 *
 * | 判据 | 为什么 |
 * |---|---|
 * | 文件头三块各只产生 **1 个片段** | `splitPassages` 以空行分段；写成 N 行列表会让 200 次编辑产出 200 个片段，挤占检索名次与注入预算 |
 * | 编辑历史**不含 SHA** | 记了就成环：写进去 → 内容变 → SHA 变 → 记录过期 |
 *
 * 第一条用**真实的** `splitPassages` 断言，而不是"文本里没有空行"这种近似：
 * 约束的对象是片段数，不是空白字符。
 *
 * @module test/contract/docs-shape.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DOC_FIELD_ORDER,
  SHAPE_SECTIONS,
  parseHistoryRows,
  parseShapedDoc,
  renderHistoryRow,
  renderShapedDoc,
} from '../../src/docs/shape.js'
import { splitPassages } from '../../src/docs/anchor.js'

/**
 * 取 `## <title>` 到下一个二级标题之间的原文（含空行）。
 *
 * @param {string} text
 * @param {string} title
 * @returns {string}
 */
function sectionOf(text, title) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start < 0) return ''
  /** @type {string[]} */
  const collected = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,6}\s+/.test(lines[index])) break
    collected.push(lines[index])
  }
  return collected.join('\n')
}

/** 一份内容齐全的样本。 */
function sample(overrides = {}) {
  return {
    meta: { doc_id: 'doc_7f3a9c21', version: 7, title: '构建约定' },
    summary: '这份文档回答「这个仓库怎么构建」。覆盖包管理器选择与 CI 版本一致性。',
    relations: [
      { kind: '依赖', target: '`.level-memory/build/工具链.md`', note: 'pnpm 结论来自那篇的对比' },
      { kind: '被引用', target: '`.level-memory/onboarding/新同事.md`', note: '新人第一周必读' },
    ],
    history: [
      { index: 7, at: '2026-10-28T11:20', op: 'append', note: '补「CI 也用同一版本」一段' },
      { index: 6, at: '2026-10-20T15:04', op: 'annotate', note: '给 pnpm 段加注' },
      { index: 1, at: '2026-10-01T09:12', op: 'create', note: '建立本文' },
    ],
    body: '## 构建\n\n一律使用 pnpm。\n\n### CI\n\nCI 上也锁同一版本。\n\n## 测试\n\n用 `node:test`。',
    metaComment: '- 目前可信度高：连续三次编辑都在补充。\n- 「构建」与「测试」两节偏短。',
    status: 'active',
    ...overrides,
  }
}

describe('round-trip', () => {
  test('完整样本逐字往返（body 含 `---` 与代码块）', () => {
    const input = sample({
      body: [
        '## 构建',
        '',
        '```bash',
        'pnpm install --frozen-lockfile',
        '```',
        '',
        '---',
        '',
        '上面那条分隔线是正文的一部分，不是结构。',
        '',
        '## 测试',
        '',
        '用 `node:test`。',
      ].join('\n'),
    })
    const back = parseShapedDoc(renderShapedDoc(input))
    assert.ok(back !== undefined)

    assert.deepEqual(back.meta, input.meta)
    assert.equal(back.summary, input.summary)
    assert.deepEqual(back.relations, input.relations)
    assert.deepEqual(back.history, input.history)
    assert.equal(back.body, input.body, 'body must survive a "---" line and a fenced code block')
    assert.equal(back.metaComment, input.metaComment)
    assert.equal(back.status, input.status)
  })

  test('meta 里的特殊值也能往返（含冒号、引号、数字、布尔）', () => {
    const meta = {
      doc_id: 'doc_abc',
      version: 12,
      title: 'a: b "quoted" #hash',
      kind: 'skill',
      pinned: true,
      tags: ['x', 'y'],
    }
    const back = parseShapedDoc(renderShapedDoc(sample({ meta })))
    assert.deepEqual(back?.meta, meta)
  })

  test('空 body / 空元评论 / 空状态也能往返', () => {
    const back = parseShapedDoc(renderShapedDoc(sample({ body: '', metaComment: '', status: '' })))
    assert.equal(back?.body, '')
    assert.equal(back?.metaComment, '')
    assert.equal(back?.status, '')
  })

  test('status 不做取值校验（渲染层只管原样写出）', () => {
    const back = parseShapedDoc(renderShapedDoc(sample({ status: 'draft' })))
    assert.equal(back?.status, 'draft')
    // 非法值也原样写出：悄悄改成 active 会让往返失真。
    const weird = parseShapedDoc(renderShapedDoc(sample({ status: 'whatever' })))
    assert.equal(weird?.status, 'whatever')
  })

  test('**正文里的连续空行不被压缩**（渲染层不许悄悄改写正文）', () => {
    const body = '第一段\n\n\n\n第二段（中间有四连换行）'
    const back = parseShapedDoc(renderShapedDoc(sample({ body })))
    assert.equal(back?.body, body, 'global newline collapsing would silently rewrite the user body')
  })

  test('meta 为空对象也能往返（不写坏 frontmatter）', () => {
    const text = renderShapedDoc(sample({ meta: {} }))
    const back = parseShapedDoc(text)
    assert.ok(back !== undefined)
    assert.deepEqual(back.meta, {})
    assert.equal(back.summary, sample().summary, 'empty meta must not swallow the header')
  })
})

describe('硬约束一：文件头三块各只有 1 个片段', () => {
  test('用真实 splitPassages 断言：各 1 个片段', () => {
    const text = renderShapedDoc(sample())

    for (const title of [SHAPE_SECTIONS.SUMMARY, SHAPE_SECTIONS.RELATIONS, SHAPE_SECTIONS.HISTORY]) {
      const passages = splitPassages(sectionOf(text, title))
      assert.equal(passages.length, 1, `${title} must produce exactly 1 passage, got ${passages.length}`)
    }
  })

  test('**200 次编辑后仍然只有 1 个片段**（这条就是 §4.2 的全部理由）', () => {
    /** @type {{ index: number, at: string, op: string, note: string }[]} */
    const history = []
    for (let index = 1; index <= 200; index += 1) {
      history.push({ index, at: '2026-10-01T09:12', op: 'append', note: `第 ${index} 次编辑` })
    }
    const text = renderShapedDoc(sample({ history }))

    const passages = splitPassages(sectionOf(text, SHAPE_SECTIONS.HISTORY))
    assert.equal(passages.length, 1, '200 edits must still be ONE passage — otherwise they crowd out real content')
    assert.equal(parseShapedDoc(text)?.history.length, 200, 'and all 200 rows must still parse back')
  })

  test('这两段的原文里不得出现空行', () => {
    const text = renderShapedDoc(sample())
    for (const title of [SHAPE_SECTIONS.RELATIONS, SHAPE_SECTIONS.HISTORY]) {
      const section = sectionOf(text, title).trim()
      assert.equal(section.includes('\n\n'), false, `${title} must not contain a blank line (a blank line splits it into two passages)`)
    }
  })

  test('**正文前不得有 `---` 分隔线**（它会在「编辑历史」路径下多产出一个片段）', () => {
    const text = renderShapedDoc(sample())
    const section = sectionOf(text, SHAPE_SECTIONS.HISTORY)
    assert.equal(/^---$/m.test(section), false, 'a lone "---" here would become a second passage under 编辑历史')
  })
})

describe('接线契约：片段提取的正确单位是"段"，不是整文件', () => {
  test('按段提取：正文片段的路径不会串到「编辑历史」（正文以标题开头时）', () => {
    const text = renderShapedDoc(sample())
    const body = parseShapedDoc(text)?.body ?? ''
    const passages = splitPassages(body)
    assert.equal(
      passages.every((passage) => passage.path[0] !== SHAPE_SECTIONS.HISTORY),
      true,
      'body passages must not inherit the 编辑历史 path',
    )
    // 正文里有 `## 构建` / `## 测试`，路径就是它们自己。
    assert.deepEqual(passages.map((passage) => passage.path.join('/')), ['构建', '构建/CI', '测试'])
  })

  test('**整文件直接 splitPassages 会踩两个坑**（这条钉住陷阱本身，供接线方参考）', () => {
    const text = renderShapedDoc(sample())
    const passages = splitPassages(text)
    const rootPaths = passages.filter((passage) => passage.path.length === 0).map((passage) => passage.text)

    // 坑 1：frontmatter 块会变成一个路径为空的片段。
    assert.equal(rootPaths.some((entry) => entry.includes('doc_id:')), true, 'frontmatter becomes a root passage')

    // 坑 2：正文首个标题之前的内容会继承上一个标题（编辑历史）的路径。
    const historyPaths = passages.filter((passage) => passage.path[0] === SHAPE_SECTIONS.HISTORY)
    assert.ok(historyPaths.length >= 1)

    // 正确的做法在下面两条：先 parseShapedDoc，再对 body / 各段分别提取。
    assert.equal(splitPassages(sectionOf(text, SHAPE_SECTIONS.HISTORY)).length, 1)
    assert.equal(splitPassages(parseShapedDoc(text)?.body ?? '').every((passage) => passage.path[0] !== SHAPE_SECTIONS.HISTORY), true)
  })

  test('正文不以标题开头时，开头那一段落在**根路径**（按段提取是对的）', () => {
    const text = renderShapedDoc(sample({ body: '没有标题的开头。\n\n## 之后才有标题\n\n内容。' }))
    const passages = splitPassages(parseShapedDoc(text)?.body ?? '')
    assert.deepEqual(passages[0].path, [], 'splitting the body alone files leading text at the root — correct')
    assert.equal(passages[1].path[0], '之后才有标题')
  })
})

describe('单元格转义', () => {
  test('note 含换行 → `<br>`，且不引入空行', () => {
    const text = renderShapedDoc(sample({
      history: [{ index: 3, at: '2026-10-28T11:20', op: 'append', note: '第一行\n第二行' }],
    }))
    const section = sectionOf(text, SHAPE_SECTIONS.HISTORY)
    assert.match(section, /第一行<br>第二行/, 'newline must become <br>')
    assert.equal(section.includes('\n\n'), false, 'no blank line may be introduced')

    const passages = splitPassages(text).filter((passage) => passage.path[0] === SHAPE_SECTIONS.HISTORY)
    assert.equal(passages.length, 1, 'a raw newline here would have split this into two passages')
  })

  test('note 里的换行能解析回来（可辨认）', () => {
    const back = parseShapedDoc(renderShapedDoc(sample({
      history: [{ index: 3, at: '2026-10-28T11:20', op: 'append', note: '第一行\n第二行' }],
    })))
    assert.equal(back?.history[0].note, '第一行\n第二行')
  })

  test('note 里的 `|` 被转义，不会把一格劈成两格', () => {
    const text = renderShapedDoc(sample({
      relations: [{ kind: '依赖', target: 'a.md', note: 'A | B 两种写法' }],
    }))
    const back = parseShapedDoc(text)
    assert.equal(back?.relations.length, 1, 'an unescaped pipe would produce a phantom column')
    assert.equal(back?.relations[0].note, 'A | B 两种写法')
  })

  test('note 里的反斜杠不会破坏下一次转义（先转 `\\` 再转 `|`）', () => {
    const back = parseShapedDoc(renderShapedDoc(sample({
      relations: [{ kind: '依赖', target: 'a.md', note: 'C:\\path\\to\\file' }],
    })))
    assert.equal(back?.relations[0].note, 'C:\\path\\to\\file')
  })

  test('字面 `<br>` 会被解析成换行（已知损失，钉住行为）', () => {
    const back = parseShapedDoc(renderShapedDoc(sample({
      relations: [{ kind: '依赖', target: 'a.md', note: '用<br>分隔' }],
    })))
    assert.equal(back?.relations[0].note, '用\n分隔', 'documented tradeoff: literal <br> is not recoverable')
  })
})

describe('宽容但不装懂', () => {
  test('缺段 → 空值，不是 undefined', () => {
    const text = [
      '---',
      'doc_id: doc_x',
      '---',
      '',
      '## 内容简介',
      '',
      '只有这一段。',
      '',
    ].join('\n')
    const back = parseShapedDoc(text)
    assert.ok(back !== undefined)
    assert.equal(back.summary, '只有这一段。')
    assert.equal(back.relations.length, 0)
    assert.equal(back.history.length, 0)
    assert.equal(back.body, '')
    assert.equal(back.metaComment, '')
    assert.equal(back.status, '')
  })

  test('**完全没有文件头 → undefined**（旧文档迁移要靠这个判定）', () => {
    assert.equal(parseShapedDoc('# 旧文档\n\n正文内容。\n'), undefined)
    assert.equal(parseShapedDoc(''), undefined)
    assert.equal(parseShapedDoc(undefined), undefined)
  })

  test('frontmatter 坏了不拖垮结构解析（meta 给 `{}`）', () => {
    const text = ['---', '这不是合法的键值行', '---', '', '## 内容简介', '', '正文。', ''].join('\n')
    const back = parseShapedDoc(text)
    assert.ok(back !== undefined, 'a broken frontmatter must not make the whole document unreadable')
    assert.deepEqual(back.meta, {})
    assert.equal(back.summary, '正文。')
  })

  test('坏的历史行被跳过而不是抛错', () => {
    const rows = parseHistoryRows(['| # | 时间 | 操作 | 改了什么 |', '|---|---|---|---|', '| x | 坏行 | append | n |', '| 2 | t | op | note |'].join('\n'))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].index, 2)
  })
})

describe('空表格的处理', () => {
  test('空 relations / history 渲染成 `（无）`，解析回 []', () => {
    const text = renderShapedDoc(sample({ relations: [], history: [] }))
    assert.match(sectionOf(text, SHAPE_SECTIONS.RELATIONS), /（无）/)
    assert.match(sectionOf(text, SHAPE_SECTIONS.HISTORY), /（无）/)

    const back = parseShapedDoc(text)
    assert.deepEqual(back?.relations, [])
    assert.deepEqual(back?.history, [])
  })

  test('空表格仍只占 1 个片段', () => {
    const text = renderShapedDoc(sample({ relations: [], history: [] }))
    const passages = splitPassages(text)
    for (const title of [SHAPE_SECTIONS.RELATIONS, SHAPE_SECTIONS.HISTORY]) {
      assert.equal(passages.filter((passage) => passage.path[0] === title).length, 1)
    }
  })

  test('**空 history + 非空 body**：占位符不能被吞进正文', () => {
    const text = renderShapedDoc(sample({ relations: [], history: [], body: '正文第一行' }))
    const back = parseShapedDoc(text)
    assert.equal(back?.body, '正文第一行', 'the （无） placeholder belongs to the header, not the body')
    assert.deepEqual(back?.history, [])
    assert.deepEqual(back?.relations, [])
  })

  test('**空 relations + 空 history + 空 body**：body 为 `\'`\'`，不是占位符', () => {
    const back = parseShapedDoc(renderShapedDoc(sample({ relations: [], history: [], body: '' })))
    assert.equal(back?.body, '')
  })
})

describe('renderHistoryRow / parseHistoryRows', () => {
  test('单行往返', () => {
    const row = { index: 42, at: '2026-10-28T11:20', op: 'supersede', note: '把「用 npm」整段换掉' }
    const line = renderHistoryRow(row)
    assert.ok(line.startsWith('| 42 |'))
    assert.deepEqual(parseHistoryRows(line), [row])
  })

  test('多行往返，顺序保持不变（本层不排序）', () => {
    const rows = [
      { index: 9, at: 'c', op: 'append', note: 'n9' },
      { index: 1, at: 'a', op: 'create', note: 'n1' },
      { index: 5, at: 'b', op: 'annotate', note: 'n5' },
    ]
    const table = ['| # | 时间 | 操作 | 改了什么 |', '|---|---|---|---|', ...rows.map(renderHistoryRow)].join('\n')
    assert.deepEqual(parseHistoryRows(table), rows)
  })

  test('渲染结果不含空行（单段落约束）', () => {
    const line = renderHistoryRow({ index: 1, at: 'a', op: 'create', note: '多行\n说明' })
    assert.equal(line.includes('\n'), false)
  })
})

describe('导出面', () => {
  test('SHAPE_SECTIONS 的五个标题与设计要求一致', () => {
    assert.deepEqual(SHAPE_SECTIONS, {
      SUMMARY: '内容简介',
      RELATIONS: '文档关系',
      HISTORY: '编辑历史',
      META: '元评论',
      STATUS: '文件状态',
    })
  })

  test('DOC_FIELD_ORDER 是冻结数组且以 doc_id 开头', () => {
    assert.equal(Array.isArray(DOC_FIELD_ORDER), true)
    assert.equal(Object.isFrozen(DOC_FIELD_ORDER), true)
    assert.equal(DOC_FIELD_ORDER[0], 'doc_id')
  })

  test('渲染结果以换行结尾且没有三连空行', () => {
    const text = renderShapedDoc(sample())
    assert.ok(text.endsWith('\n'))
    assert.equal(/\n{3,}/.test(text), false)
  })

  test('**编辑历史里不出现 SHA 形态的 40 位十六进制**', () => {
    const text = renderShapedDoc(sample())
    assert.equal(/[0-9a-f]{40}/.test(text), false, 'history must not record commit SHAs (that is circular)')
  })
})