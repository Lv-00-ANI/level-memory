/**
 * `pPin` —— P 段钉住。
 *
 * ## 要解决的问题
 *
 * DSH 的系统提示由**多个插件各自注册 section** 拼接而成。任何一个插件的
 * section 文本或 order 变化，都会移动从该点起的所有字节，让前缀缓存失效
 * 而**没有任何人报错**。
 *
 * 默认档只能检测这种漂移（算出 P 段哈希并比对），不能阻止它。本 feature
 * 提供"钉住"能力：把我们的贡献排到最前，并维护一份「允许漂移」的名单，
 * 名单外的变化立即告警并归因到具体 section。
 *
 * ## 三条实现约束
 *
 * ### 1. 不做 `complete: true` 独占
 *
 * DSH 的 `PromptSection` 支持 `complete: true`，声明它之后该 section 会成为
 * **整个**系统提示。这确实能做到"P 段绝对稳定"，但代价是**打掉所有其他
 * 插件的提示贡献**——harness 身份句、工具使用指南、技能目录、人格设定全部
 * 消失。
 *
 * 那个代价远高于缓存收益，因此本 feature **明确不提供**这条路径。
 *
 * ### 2. order 可以前置，但不能抢在身份句之前
 *
 * `position: 'front'` 时把我们的 preamble 放到比所有现有 section 更靠前的
 * 位置，但**不越过 harness 身份句**（order -1000）。理由：身份句是模型自我
 * 认知的锚点，把它挤到后面会让模型对自身角色的理解变弱，而缓存收益不足以
 * 抵消这个代价。
 *
 * ### 3. 钉住是"重注册"，不是"就地修改"
 *
 * DSH 的 section 一旦注册，order 不可变。要改位置只能先释放再注册。这带来
 * 一个窗口期：释放与重注册之间如果恰好发生了一次 prompt 组装，P 段会短暂
 * 缺失。本实现**同步完成**释放与重注册，把窗口压到最小，并在重注册后立即
 * 重新计算基线哈希。
 *
 * ## 漂移归因
 *
 * 每次组装时记录 `PromptAssembly.sections` 的 name/order/text 哈希。与基线
 * 比对时能指出**是哪一个 section 变了**——这比只报"P 段漂移了"有用得多，
 * 因为用户能据此去改对应插件的配置。
 *
 * @module
 */

import { unavailableFromError } from '../../contracts/index.js'
import { createHash } from 'node:crypto'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'pPin'

/** harness 身份句的 order。不越过它。 */
export const IDENTITY_ORDER = -1000

/** 我们的 preamble 默认 order（与 host/contributions.js 一致）。 */
export const DEFAULT_PREAMBLE_ORDER = -900

/** 前置时使用的最小 order。 */
export const PINNED_ORDER = IDENTITY_ORDER + 1

/**
 * 计算一段文本的哈希。
 * @param {string} text
 * @returns {string}
 */
function hashOf(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 一个 section 的观测快照。
 *
 * @typedef {object} SectionSnapshot
 * @property {string} name
 * @property {number} order
 * @property {string} hash 文本哈希。
 * @property {number} length 文本长度（用于判断"变化量级"）。
 */

/**
 * 漂移报告。
 *
 * @typedef {object} DriftReport
 * @property {boolean} drifted 是否发生漂移。
 * @property {string[]} added 新增的 section 名。
 * @property {string[]} removed 消失的 section 名。
 * @property {string[]} changed 内容或顺序变化的 section 名。
 * @property {string[]} ignored 在排除名单里、被有意忽略的变化。
 */

/**
 * 比较两次 section 快照，生成漂移报告。
 *
 * **只报告，不判断严重性**——严重性是调用方的事。这样这个函数可以被
 * 单测直接覆盖，也能在默认档（只检测）里复用。
 *
 * 入参容忍两种形状：
 *   - `{ name, order, hash, length }`（`snapshotOf` 的产出）
 *   - `{ name, order, text }`（原始 section）
 *
 * 为什么容忍而不是强制一种：这个函数是纯比较逻辑，调用方（测试、外部集成）
 * 自然会想直接传 section。强制先把 `text` 转成 `hash` 只是多一步仪式，
 * 而且**转错不会有任何信号**——不如在这里统一处理。
 *
 * @param {readonly (SectionSnapshot | { name: string, order?: number, text?: string })[]} baseline
 * @param {readonly (SectionSnapshot | { name: string, order?: number, text?: string })[]} current
 * @param {readonly string[]} [exclude] 允许漂移的 section 名。
 * @returns {DriftReport}
 */
export function diffSections(baseline, current, exclude = []) {
  const excluded = new Set(exclude)
  const normalize = (section) => {
    const record = /** @type {{ name: string, order?: number, hash?: string, text?: string, length?: number }} */ (section)
    const text = typeof record.text === 'string' ? record.text : undefined
    return {
      name: record.name,
      order: typeof record.order === 'number' ? record.order : 0,
      hash: typeof record.hash === 'string' ? record.hash : hashOf(text ?? ''),
      length: typeof record.length === 'number' ? record.length : (text?.length ?? 0),
    }
  }
  /** @type {Map<string, { name: string, order: number, hash: string, length: number }>} */
  const before = new Map(baseline.map((section) => {
    const normalized = normalize(section)
    return [normalized.name, normalized]
  }))
  /** @type {Map<string, { name: string, order: number, hash: string, length: number }>} */
  const after = new Map(current.map((section) => {
    const normalized = normalize(section)
    return [normalized.name, normalized]
  }))

  /** @type {string[]} */
  const added = []
  /** @type {string[]} */
  const removed = []
  /** @type {string[]} */
  const changed = []
  /** @type {string[]} */
  const ignored = []

  for (const [sectionName, section] of after) {
    const previous = before.get(sectionName)
    if (previous === undefined) {
      if (excluded.has(sectionName)) ignored.push(sectionName)
      else added.push(sectionName)
      continue
    }
    if (previous.hash !== section.hash || previous.order !== section.order) {
      if (excluded.has(sectionName)) ignored.push(sectionName)
      else changed.push(sectionName)
    }
  }
  for (const sectionName of before.keys()) {
    if (after.has(sectionName)) continue
    if (excluded.has(sectionName)) ignored.push(sectionName)
    else removed.push(sectionName)
  }

  // 报告顺序必须确定（不是 Map 遍历顺序）。
  added.sort()
  removed.sort()
  changed.sort()
  ignored.sort()

  return {
    drifted: added.length > 0 || removed.length > 0 || changed.length > 0,
    added,
    removed,
    changed,
    ignored,
  }
}

/**
 * pPin 的运行时状态。
 */
export class PinState {
  /**
   * @param {object} options
   * @param {'front'|'back'} options.position
   * @param {string[]} options.excludeSections
   */
  constructor(options) {
    this.position = options.position === 'back' ? 'back' : 'front'
    this.excludeSections = [...options.excludeSections]
    /** @type {SectionSnapshot[] | null} 基线快照。 */
    this.baseline = null
    /** @type {DriftReport | null} 最近一次漂移报告。 */
    this.lastDrift = null
    /** @type {number} 累计检测到的漂移次数。 */
    this.driftCount = 0
    /** @type {string[]} 最近的漂移历史（最多 10 条）。 */
    this.history = []
  }

  /**
   * 用当前快照更新基线。
   * @param {readonly SectionSnapshot[]} sections
   */
  rebase(sections) {
    this.baseline = sections.map((section) => ({ ...section }))
  }

  /**
   * 与基线比对。
   * @param {readonly SectionSnapshot[]} sections
   * @returns {DriftReport}
   */
  check(sections) {
    if (this.baseline === null) {
      this.rebase(sections)
      return { drifted: false, added: [], removed: [], changed: [], ignored: [] }
    }
    const report = diffSections(this.baseline, sections, this.excludeSections)
    this.lastDrift = report
    if (report.drifted) {
      this.driftCount += 1
      const summary = [
        report.added.length > 0 ? `added: ${report.added.join(',')}` : '',
        report.removed.length > 0 ? `removed: ${report.removed.join(',')}` : '',
        report.changed.length > 0 ? `changed: ${report.changed.join(',')}` : '',
      ]
        .filter((part) => part.length > 0)
        .join('; ')
      this.history.push(`turn-drift #${this.driftCount}: ${summary}`)
      if (this.history.length > 10) this.history.shift()
    }
    return report
  }

  /** 描述（供 memory_stats）。 */
  describe() {
    return {
      position: this.position,
      excludeSections: [...this.excludeSections],
      baselineSections: this.baseline?.map((section) => section.name) ?? [],
      driftCount: this.driftCount,
      lastDrift: this.lastDrift,
      history: [...this.history],
      note:
        'pPin re-registers the memory preamble at the front (but never ahead of the harness identity section); ' +
        'it never takes over the whole system prompt',
    }
  }
}

/**
 * 从 `PromptAssembly` 提取 section 快照。
 *
 * 抽成独立函数，让测试不需要构造一个真实的 PromptAssembly。
 *
 * @param {{ sections?: readonly { name: string, order?: number, text?: string }[] } | null | undefined} assembly
 * @returns {SectionSnapshot[]}
 */
export function snapshotOf(assembly) {
  const sections = assembly?.sections
  if (!Array.isArray(sections)) return []
  return sections.map((section) => {
    const text = typeof section.text === 'string' ? section.text : ''
    return {
      name: section.name,
      order: typeof section.order === 'number' ? section.order : 0,
      hash: hashOf(text),
      length: text.length,
    }
  })
}

/**
 * 当前激活的钉住状态。
 * @type {PinState | null}
 */
let active = null

/**
 * 取当前激活的钉住状态（供门面在每次组装后调用 `check`）。
 * @returns {PinState | null}
 */
export function getActive() {
  return active
}

/**
 * 激活。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, position?: 'front'|'back', excludeSections?: string[] } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const exclude = Array.isArray(cfg.excludeSections)
      ? cfg.excludeSections.filter((entry) => typeof entry === 'string' && entry.length > 0)
      : []
    const state = new PinState({ position: cfg.position ?? 'front', excludeSections: exclude })

    // `reorder` 由门面注入：它持有重注册 section 的真实能力。
    // 没有它时本 feature 仍能工作，只是退化为"只检测"。
    const reorder = /** @type {any} */ (ctx).reorderPreamble
    active = state

    if (typeof reorder !== 'function') {
      return {
        state: 'degraded',
        reason:
          'pPin is active for drift detection only: this composition does not expose section re-registration, ' +
          'so the preamble cannot be moved to the front',
      }
    }

    const result = await reorder(state.position === 'front' ? PINNED_ORDER : DEFAULT_PREAMBLE_ORDER)
    if (result !== null && typeof result === 'object' && result.ok === false) {
      return { state: 'degraded', reason: `pPin could not move the preamble: ${result.detail ?? 'unknown reason'}` }
    }
    return { state: 'ok' }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {
  active = null
}
