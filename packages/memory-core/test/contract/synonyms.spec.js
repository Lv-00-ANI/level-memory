/**
 * 跨语言别名测试 —— 让中文值与英文别名表互通。
 *
 * 这是 §13.4 定位出的缺口的修复：别名表的目标值全是英文，
 * 所以 facets 一旦写成中文，别名展开就接不上。
 *
 * 修法不是"把别名表改成中文"（那会让英文 facets 失效），而是
 * **让一个值的所有形式互通**：`build` 与 `构建`/`打包`/`编译` 属于
 * 同一个等价类，值写成哪种语言都能被任一说法的查询命中。
 *
 * @module test/contract/synonyms.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_ALIASES, atomsMentionedIn } from '../../src/classify/atoms.js'
import { buildSynonymIndex, formsOf, mentionsAnyForm } from '../../src/classify/synonyms.js'

// ══════════════════════════════════════════════════════════════════
// 等价类
// ══════════════════════════════════════════════════════════════════

describe('buildSynonymIndex：并查集算完整等价类', () => {
  const index = buildSynonymIndex(DEFAULT_ALIASES)

  test('build 与它的中文说法同属一类', () => {
    const forms = formsOf('build', index)
    assert.ok(forms.includes('build'))
    assert.ok(forms.includes('构建'))
    assert.ok(forms.includes('打包'))
    assert.ok(forms.includes('编译'))
  })

  test('**中文值也拿到完整等价类**（不只是它自己）', () => {
    // 这是修掉的具体缺陷：早期逐条累加，`构建` 只有 `{build, 构建}`，
    // 缺了 `编译`/`打包`——因为那条边只连了 `构建` 与 `build`。
    const forms = formsOf('构建', index)
    assert.ok(forms.includes('编译'), 'a Chinese form must see every sibling form')
    assert.ok(forms.includes('打包'))
    assert.deepEqual([...forms].sort(), [...formsOf('build', index)].sort(), 'both must be in the same class')
  })

  test('pnpm 与它的中文说法同属一类', () => {
    const forms = formsOf('pnpm', index)
    assert.ok(forms.includes('包管理器'))
    assert.ok(forms.includes('装依赖'))
  })

  test('未在别名表里的值只有它自己', () => {
    assert.deepEqual(formsOf('某个没收录的值', index), ['某个没收录的值'])
  })

  test('空值返回空数组', () => {
    assert.deepEqual(formsOf('', index), [])
  })
})

describe('mentionsAnyForm', () => {
  test('任一形式命中就算命中', () => {
    assert.equal(mentionsAnyForm('我要打包', ['build', '打包']), true)
  })

  test('都不命中返回 false', () => {
    assert.equal(mentionsAnyForm('毫不相关', ['build', '打包']), false)
  })

  test('空 haystack 返回 false', () => {
    assert.equal(mentionsAnyForm('', ['build']), false)
  })
})

// ══════════════════════════════════════════════════════════════════
// 端到端：中文词表能被中文查询命中
// ══════════════════════════════════════════════════════════════════

describe('atomsMentionedIn：中文值与英文别名表互通', () => {
  const zhVocabulary = ['domain:构建', 'domain:测试', 'domain:缓存', 'tool:pnpm']

  test('中文查询命中中文值', () => {
    assert.deepEqual(atomsMentionedIn('构建用哪个', zhVocabulary), ['domain:构建'])
    assert.deepEqual(atomsMentionedIn('测试挂了先做什么', zhVocabulary), ['domain:测试'])
  })

  test('**同义说法也能命中**（不只原文）', () => {
    // "打包"、"编译" 都不在查询的原字里，但它们是 build 的等价形式。
    assert.deepEqual(atomsMentionedIn('打包脚本怎么配置', zhVocabulary), ['domain:构建'])
    assert.deepEqual(atomsMentionedIn('编译怎么配', zhVocabulary), ['domain:构建'])
  })

  test('英文值仍然工作（没有退步）', () => {
    const enVocabulary = ['domain:build', 'domain:test', 'tool:pnpm']
    assert.deepEqual(atomsMentionedIn('构建用哪个', enVocabulary), ['domain:build'])
    assert.deepEqual(atomsMentionedIn('测试挂了', enVocabulary), ['domain:test'])
  })

  test('同一查询在两种语言词表上得到对应的结果', () => {
    const en = atomsMentionedIn('构建用哪个', ['domain:build'])
    const zh = atomsMentionedIn('构建用哪个', ['domain:构建'])
    assert.equal(en.length, 1)
    assert.equal(zh.length, 1)
    assert.equal(en[0].split(':')[1], 'build')
    assert.equal(zh[0].split(':')[1], '构建')
  })
})

// ══════════════════════════════════════════════════════════════════
// 记忆层面的效果（评测口径）
// ══════════════════════════════════════════════════════════════════

describe('记忆层：中文 facets 的召回不低于英文', () => {
  test('等价类让两种语言都路由到概念', async () => {
    const { MemoryService } = await import('../../src/service.js')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const home = mkdtempSync(join(tmpdir(), 'mc-syn-'))
    const service = new MemoryService({ home, now: () => '2026-10-27T00:00:00.000Z' })
    service.open()
    try {
      // 中文 facets。
      service.write(
        { body: '构建一律使用 pnpm', kind: 'fact', facets: ['domain:构建', 'tool:pnpm'], scope: 'global', bypassGate: true },
        { turn: 1 },
      )
      for (const query of ['构建用哪个包管理器', '打包脚本怎么配', '编译用什么工具']) {
        const result = service.recall({ query })
        assert.ok(result.classified, `"${query}" must route to a concept`)
        assert.ok(result.candidates.length > 0, `"${query}" must find the memory`)
      }
    } finally {
      service.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
