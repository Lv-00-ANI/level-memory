// 验证 memory-core 的公开导出：每个名字都必须真实存在且不是 undefined。
const base = 'file:///C:/Users/xingg/Desktop/%E8%AE%B0%E5%BF%86%E6%8F%92%E4%BB%B6/packages/memory-core/src/index.js'
const m = await import(base)
const names = Object.keys(m).sort()
console.log('导出总数:', names.length)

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
