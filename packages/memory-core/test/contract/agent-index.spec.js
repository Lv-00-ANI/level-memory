/**
 * `.agent.md` 文档索引维护（`docs/agent-index.js`）的契约测试。
 *
 * 守的是需求里六条硬判据，而不是"函数能跑"：
 *
 * | 判据 | 为什么 |
 * |---|---|
 * | 表格单段（无空行） | `splitPassages` 以空行分段；索引会污染片段预算（形态层 §3.2） |
 * | 替换幂等 | 索引被反复刷新；不幂等会让文件每次刷新都漂移出噪音 diff |
 * | 不破坏其它节 | 索引服务只拥有索引节，其余节归文档整理服务（工作区 §2.2） |
 * | 插入位置确定 | 没有锚点时必须报错，不能猜位置把索引塞进正文 |
 * | 截断确定性 | 同样文档集合必须给同样列表，与插入顺序无关 |
 * | 纯字符串处理 | 不读盘不写盘，同样的输入必然同样的输出 |
 *
 * 第一条刻意用**真实的** `splitPassages` 断言，而不是"文本里没有空行"这种近似：
 * 约束的对象是片段数，不是空白字符。
 *
 * @module test/contract/agent-index.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  DOC_INDEX_HEADING,
  renderDocIndex,
  replaceDocIndexSection,
  selectIndexedDocs,
} from '../../src/docs/agent-index.js'
import { splitPassages } from '../../src/docs/anchor.js'
import { ERR } from '../../src/contract/errors.js'

// ══════════════════════════════════════════════════════════════════
// 测试辅助
// ══════════════════════════════════════════════════════════════════

/**
 * 取 `## <title>` 到下一个一级/二级标题之间的原文（含空行）。
 * 找不到该节返回 `undefined`（用以区分"节不存在"和"节为空"）。
 *
 * @param {string} text
 * @param {string} title
 * @returns {string | undefined}
 */
function sectionOf(text, title) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start < 0) return undefined
  /** @type {string[]} */
  const collected = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s{0,3}#{1,2}\s+/.test(lines[index])) break
    collected.push(lines[index])
  }
  return collected.join('\n')
}

/**
 * 某个二级标题所在行的下标；找不到返回 `-1`。
 *
 * @param {string} text
 * @param {string} title
 * @returns {number}
 */
function headingIndex(text, title) {
  return String(text)
    .split('\n')
    .findIndex((line) => line.trim() === `## ${title}`)
}

/**
 * 构造一份结构完整的 `.agent.md` 样本。
 *
 * @param {object} [options]
 * @param {boolean} [options.withIndex] 是否带「文档索引」节。
 * @returns {string}
 */
function agentDoc({ withIndex = true } = {}) {
  /** @type {string[]} */
  const parts = [
    '# 工作区指令',
    '',
    '## 内容简介',
    '',
    '本工作区收录这个项目的构建与协作约定。',
    '',
    '## 工作区内容介绍',
    '',
    '技术栈：Node.js。构建用 pnpm。主要目录：build/、onboarding/。',
    '',
  ]
  if (withIndex) {
    parts.push(
      '## 文档索引',
      '',
      '| 文档 | 一句话 | 状态 |',
      '|---|---|---|',
      '| 旧路径 | 旧描述 | active |',
      '',
    )
  }
  parts.push(
    '## 文档关系',
    '',
    '- 与 `.level-memory/build/工具链.md` 相关',
    '',
    '## 编辑历史',
    '',
    '| # | 时间 | 操作 | 改了什么 |',
    '|---|---|---|---|',
    '| 1 | 2026-10-01T09:00 | create | 建立 |',
    '',
    '## 元评论',
    '',
    '- 尚无',
    '',
    '## 文件状态',
    '',
    'active',
    '',
  )
  return parts.join('\n')
}

/** 一批状态混合的文档。 */
function mixedDocs() {
  return [
    { title: 'B 草稿', path: 'b.md', status: 'draft' },
    { title: 'Z 生效', path: 'z.md', status: 'active' },
    { title: 'A 草稿', path: 'a.md', status: 'draft' },
    { title: 'A 生效', path: 'aa.md', status: 'active' },
  ]
}

// ══════════════════════════════════════════════════════════════════
// 判据 1：表格单段（形态层 §3.2）
// ══════════════════════════════════════════════════════════════════

describe('renderDocIndex：表格必须单段（形态层 §3.2）', () => {
  test('输出不含空行，且经真实 splitPassages 断言只有 1 个片段', () => {
    const table = renderDocIndex({
      docs: [{ title: '构建约定', path: '.level-memory/build/构建约定.md', status: 'active' }],
    })
    assert.equal(table.includes('\n\n'), false, '表格内部不得出现空行')
    assert.equal(splitPassages(table).length, 1, '整张表必须只贡献 1 个片段')
  })

  test('**含换行的 title 必须转义**：输出无空行，换行变 <br>', () => {
    const table = renderDocIndex({
      docs: [{ title: '第一行\n第二行', path: '.level-memory/a.md', status: 'active' }],
    })
    assert.equal(table.includes('\n\n'), false, '未转义的换行会把 1 个片段劈成 2 个')
    assert.ok(table.includes('<br>'), '单元格里的换行必须转义成 <br>')
    assert.equal(table.includes('第一行\n第二行'), false, '不得以真实换行写入单元格')
    assert.equal(splitPassages(table).length, 1)
  })

  test('表头固定为三列：文档 | 一句话 | 状态', () => {
    const [header, divider] = renderDocIndex({ docs: [] }).split('\n')
    assert.equal(header, '| 文档 | 一句话 | 状态 |')
    assert.equal(divider, '|---|---|---|')
  })

  test('单元格里的 `|` 被转义，不会劈开列', () => {
    const table = renderDocIndex({
      docs: [{ title: 'a|b', path: '.level-memory/a.md', status: 'active' }],
    })
    assert.ok(table.includes('a\\|b'), '`|` 是列分隔符，必须转义成 `\\|`')
  })

  test('空文档集只有表头与分隔线，且仍然没有空行', () => {
    const table = renderDocIndex({ docs: [] })
    assert.equal(table, '| 文档 | 一句话 | 状态 |\n|---|---|---|')
    assert.equal(table.includes('\n\n'), false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 5：截断确定性（§10.2 预算）
// ══════════════════════════════════════════════════════════════════

describe('selectIndexedDocs：预算约束与确定性排序', () => {
  test('排序规则：active 优先 → 标题字典序', () => {
    const { selected } = selectIndexedDocs({ docs: mixedDocs() })
    assert.deepEqual(
      selected.map((doc) => doc.title),
      ['A 生效', 'Z 生效', 'A 草稿', 'B 草稿'],
    )
  })

  test('**同样输入、不同插入顺序，selected 顺序完全一致**', () => {
    const docs = mixedDocs()
    const forward = selectIndexedDocs({ docs })
    const backward = selectIndexedDocs({ docs: [...docs].reverse() })
    // 再造一个伪随机顺序，进一步确认不依赖插入顺序。
    const shuffled = selectIndexedDocs({ docs: [docs[2], docs[0], docs[3], docs[1]] })

    assert.deepEqual(
      forward.selected.map((doc) => doc.path),
      backward.selected.map((doc) => doc.path),
    )
    assert.deepEqual(
      forward.selected.map((doc) => doc.path),
      shuffled.selected.map((doc) => doc.path),
    )
    assert.equal(backward.omitted, forward.omitted)
    assert.equal(shuffled.omitted, forward.omitted)
  })

  test('超出 maxItems 时截断，omitted 计数正确', () => {
    const docs = Array.from({ length: 5 }, (_, index) => ({
      title: `文档${index}`,
      path: `d${index}.md`,
      status: index === 0 ? 'active' : 'draft',
    }))
    const { selected, omitted } = selectIndexedDocs({ docs, maxItems: 2 })
    assert.equal(selected.length, 2)
    assert.equal(omitted, 3)
    assert.equal(selected[0].title, '文档0', 'active 必须排在最前面并优先进入预算')
  })

  test('只保留「使用」层与顶层文档，排除暂存/归档', () => {
    const docs = [
      { title: '顶层文档', path: 'top.md', status: 'active' }, // layer 缺省 = 顶层
      { title: '使用技能', path: 'skill/使用/a.md', status: 'active', layer: '使用' },
      { title: '暂存技能', path: 'skill/暂存/b.md', status: 'active', layer: '暂存' },
      { title: '归档技能', path: 'skill/归档/c.md', status: 'active', layer: '归档' },
      { title: '显式顶层', path: 'explicit.md', status: 'active', layer: '顶层' },
    ]
    const { selected } = selectIndexedDocs({ docs })
    assert.deepEqual(
      selected.map((doc) => doc.title).sort(),
      ['使用技能', '显式顶层', '顶层文档'].sort(),
    )
  })

  test('不改动传入的数组（纯函数）', () => {
    const docs = mixedDocs()
    const before = docs.map((doc) => doc.title)
    selectIndexedDocs({ docs })
    assert.deepEqual(docs.map((doc) => doc.title), before)
  })

  test('默认预算为 40', () => {
    const docs = Array.from({ length: 50 }, (_, index) => ({
      title: `t${String(index).padStart(2, '0')}`,
      path: `p${index}.md`,
      status: 'active',
    }))
    const { selected, omitted } = selectIndexedDocs({ docs })
    assert.equal(selected.length, 40)
    assert.equal(omitted, 10)
  })

  test('maxItems 非法时回退到默认 40（不因为手滑的参数崩掉索引）', () => {
    const docs = Array.from({ length: 45 }, (_, index) => ({
      title: `t${index}`,
      path: `p${index}.md`,
      status: 'active',
    }))
    const { selected } = selectIndexedDocs({ docs, maxItems: -1 })
    assert.equal(selected.length, 40)
  })
})

describe('renderDocIndex：预算提示行', () => {
  test('omitted > 0 时表格末尾有一行提示，且整表仍为单段', () => {
    const docs = Array.from({ length: 3 }, (_, index) => ({
      title: `文档${index}`,
      path: `d${index}.md`,
      status: 'active',
    }))
    const table = renderDocIndex({ docs, maxItems: 1 })
    const lines = table.split('\n')
    const last = lines[lines.length - 1]
    assert.ok(last.includes('另有 2 篇未列出'), '提示行必须报出被省略的篇数')
    assert.ok(last.includes('请用文档查询工具'))
    assert.equal(table.includes('\n\n'), false)
    assert.equal(splitPassages(table).length, 1, '提示行也必须是表格行，不能另起段落')
  })

  test('omitted 为 0 时不出现提示行', () => {
    const table = renderDocIndex({ docs: [{ title: 'a', path: 'a.md', status: 'active' }] })
    assert.equal(table.includes('未列出'), false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 2 / 3：替换幂等 + 不破坏其它节
// ══════════════════════════════════════════════════════════════════

describe('replaceDocIndexSection：替换、幂等与其它节保护', () => {
  test('替换已存在的节：内容变成新表', () => {
    const text = agentDoc({ withIndex: true })
    const newTable = renderDocIndex({
      docs: [{ title: '新文档', path: '.level-memory/new.md', status: 'active' }],
    })
    const out = replaceDocIndexSection({ text, indexTable: newTable })
    assert.equal(sectionOf(out, DOC_INDEX_HEADING)?.trim(), newTable.trim())
    assert.equal(sectionOf(out, DOC_INDEX_HEADING)?.includes('旧描述'), false, '旧内容必须被整体替换掉')
  })

  test('**只替换索引节**：索引节前后的字节逐字相同', () => {
    const text = agentDoc({ withIndex: true })
    const newTable = renderDocIndex({
      docs: [{ title: '新文档', path: '.level-memory/new.md', status: 'active' }],
    })
    const out = replaceDocIndexSection({ text, indexTable: newTable })

    const lines = text.split('\n')
    const start = lines.findIndex((line) => line.trim() === `## ${DOC_INDEX_HEADING}`)
    let end = lines.length
    for (let index = start + 1; index < lines.length; index += 1) {
      if (/^\s{0,3}#{1,2}\s+/.test(lines[index])) {
        end = index
        break
      }
    }
    const prefix = lines.slice(0, start + 1).join('\n')
    const suffix = lines.slice(end).join('\n')

    assert.ok(out.startsWith(prefix), '索引节标题之前（含标题行）必须逐字不变')
    assert.ok(out.endsWith(suffix), '索引节之后必须逐字不变')
  })

  test('**其它各节内容逐一保持不变**', () => {
    const text = agentDoc({ withIndex: true })
    const newTable = renderDocIndex({
      docs: [{ title: '新文档', path: '.level-memory/new.md', status: 'active' }],
    })
    const out = replaceDocIndexSection({ text, indexTable: newTable })
    for (const title of ['内容简介', '工作区内容介绍', '文档关系', '编辑历史', '元评论', '文件状态']) {
      assert.equal(sectionOf(out, title), sectionOf(text, title), `「${title}」节必须一个字节都不变`)
    }
  })

  test('**幂等**：连调两次，第二次逐字节相同（替换路径）', () => {
    const text = agentDoc({ withIndex: true })
    const newTable = renderDocIndex({ docs: mixedDocs() })
    const once = replaceDocIndexSection({ text, indexTable: newTable })
    const twice = replaceDocIndexSection({ text: once, indexTable: newTable })
    assert.equal(twice, once, '同样的输入重复调用，输出必须逐字节相同')
  })

  test('**幂等**：连调三次仍稳定（反复刷新不乱长）', () => {
    const text = agentDoc({ withIndex: true })
    const newTable = renderDocIndex({ docs: mixedDocs() })
    let current = text
    const outputs = []
    for (let round = 0; round < 3; round += 1) {
      current = replaceDocIndexSection({ text: current, indexTable: newTable })
      outputs.push(current)
    }
    assert.equal(outputs[1], outputs[0])
    assert.equal(outputs[2], outputs[0])
  })

  test('**幂等**：插入路径同样稳定', () => {
    const text = agentDoc({ withIndex: false })
    const newTable = renderDocIndex({
      docs: [{ title: '新文档', path: '.level-memory/new.md', status: 'active' }],
    })
    const once = replaceDocIndexSection({ text, indexTable: newTable })
    const twice = replaceDocIndexSection({ text: once, indexTable: newTable })
    assert.equal(twice, once)
  })

  test('indexTable 里混入的空行会被抹掉（强制表内单段）', () => {
    const text = agentDoc({ withIndex: true })
    const messy = '| 文档 | 一句话 | 状态 |\n|---|---|---|\n\n| a.md | x | active |'
    const out = replaceDocIndexSection({ text, indexTable: messy })
    const body = sectionOf(out, DOC_INDEX_HEADING)?.trim() ?? ''
    assert.equal(body.includes('\n\n'), false, '表格内部不得有空行')
  })

  test('保留输入的行尾风格（CRLF 输入仍输出 CRLF）', () => {
    const text = agentDoc({ withIndex: false }).replace(/\n/g, '\r\n')
    const out = replaceDocIndexSection({ text, indexTable: renderDocIndex({ docs: [] }) })
    assert.ok(out.includes('\r\n'), '应保留 CRLF')
    assert.equal(out.replace(/\r\n/g, '').includes('\n'), false, '不应混入裸 LF')
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 4：插入位置确定（不得猜位置）
// ══════════════════════════════════════════════════════════════════

describe('replaceDocIndexSection：插入位置确定', () => {
  test('没有该节时，插到「工作区内容介绍」之后、「文档关系」之前', () => {
    const text = agentDoc({ withIndex: false })
    const newTable = renderDocIndex({
      docs: [{ title: '新文档', path: '.level-memory/new.md', status: 'active' }],
    })
    const out = replaceDocIndexSection({ text, indexTable: newTable })

    const intro = headingIndex(out, '工作区内容介绍')
    const index = headingIndex(out, DOC_INDEX_HEADING)
    const relations = headingIndex(out, '文档关系')
    assert.ok(intro >= 0 && index >= 0 && relations >= 0)
    assert.ok(intro < index, '索引必须在「工作区内容介绍」之后')
    assert.ok(index < relations, '索引必须在「文档关系」之前')
  })

  test('缺「工作区内容介绍」时，插到「内容简介」之后', () => {
    const text = ['## 内容简介', '', '一句话简介。', '', '## 文档关系', '', '- x', ''].join('\n')
    const newTable = renderDocIndex({
      docs: [{ title: '新文档', path: '.level-memory/new.md', status: 'active' }],
    })
    const out = replaceDocIndexSection({ text, indexTable: newTable })

    const summary = headingIndex(out, '内容简介')
    const index = headingIndex(out, DOC_INDEX_HEADING)
    const relations = headingIndex(out, '文档关系')
    assert.ok(summary < index && index < relations, '索引必须落在「内容简介」之后、「文档关系」之前')
    assert.equal(sectionOf(out, '内容简介')?.trim(), '一句话简介。', '「内容简介」内容不得被改动')
  })

  test('**两个锚点都没有时抛 E_INVALID_REQUEST，不猜位置**', () => {
    const text = '# 标题\n\n## 文档关系\n\n- x\n'
    assert.throws(
      () => replaceDocIndexSection({ text, indexTable: renderDocIndex({ docs: [] }) }),
      (error) => {
        assert.equal(error.code, ERR.INVALID_REQUEST)
        return true
      },
    )
  })

  test('插入路径也不破坏其它节', () => {
    const text = agentDoc({ withIndex: false })
    const newTable = renderDocIndex({ docs: mixedDocs() })
    const out = replaceDocIndexSection({ text, indexTable: newTable })
    for (const title of ['内容简介', '工作区内容介绍', '文档关系', '编辑历史', '元评论', '文件状态']) {
      assert.equal(sectionOf(out, title), sectionOf(text, title), `「${title}」节必须保持不变`)
    }
  })
})

// ══════════════════════════════════════════════════════════════════
// 判据 6：纯字符串（不依赖磁盘）—— 常量与形状自检
// ══════════════════════════════════════════════════════════════════

describe('模块契约自检', () => {
  test('节标题常量固定为「文档索引」', () => {
    assert.equal(DOC_INDEX_HEADING, '文档索引')
  })

  test('替换是全字符串运算：不抛类型错误、不改写入参', () => {
    const text = agentDoc({ withIndex: true })
    const copy = String(text)
    replaceDocIndexSection({ text, indexTable: renderDocIndex({ docs: mixedDocs() }) })
    assert.equal(text, copy, '输入字符串必须保持不变（纯函数）')
  })
})
