// 验证 memory-core 的公开导出：每个名字都必须真实存在且不是 undefined。
//
// 模块路径从 `import.meta.url` 推导（本文件在 `<pkg>/scripts/` 下）。
// 早先硬编码了开发机的绝对路径，换机器就 `ERR_MODULE_NOT_FOUND`。
const PKG = new URL('..', import.meta.url)
const m = await import(new URL('src/index.js', PKG).href)
const names = Object.keys(m).sort()
console.log('导出总数:', names.length)

// ── 文档里的数字必须与真实导出数一致 ──
//
// `docs/memory-core-API参考.md` 开头写着"导出总数 N"。那个 N 会随实现漂移，
// 而**一个自称准确的文档比没有文档更糟**：读的人会拿它当基准。
//
// 所以这里机械核对。改导出就该改文档，否则红。
const docUrl = new URL('../../docs/memory-core-API参考.md', PKG)
let docText = ''
try {
  docText = await (await import('node:fs/promises')).readFile(docUrl, 'utf8')
} catch {
  console.log('  （未找到 API 参考文档，跳过数字核对）')
}
if (docText.length > 0) {
  const claimed = /导出总数\s*\*\*(\d+)\*\*/.exec(docText)
  if (claimed === null) {
    console.log('  API 参考文档里没写导出总数（应为「导出总数 **N**」）')
    process.exitCode = 1
  } else if (Number(claimed[1]) !== names.length) {
    console.log(`  API 参考文档说 ${claimed[1]} 个，实际 ${names.length} 个 —— 改一个就该改另一个`)
    process.exitCode = 1
  } else {
    console.log(`  文档数字一致：${names.length}`)
  }
}

const missing = []
for (const name of names) {
  if (m[name] === undefined) missing.push(name)
}
console.log('undefined 导出:', missing.length === 0 ? '无' : missing.join(', '))

// 按模块分组打印，便于人工核对
const groups = {
  契约: ['MEMORY_KINDS', 'ERR', 'MemoryError', 'INVARIANTS', 'checkPlan', 'clamp01'],
  形态档: ['LENGTH_TIERS', 'STRUCTURE_TIERS', 'classifyShape', 'suggestedBudget', 'validateShape'],
  LLM修正: ['reviseForWrite', 'buildRevisePrompt', 'parseReviseResult', 'shapeFields'],
  分类: ['ClassificationEngine', 'parseAtom', 'atomsMentionedIn', 'intentToText'],
  别名: ['ALIAS_FACET', 'aliasesFromRecords', 'mergeAliases', 'toPhraseIndex', 'renderAliasBody'],
  归并: ['MERGE_FACET', 'mergesFromRecords', 'longTailAtoms', 'parseMergeSuggestions', 'applyMerges'],
  向量: ['HashEmbedder', 'encodeSparse', 'cosine', 'scoreFromCosine'],
  文档锚点: ['splitPassages', 'createAnchor', 'resolveAnchor', 'hashPassage', 'ANCHOR_STATES'],
  文档存储: ['DocStore', 'DOC_OPERATIONS', 'parseDocText', 'appendToSection', 'supersedeSection'],
  服务: ['MemoryService', 'formatAnchor', 'parseAnchor', 'RRF_K', 'CHANNEL_WEIGHTS'],
  注入: ['fillSegment', 'truncateForBudget', 'compileInjectionPlan', 'estimateTokens'],
}
let bad = 0
for (const [label, list] of Object.entries(groups)) {
  const absent = list.filter((n) => m[n] === undefined)
  if (absent.length > 0) { console.log(`  ${label}: 缺 ${absent.join(', ')}`); bad++ }
  else console.log(`  ${label}: OK`)
}
process.exitCode = bad === 0 && missing.length === 0 ? 0 : 1
