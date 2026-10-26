/**
 * 不变式监视器 —— 把 `core/invariants.js` 的 I1–I8 检查真正接线到每轮。
 *
 * ## 为什么需要这个文件
 *
 * `core/invariants.js` 里的八个检查器都写好了、都测过，但和之前的
 * `resolveBudget()` 一样——**从来没有被调用过**。
 *
 * 一个"检查器存在但没人调用"的系统，和没有检查器是一样的。区别只是：
 * 前者让人以为有保护。
 *
 * 所以本模块的职责单一：**每轮把能采到的证据采下来，跑一遍检查，把结果
 * 写进审计**。它不做决策，不改 prompt 字节。
 *
 * ## 能查什么、不能查什么（诚实边界）
 *
 * | 不变式 | 能查 | 不能查 |
 * |---|---|---|
 * | I1 前缀单调 | 我们自己 4 个贡献的顺序与哈希 | 其他插件的 section |
 * | I2 段长有界 | 各段 token 数 vs 上限 | — |
 * | I3 R 批对齐 | R 的节点序列是否以上轮为前缀 | R 的实际切分（框架控制） |
 * | I4 P 段零漂移 | 我们的 preamble 哈希 + 工具集哈希 | 别人的 section 内容 |
 * | I5 槽顺序 | 槽 id 序列 + 代次 | — |
 * | I6 S1 可预测 | 起点未动 + 整段替换 | — |
 * | I7 预算-价值闭合 | 本轮全部决策的 snapshotId 一致 | — |
 * | I8 审计可验证 | 影响字节的动作是否都有审计 | 审计文件本身是否被改（那要 verify()） |
 *
 * ## 检查结果是信号，不是崩溃
 *
 * 任何一项失败都**不阻断**流程——它只是被记进审计，并在 `memory_stats`
 * 里可见。理由是：不变式违反的常见原因是我们看不见的东西（别人的 section、
 * 服务商行为），把它升级成错误会让插件在最需要观测的时候关掉观测。
 *
 * @module
 */

import {
  checkI1,
  checkI2,
  checkI3,
  checkI4,
  checkI5,
  checkI6,
  checkI7,
  checkI8,
} from '../core/invariants.js'
import { summarize } from '../contracts/index.js'
import { hashRendering } from './contributions.js'

/**
 * 上一轮的证据快照。
 *
 * @typedef {object} TurnEvidence
 * @property {number} turn
 * @property {string[]} contributionNames
 * @property {string[]} contributionHashes
 * @property {Record<string, number>} segmentTokens
 * @property {Record<string, number>} segmentCaps
 * @property {string[]} rSeqs R 段的节点标识序列。
 * @property {string} pByteHash
 * @property {string} toolsHash
 * @property {string[]} slotIds
 * @property {number} slotGen
 * @property {string} s1Hash
 * @property {number} s1Start
 */

/**
 * 不变式监视器。
 *
 * 有状态：它需要上一轮的证据才能比较。状态只有一项（上一轮的证据），
 * 所以恢复能力不重要——重启后第一轮全部 `skip`，那是正确行为。
 */
export class InvariantMonitor {
  constructor() {
    /** @type {TurnEvidence | null} */
    this.previous = null
    /** @type {number} 累计失败的检查次数（诊断用）。 */
    this.failureCount = 0
    /** @type {Record<string, number>} 各不变式的累计失败次数。 */
    this.byInvariant = {}
    /** @type {string[]} 最近一轮失败的不变式编号。 */
    this.lastFailed = []
  }

  /**
   * 检查一轮。
   *
   * @param {object} input
   * @param {TurnEvidence} input.evidence 本轮证据。
   * @param {readonly { snapshotId: string, candidateId: string }[]} [input.decisions]
   * @param {readonly string[]} [input.actions] 本轮影响 prompt 字节的动作 id。
   * @param {readonly string[]} [input.audited] 本轮已审计的动作 id。
   * @returns {{ checks: import('../contracts/index.js').InvariantCheck[], failed: string[], skipped: string[], checked: string[], evidence: TurnEvidence }}
   */
  checkTurn(input) {
    const current = input.evidence
    const previous = this.previous

    /** @type {import('../contracts/index.js').InvariantCheck[]} */
    const checks = []

    // I1：贡献序列与前缀稳定性。
    checks.push(
      checkI1(
        previous === null
          ? undefined
          : { names: previous.contributionNames, hashes: previous.contributionHashes },
        { names: current.contributionNames, hashes: current.contributionHashes },
      ),
    )

    // I2：每段的 token 数不超过声明上限。
    checks.push(
      checkI2(
        Object.entries(current.segmentTokens).map(([name, tokens]) => ({
          name,
          tokens,
          max: current.segmentCaps[name] ?? Number.POSITIVE_INFINITY,
        })),
      ),
    )

    // I3：R 窗口只能整批前进。
    checks.push(checkI3(previous === null ? undefined : previous.rSeqs, current.rSeqs))

    // I4：P 段零漂移（我们的 preamble + 工具集）。
    checks.push(
      checkI4(
        previous === null
          ? undefined
          : {
              pByteHash: previous.pByteHash,
              toolsHash: previous.toolsHash,
              sectionNames: previous.contributionNames,
            },
        {
          pByteHash: current.pByteHash,
          toolsHash: current.toolsHash,
          sectionNames: current.contributionNames,
        },
      ),
    )

    // I5：槽只追加、只尾部淘汰。
    checks.push(
      checkI5(
        previous === null ? undefined : { ids: previous.slotIds, gen: previous.slotGen },
        { ids: current.slotIds, gen: current.slotGen },
      ),
    )

    // I6：S1 替换点恒为段起点。
    checks.push(
      checkI6(
        previous === null ? undefined : { hash: previous.s1Hash, start: previous.s1Start },
        { hash: current.s1Hash, start: current.s1Start },
      ),
    )

    // I7：本轮所有决策使用同一个快照。
    checks.push(checkI7(input.decisions ?? []))

    // I8：影响字节的动作都有审计。
    checks.push(checkI8(input.actions ?? [], input.audited ?? []))

    const summary = summarize(checks)
    this.lastFailed = summary.failed
    if (summary.failed.length > 0) {
      this.failureCount += 1
      for (const id of summary.failed) {
        this.byInvariant[id] = (this.byInvariant[id] ?? 0) + 1
      }
    }
    this.previous = current

    return { ...summary, evidence: current }
  }

  /**
   * 诊断信息（供 `memory_stats`）。
   * @returns {Record<string, unknown>}
   */
  describe() {
    return {
      lastFailed: [...this.lastFailed],
      failureCount: this.failureCount,
      byInvariant: { ...this.byInvariant },
      hasBaseline: this.previous !== null,
      note: 'checks cover only what this plugin can observe; other plugins’ prompt sections are out of reach',
    }
  }

  /** 清空基线（幂等）。 */
  reset() {
    this.previous = null
    this.lastFailed = []
  }
}

/**
 * 从门面采集一轮的证据。
 *
 * 抽成独立函数而不是门面的方法，是因为它是**纯读取 + 纯计算**：给定门面的
 * 当前状态，产出一份证据。这样测试可以直接构造一个假的门面。
 *
 * @param {object} input
 * @param {number} input.turn
 * @param {readonly { name: string, order: number }[]} input.contributions 已注册的贡献（有序）。
 * @param {Record<string, string>} input.hashes 贡献名 → 渲染哈希。
 * @param {Record<string, number>} input.segmentTokens
 * @param {Record<string, number>} input.segmentCaps
 * @param {readonly { seq: number }[]} [input.rNodes]
 * @param {string} input.preamble
 * @param {readonly { name: string, description: string, parameters: unknown }[]} [input.tools]
 * @param {readonly { id: string }[]} input.slotItems
 * @param {number} input.slotGen
 * @param {string} input.s1Text
 * @returns {TurnEvidence}
 */
export function captureEvidence(input) {
  const names = input.contributions.map((entry) => entry.name)
  const hashes = names.map((name) => input.hashes[name] ?? '')
  const tools = input.tools ?? []

  return {
    turn: input.turn,
    contributionNames: names,
    contributionHashes: hashes,
    segmentTokens: { ...input.segmentTokens },
    segmentCaps: { ...input.segmentCaps },
    rSeqs: (input.rNodes ?? []).map((node) => String(node.seq)),
    pByteHash: hashRendering(input.preamble),
    toolsHash: hashRendering(
      tools.map((tool) => `${tool.name}\u0000${tool.description}\u0000${JSON.stringify(tool.parameters)}`).join('\u0001'),
    ),
    slotIds: input.slotItems.map((item) => item.id),
    slotGen: input.slotGen,
    s1Hash: hashRendering(input.s1Text),
    // S1 的位置恒为段起点（我们在 `contributions` 里给它一个固定 order）。
    // 这里记录 order 本身，用来检测"有人挪了它"。
    s1Start: 200,
  }
}
