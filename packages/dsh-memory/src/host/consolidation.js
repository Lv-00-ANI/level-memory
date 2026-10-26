/**
 * 记忆库整理 —— 让模型定期审视整个记忆库并合并重复项。
 *
 * ## 为什么需要它
 *
 * 内容寻址能去掉**逐字重复**（同一句话写两次得到同一个 `mem://` 地址）。
 * 但它去不掉**换了个说法的同一件事**：
 *
 *   - "构建用 pnpm"
 *   - "这个项目用 pnpm 构建"
 *   - "pnpm 是构建工具"
 *
 * 三条独立的记忆占三个注入槽位、三个预算额度，而它们说的是同一件事。
 * 时间一长，注入槽被同义句挤满，真正新的信息反而进不来。
 *
 * ## 为什么这件事必须由模型做
 *
 * 判断"这两句话是不是同一件事"需要语义理解。字符串相似度会同时犯两类错：
 *
 *   - 把"用 pnpm"和"不用 npm"判成相似（它们措辞接近、语义相反）
 *   - 把"构建用 pnpm"和"构建命令是 pnpm build"判成不同（它们其实互补）
 *
 * 所以只有模型能可靠地做这个判断。
 *
 * ## 一条硬约束：只合并，不删除
 *
 * 操作只有一种：**merge**。给一组地址与一条规范正文，系统会：
 *
 *   1. 把规范正文作为新记忆写入（内容寻址自动去重）
 *   2. 把旧的那组标记为 `superseded`，`superseded_by` 指向新的
 *
 * **不做 retire / 删除**。理由：判断"这条记忆没价值"比判断"这两条是同一件
 * 事"风险高得多。前者会让系统静默丢信息，后者只是换个说法保留。
 *
 * 这也符合 harness 原则 11（记忆长期保留）：被合并的旧条目仍在库里，
 * 仍可追溯到"我们曾经这样表述过"。
 *
 * ## 成本闸门
 *
 * 整理要调一次模型，而且输入是整个记忆库的摘要。所以两个条件都要满足：
 *
 *   - 距上次整理 ≥ `minIntervalTurns`（默认 50 轮）
 *   - 活跃记忆数 ≥ `minEntries`（默认 20 条）
 *
 * 任一条不满足就不跑。一个只有 3 条记忆的库没有整理的必要。
 *
 * @module
 */

import { MAX_BODY_CHARS } from '../features/llm-extraction/prompt.js'

/** 默认整理间隔（轮）。 */
export const DEFAULT_MIN_INTERVAL_TURNS = 50

/** 默认触发整理的最小活跃条目数。 */
export const DEFAULT_MIN_ENTRIES = 20

/** 一次整理最多处理多少条记忆（防止 prompt 爆掉）。 */
export const MAX_ENTRIES_PER_PASS = 80

/** 单次整理最多返回多少组合并。 */
export const MAX_MERGES = 20

/**
 * 判定是否该跑一次整理。
 *
 * @param {object} input
 * @param {number} input.currentTurn
 * @param {number} input.lastRunTurn 上次整理的轮次（没跑过传 -1）。
 * @param {number} input.activeCount 活跃记忆数。
 * @param {number} [input.minIntervalTurns]
 * @param {number} [input.minEntries]
 * @param {boolean} [input.modelAvailable]
 * @returns {{ run: boolean, reason: string }}
 */
export function shouldConsolidate(input) {
  if (input.modelAvailable === false) {
    return { run: false, reason: 'no routed model is available for consolidation' }
  }
  const minInterval = input.minIntervalTurns ?? DEFAULT_MIN_INTERVAL_TURNS
  const minEntries = input.minEntries ?? DEFAULT_MIN_ENTRIES

  if (input.activeCount < minEntries) {
    return { run: false, reason: `only ${input.activeCount} active memories; ${minEntries} are needed before consolidating` }
  }
  if (input.lastRunTurn >= 0 && input.currentTurn - input.lastRunTurn < minInterval) {
    return {
      run: false,
      reason: `last consolidation was ${input.currentTurn - input.lastRunTurn} turn(s) ago; interval is ${minInterval}`,
    }
  }
  return { run: true, reason: `${input.activeCount} active memories and interval elapsed` }
}

/**
 * 构建整理提示词。
 *
 * 三条设计要点：
 *
 * 1. **给出地址而不是序号**：模型返回的地址可以直接定位，不需要我们再
 *    维护一份"序号 → 地址"的映射（那份映射会在模型数错时静默错位）。
 * 2. **明确"不确定就不要合并"**：模型倾向于多合并（那是它的输出偏好），
 *    而错误合并会把两条不同的记忆压成一条。给出明确的保守指令。
 * 3. **要求保留专有名词原文**：路径、命令、版本号改写会让记忆失去可执行性。
 *
 * @param {object} input
 * @param {readonly { addr: string, kind: string, body: string }[]} input.entries
 * @returns {string}
 */
export function buildConsolidationPrompt(input) {
  const listing = input.entries
    .slice(0, MAX_ENTRIES_PER_PASS)
    .map((entry) => `- addr: ${entry.addr}\n  kind: ${entry.kind}\n  body: ${entry.body}`)
    .join('\n')

  return [
    '你是记忆库整理器。下面是当前的记忆条目列表。找出**说的是同一件事**的条目组，',
    '为每组给出一条规范的合并正文。',
    '',
    '严格规则：',
    '1. 只合并**语义确实相同**的条目。措辞相近但含义不同（例如"用 pnpm"与"不用 pnpm"）',
    '   **绝不合并**。',
    '2. 只要有一点不确定，就不要合并——错误合并会丢掉真实信息。',
    '3. 合并后的正文要**自包含**（不依赖上下文能读懂），并保留专有名词、路径、',
    '   命令、版本号、错误码的原文。',
    `4. 合并后的 kind 必须是这一组里最贴切的一个（fact / preference / decision / pitfall / task_state）。`,
    `5. 每组最多 ${MAX_MERGES} 组；正文不超过 ${MAX_BODY_CHARS} 字符。`,
    '6. 如果没有需要合并的，输出 {"merges":[]}。',
    '',
    '输出严格的 JSON，形如：',
    '{"merges":[{"addrs":["mem://dsh-plugin/aaa","mem://dsh-plugin/bbb"],"kind":"fact","body":"..."}]}',
    '不符合该形状的输出会被整体丢弃。',
    '',
    '<<<ENTRIES>>>',
    listing,
    '<<<END>>>',
  ].join('\n')
}

/**
 * 解析整理结果。
 *
 * 防御与抽取解析一致：整体形状必须对，坏组**局部丢弃**。另外多做一件事——
 * **校验地址确实出现在输入里**。模型会编地址（尤其是长 hex 串），而一个
 * 编出来的地址会让 `supersedeBy` 静默无事发生。
 *
 * @param {string} text
 * @param {readonly string[]} knownAddrs 输入里出现过的地址（用于校验）。
 * @returns {{ merges: { addrs: string[], kind: string, body: string }[], rejected: string[] }}
 */
export function parseConsolidationResult(text, knownAddrs) {
  /** @type {{ addrs: string[], kind: string, body: string }[]} */
  const merges = []
  /** @type {string[]} */
  const rejected = []
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { merges, rejected: ['empty model output'] }
  }
  const cleaned = text.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()

  let payload
  try {
    payload = JSON.parse(cleaned)
  } catch (error) {
    return { merges, rejected: [`output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] }
  }
  if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.merges)) {
    return { merges, rejected: ['output does not match the required {merges:[...]} shape'] }
  }

  const known = new Set(knownAddrs)
  const validKinds = new Set(['fact', 'preference', 'decision', 'pitfall', 'task_state'])

  for (const [index, raw] of payload.merges.entries()) {
    if (index >= MAX_MERGES) {
      rejected.push(`merge ${index} dropped: exceeds the ${MAX_MERGES}-group limit`)
      continue
    }
    if (raw === null || typeof raw !== 'object') {
      rejected.push(`merge ${index} dropped: not an object`)
      continue
    }
    const addrsRaw = raw.addrs
    if (!Array.isArray(addrsRaw) || addrsRaw.length < 2) {
      rejected.push(`merge ${index} dropped: needs at least two addresses`)
      continue
    }
    /** @type {string[]} */
    const addrs = []
    /** @type {string[]} */
    const unknown = []
    for (const addr of addrsRaw) {
      if (typeof addr !== 'string') continue
      if (!known.has(addr)) {
        unknown.push(addr)
        continue
      }
      if (!addrs.includes(addr)) addrs.push(addr)
    }
    if (unknown.length > 0) {
      // 模型编了地址：整组丢弃。部分应用会让"这条被合并了但那条没有"，
      // 状态不一致比不合并更糟。
      rejected.push(`merge ${index} dropped: unknown address(es) ${unknown.slice(0, 3).join(', ')}`)
      continue
    }
    if (addrs.length < 2) {
      rejected.push(`merge ${index} dropped: only ${addrs.length} valid address(es) after validation`)
      continue
    }
    const kind = raw.kind
    if (typeof kind !== 'string' || !validKinds.has(kind)) {
      rejected.push(`merge ${index} dropped: unknown kind ${JSON.stringify(kind)}`)
      continue
    }
    const body = raw.body
    if (typeof body !== 'string' || body.trim().length === 0) {
      rejected.push(`merge ${index} dropped: body is empty`)
      continue
    }
    merges.push({ addrs, kind, body: body.trim().slice(0, MAX_BODY_CHARS) })
  }
  return { merges, rejected }
}

/**
 * 整理的运行时状态。
 */
export class ConsolidationState {
  constructor() {
    /** @type {number} 上次整理的轮次。 */
    this.lastRunTurn = -1
    /** @type {number} 跑过的次数。 */
    this.runs = 0
    /** @type {number} 累计合并掉的条目数。 */
    this.merged = 0
    /** @type {number} 失败次数。 */
    this.failures = 0
    /** @type {string | null} 最近一次决定/失败的原因。 */
    this.lastReason = null
    /** @type {number} 因闸门跳过次数。 */
    this.skips = 0
    /** @type {string | null} 上次整理覆盖的范围。 */
    this.lastScope = null
    /** @type {number} 上次因隔离策略被排除的条数。 */
    this.lastScopeSkipped = 0
  }

  /** 诊断信息。 */
  describe() {
    return {
      runs: this.runs,
      merged: this.merged,
      failures: this.failures,
      skips: this.skips,
      lastRunTurn: this.lastRunTurn,
      lastReason: this.lastReason,
      lastScope: this.lastScope,
      lastScopeSkipped: this.lastScopeSkipped,
      note: 'consolidation only merges paraphrases; it never deletes, so merged entries stay traceable. Its scope follows the isolation setting.',
    }
  }
}
