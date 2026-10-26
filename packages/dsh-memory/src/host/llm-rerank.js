/**
 * LLM 精排 —— 没有向量档时的语义召回。
 *
 * ## 为什么需要第三档
 *
 * 默认档是 FTS（词形匹配）。它的局限很具体：**查询与记忆零词形重叠就完全
 * 召不到**。"怎么处理缓存失效"搜不到"避免前缀被改写"。
 *
 * 向量档能解决，但要用户配模型（API key 或本地 onnx 文件）。而 DSH 本身
 * **已经有一个可用的模型**——会话正在跑的那个。于是这里有了第三档：
 * 用会话自己的模型给候选打相关度分。
 *
 * 三档的关系：
 *
 * | 档位 | 成本 | 依赖 | 语义能力 |
 * |---|---|---|---|
 * | `fts` | 0 | 无 | 无（词形） |
 * | `llm` | 一次模型调用 | 会话模型 | 有（模型的理解） |
 * | `api` / `local` | 一次嵌入调用 | 外部/本地模型 | 有（向量空间） |
 *
 * ## 为什么是"精排"而不是"检索"
 *
 * 把整个记忆库喂给模型让它挑，成本随库大小线性增长且会撑爆上下文。
 * 所以先用 FTS 粗筛出几十条候选，再让模型在这几十条里选与排序。
 *
 * **这仍然受限于粗筛**：零词形重叠的记忆进不了候选集，模型也看不到。
 * 要彻底解决需要向量全库扫描，那是 `local` / `api` 档的活。这个限制写在
 * 文档里，不假装解决。
 *
 * ## 成本闸门
 *
 * 三个条件同时满足才调模型：
 *
 *   1. 候选数 ≥ 3（1–2 条没什么可排的）
 *   2. 查询非空且不是纯符号
 *   3. 距上次精排 ≥ `minIntervalMs`（默认 0，即每轮都可以）
 *
 * 精排失败一律**退回 FTS 顺序**，不抛错——召回不能因为精排坏了而崩。
 *
 * @module
 */

import { createHash } from 'node:crypto'

/** 少于这么多候选就不值得调模型。 */
export const MIN_CANDIDATES = 3

/** 一次最多给模型看多少条候选。 */
export const MAX_CANDIDATES = 24

/** 单条候选正文的最大字符数（送进 prompt 时截断）。 */
export const MAX_CANDIDATE_CHARS = 200

/**
 * 构建精排提示词。
 *
 * 要求模型输出 `{ranking: [{addr, score}]}`，`score` 在 0–1。
 *
 * 为什么不要求"只输出一个有序地址列表"：纯列表无法表达"这几条都不相关"。
 * 分数能表达——全部低分时，调用方可以把它们整体降权，而不是被迫挑一个
 * 最不差的当第一。
 *
 * @param {object} input
 * @param {string} input.query
 * @param {readonly { addr: string, kind: string, body: string }[]} input.candidates
 * @returns {string}
 */
export function buildRerankPrompt(input) {
  const listing = input.candidates
    .slice(0, MAX_CANDIDATES)
    .map((candidate) => `- addr: ${candidate.addr}\n  kind: ${candidate.kind}\n  body: ${candidate.body.slice(0, MAX_CANDIDATE_CHARS)}`)
    .join('\n')

  return [
    '你是一个记忆检索精排器。下面是一条查询和一批候选记忆。',
    '给每条候选打一个 0 到 1 的相关度分，表示它**对回答这条查询有多有用**。',
    '',
    '评分标准：',
    '- 1.0：直接回答了查询，或提供了查询必需的约束',
    '- 0.6–0.9：相关，但只覆盖一部分',
    '- 0.2–0.5：同一主题但用途不同',
    '- 0.0–0.1：不相关',
    '',
    '规则：',
    '1. 按语义相关性评分，**不要**因为词面重叠就给高分。',
    '2. 如果所有候选都不相关，就给全部低分——不要强行挑一个。',
    '3. 只对给出的地址评分，不要新增地址。',
    '4. 输出严格的 JSON：{"ranking":[{"addr":"...","score":0.8}]}',
    '不符合该形状的输出会被整体丢弃。',
    '',
    '<<<QUERY>>>',
    input.query.trim().slice(0, 1000),
    '<<<END>>>',
    '',
    '<<<CANDIDATES>>>',
    listing,
    '<<<END>>>',
  ].join('\n')
}

/**
 * 解析精排结果。
 *
 * 与整理解析同样的纪律：形状必须对、坏条目局部丢弃、**校验地址来自输入**。
 *
 * @param {string} text
 * @param {readonly string[]} knownAddrs
 * @returns {{ scores: Map<string, number>, rejected: string[] }}
 */
export function parseRerankResult(text, knownAddrs) {
  /** @type {Map<string, number>} */
  const scores = new Map()
  /** @type {string[]} */
  const rejected = []
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { scores, rejected: ['empty model output'] }
  }
  const cleaned = text.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()

  let payload
  try {
    payload = JSON.parse(cleaned)
  } catch (error) {
    return { scores, rejected: [`output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] }
  }
  if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.ranking)) {
    return { scores, rejected: ['output does not match the required {ranking:[...]} shape'] }
  }

  const known = new Set(knownAddrs)
  for (const [index, raw] of payload.ranking.entries()) {
    if (raw === null || typeof raw !== 'object') {
      rejected.push(`entry ${index} dropped: not an object`)
      continue
    }
    const addr = raw.addr
    if (typeof addr !== 'string' || !known.has(addr)) {
      rejected.push(`entry ${index} dropped: unknown address ${JSON.stringify(addr)}`)
      continue
    }
    const score = Number(raw.score)
    if (!Number.isFinite(score)) {
      rejected.push(`entry ${index} dropped: score is not a number`)
      continue
    }
    scores.set(addr, Math.min(1, Math.max(0, score)))
  }
  return { scores, rejected }
}

/**
 * 判断是否值得精排。
 *
 * @param {object} input
 * @param {string} input.query
 * @param {number} input.candidateCount
 * @param {boolean} [input.modelAvailable]
 * @returns {{ rerank: boolean, reason: string }}
 */
export function shouldRerank(input) {
  if (input.modelAvailable === false) {
    return { rerank: false, reason: 'no routed model is available' }
  }
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  if (query.length === 0) return { rerank: false, reason: 'empty query' }
  // 纯标点/纯符号查询没有语义可精排。
  if (!/[\p{L}\p{N}]/u.test(query)) {
    return { rerank: false, reason: 'query has no word characters to judge relevance by' }
  }
  if (input.candidateCount < MIN_CANDIDATES) {
    return { rerank: false, reason: `only ${input.candidateCount} candidate(s); at least ${MIN_CANDIDATES} are needed` }
  }
  return { rerank: true, reason: `${input.candidateCount} candidates` }
}

/**
 * 把模型的分数与 FTS 分数混合成最终排序分。
 *
 * ## 混合而不是替换
 *
 * 只用模型分会让"词形高度匹配但模型觉得一般"的条目掉得太狠；只用 FTS 分
 * 等于没做精排。混合保留两边的信号：
 *
 * ```
 * combined = weight·modelScore + (1 − weight)·ftsScore
 * ```
 *
 * ## 缺分数的候选
 *
 * 模型可能漏评某几条（没给分）。此时**不能**当 0 分——那是"确定不相关"的
 * 含义，而漏评只是"没评"。当作 `ftsScore` 处理，即不改变原有排序位置。
 *
 * @param {object} input
 * @param {readonly { addr: string, ftsScore: number }[]} input.candidates
 * @param {Map<string, number>} input.scores
 * @param {number} [input.weight]
 * @returns {{ addr: string, score: number }[]} 按分数降序。
 */
export function mergeScores(input) {
  const weight = Number.isFinite(input.weight) ? Math.min(1, Math.max(0, Number(input.weight))) : 0.7
  // FTS 的 bm25 是负值且无界，先归一化到 [0,1]（越大越相关）。
  const values = input.candidates.map((candidate) => Number(candidate.ftsScore))
  const finite = values.filter((value) => Number.isFinite(value))
  const min = finite.length > 0 ? Math.min(...finite) : 0
  const max = finite.length > 0 ? Math.max(...finite) : 0
  const span = max - min

  return input.candidates
    .map((candidate) => {
      const raw = Number(candidate.ftsScore)
      // bm25 越小越相关（负值），所以归一化要反过来。
      const ftsNormalized = span > 0 && Number.isFinite(raw) ? (max - raw) / span : 0.5
      const modelScore = input.scores.get(candidate.addr)
      const combined = modelScore === undefined
        ? ftsNormalized
        : weight * modelScore + (1 - weight) * ftsNormalized
      return { addr: candidate.addr, score: combined }
    })
    .sort((left, right) => (right.score - left.score) || (left.addr < right.addr ? -1 : left.addr > right.addr ? 1 : 0))
}

/**
 * 把一组地址压成稳定的短标识（用于审计与日志）。
 * @param {readonly string[]} addrs
 * @returns {string}
 */
export function digestAddrs(addrs) {
  return createHash('sha256').update([...addrs].sort().join('\u0000')).digest('hex').slice(0, 16)
}
