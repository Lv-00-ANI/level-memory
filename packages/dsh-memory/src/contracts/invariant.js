/**
 * 不变式 I1–I8 —— 可检查、可测试、可归因。
 *
 * v6.0 第 2 章把关键约束收敛成八条不变式的理由很直白：此前它们散落在
 * 「设计原则」里，实现者可以合法地读出一个命中率只有 21% 的系统，同时
 * 声称自己符合规范。
 *
 * 本文件定义编号、陈述与**检查结果结构**；具体的检查器在
 * `core/invariants.js`。每个检查器返回 `InvariantCheck`，**永不抛异常**——
 * 这是刻意的：不变式违反是**运行时信号**，不是崩溃。崩溃会让宿主失去
 * 可观测性，而不变式检查的全部目的恰恰是保留它（v6.0 §12.8 最后一行：
 * 把实现错误转化为可检测的运行时信号）。
 *
 * ## 三态纪律同样适用
 *
 * 检查结论是 `pass | fail | skip` 三态。`skip` 的语义是「本轮没有可检查的
 * 对象」——例如没有上一轮就没有 I1 可查。**`skip` 不等于 `pass`**：把它
 * 当作 pass 是自欺，报告里必须能分辨「检查通过」与「无从检查」。
 *
 * @module
 */

/** 八条不变式的编号与一句话陈述。 */
export const Invariants = /** @type {const} */ ({
  /** 前缀单调性：本轮 prompt 是上轮的分叉，不是重排。 */
  I1: 'I1',
  /** 段长有界：每段不超过声明上限，超限在段内解决。 */
  I2: 'I2',
  /** R 段批边界对齐：R 窗口只能整批前进。 */
  I3: 'I3',
  /** P 段零漂移：同会话同适配版本内 P 逐字节不变。 */
  I4: 'I4',
  /** 槽内顺序稳定：只追加、只从尾部淘汰。 */
  I5: 'I5',
  /** S1 替换可预测：替换点恒为段起点，内容由确定性函数给出。 */
  I6: 'I6',
  /** 预算-价值闭合：同一轮所有决策使用同一快照。 */
  I7: 'I7',
  /** 审计可验证：任何影响 prompt 字节的行为都留可验证记录。 */
  I8: 'I8',
})

/**
 * 不变式的一句话陈述表，用于报告与文档生成。
 * @type {Readonly<Record<string, string>>}
 */
export const INVARIANT_STATEMENTS = Object.freeze({
  I1: 'prefix monotonicity: this prompt extends or forks the previous one, never reorders it',
  I2: 'segment lengths stay within their declared caps',
  I3: 'the R window advances by whole batches only',
  I4: 'the P segment is byte-identical within a session and adapter version',
  I5: 'slot order is stable: append at the tail, evict only from the tail',
  I6: 'S1 replacement is predictable: always at segment start, deterministic content',
  I7: 'budget and value decisions share exactly one snapshot per turn',
  I8: 'every action affecting prompt bytes produces a verifiable audit record',
})

/** 全部不变式编号的稳定枚举（报告顺序即编号顺序）。 */
export const INVARIANT_IDS = /** @type {const} */ (['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8'])

/**
 * 单条不变式的检查结论。
 *
 * `skip` 是合法结论，且**必须带 detail** 说明为什么无从检查。
 *
 * @typedef {object} InvariantCheck
 * @property {string} id 不变式编号（'I1'..'I8'）。
 * @property {'pass'|'fail'|'skip'} verdict 结论。
 * @property {string} [detail] 失败或跳过的具体原因；`fail` 与 `skip` 时**必须给出**。
 * @property {Record<string, unknown>} [evidence] 机器可读证据（供审计与归因）。
 */

/**
 * 构造一个 pass 结论。
 * @param {string} id
 * @param {Record<string, unknown>} [evidence]
 * @returns {InvariantCheck}
 */
export function pass(id, evidence) {
  return evidence === undefined ? { id, verdict: 'pass' } : { id, verdict: 'pass', evidence }
}

/**
 * 构造一个 fail 结论。`detail` 必填——**没有原因的失败不可诊断**。
 * @param {string} id
 * @param {string} detail
 * @param {Record<string, unknown>} [evidence]
 * @returns {InvariantCheck}
 */
export function fail(id, detail, evidence) {
  if (typeof detail !== 'string' || detail.length === 0) {
    throw new TypeError(`invariant ${id}: fail() requires a non-empty detail`)
  }
  return evidence === undefined ? { id, verdict: 'fail', detail } : { id, verdict: 'fail', detail, evidence }
}

/**
 * 构造一个 skip 结论。`detail` 必填——**「为什么无从检查」本身就是信息**。
 * @param {string} id
 * @param {string} detail
 * @returns {InvariantCheck}
 */
export function skip(id, detail) {
  if (typeof detail !== 'string' || detail.length === 0) {
    throw new TypeError(`invariant ${id}: skip() requires a non-empty detail`)
  }
  return { id, verdict: 'skip', detail }
}

/**
 * 从一组检查结论里取出失败的编号（有序，去重）。
 *
 * 有序去重而非直接 map：同一不变式可能被检查多次（例如每个段各查一次 I2），
 * 报告里只应出现一次。
 *
 * @param {readonly InvariantCheck[]} checks
 * @returns {string[]}
 */
export function failedIds(checks) {
  const seen = new Set()
  const out = []
  for (const check of checks) {
    if (check.verdict !== 'fail' || seen.has(check.id)) continue
    seen.add(check.id)
    out.push(check.id)
  }
  return out
}

/**
 * 把一批检查结论汇总成一个报告对象。
 *
 * `checked` / `failed` / `skipped` 三个计数都要给出：只有 failed 计数时，
 * 无法分辨「全部通过」与「全部跳过了」——这两种情况的可信度截然不同。
 *
 * @param {readonly InvariantCheck[]} checks
 * @returns {{
 *   checks: InvariantCheck[],
 *   checked: string[],
 *   failed: string[],
 *   skipped: string[],
 * }}
 */
export function summarize(checks) {
  const checked = []
  const skipped = []
  for (const check of checks) {
    if (check.verdict === 'skip') {
      if (!skipped.includes(check.id)) skipped.push(check.id)
    } else if (!checked.includes(check.id)) {
      checked.push(check.id)
    }
  }
  return { checks: [...checks], checked, failed: failedIds(checks), skipped }
}
