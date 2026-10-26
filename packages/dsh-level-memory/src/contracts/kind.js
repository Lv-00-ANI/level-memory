/**
 * 记忆类型 —— 五类，各有独立的抽取规则、生命周期与变更权限。
 *
 * ## 为什么"类型"必须是契约而不是标签
 *
 * v6.0 §6.1 给每个 prompt 段加了"可变性等级"一列，并说明原因：**频率不是
 * 约束，"允许怎样变"才是约束**。记忆类型同理。如果 `kind` 只是给人看的
 * 标签，那么"这条记忆能不能被新记忆取代"就只能由调用方临时决定，同一个
 * 系统里于是会出现两套互相矛盾的规则。
 *
 * 因此本文件把类型定义成**策略载体**：每一类声明三件事——
 *   1. `halfLifeTurns`  衰减半衰期（`null` = 永不衰减）
 *   2. `supersedable`   新记忆写入时是否允许把同类旧记忆标为 `superseded`
 *   3. `defaultScope`   该类默认的作用域
 *
 * 三者共同决定记忆的完整生命周期，且是**数据驱动**的（`KIND_POLICY`）：
 * 上层代码只查表，不写 `if (kind === 'decision')`。
 *
 * @module
 */

/**
 * 记忆的五种类型。
 *
 * 选型依据：覆盖 coding agent 场景里"需要跨轮记住"的全部形态，且彼此
 * 生命周期差异显著（偏好永不衰减，任务状态 20 轮即淡出）。**生命周期
 * 不同才是分类型的理由**；生命周期相同的内容不该拆成两类。
 */
export const MemoryKind = /** @type {const} */ ({
  /**
   * 关于项目/代码库/环境的稳定事实。
   * 例："这个仓库用 pnpm，不是 npm"。
   */
  FACT: 'fact',

  /**
   * 用户偏好与习惯。**永不衰减**——偏好不会因为"久没提"而失效，
   * 给它半衰期在语义上是错的。
   */
  PREFERENCE: 'preference',

  /**
   * 已作出的决定及其理由。**可被新决定取代**——这正是决策与事实的关键
   * 区别：事实不会因为新决定而失效，决定会。
   * 例："决定不用 electron-store，改用 node:sqlite"。
   */
  DECISION: 'decision',

  /**
   * 踩过的坑与解法。**不可被取代**——坑不会因为又踩了一次而失效。
   */
  PITFALL: 'pitfall',

  /**
   * 任务进行中的临时状态。**半衰期短**——任务结束即无意义。
   */
  TASK_STATE: 'task_state',
})

/**
 * 全部记忆类型的稳定枚举（顺序即声明顺序）。
 *
 * 该顺序是**确定性来源之一**：任何"按类型聚合"的报告都按此顺序输出，
 * 不依赖 `Object.keys` 的遍历结果。
 */
export const MEMORY_KINDS = /** @type {const} */ ([
  MemoryKind.FACT,
  MemoryKind.PREFERENCE,
  MemoryKind.DECISION,
  MemoryKind.PITFALL,
  MemoryKind.TASK_STATE,
])

/**
 * 每一类的静态策略 —— **唯一权威位置**。
 *
 * 任何需要"按类型分支"的地方都查这张表，不在代码里写类型字面量。
 *
 * ### `halfLifeTurns` 取值理由
 *
 * - `fact` / `preference` / `pitfall` 为 `null`：这三类内容**不会随时间
 *   变得不成立**。事实要么还成立、要么已被证伪（那要走取代或删除，不是
 *   衰减）；偏好是长期属性；坑是历史事实。
 * - `decision` 为 `200`：决定会随项目演进过时（依赖升级、需求变化），但
 *   不是天天过时。200 轮是经验起点，属 **D 级参数，须标定**。
 * - `task_state` 为 `20`：任务状态的生命周期就是若干轮。同样**不是到期
 *   删除**，只是权重衰减到入选概率极低。
 *
 * ### `supersedable` 取值理由
 *
 * - `decision` / `task_state` 为 `true`：旧决定被新决定取代是正常语义；
 *   任务状态天然被更新状态覆盖。
 * - 其余为 `false`：事实、偏好、坑都不该被"自动"取代。自动取代意味着
 *   系统**静默丢掉了旧信息**，而这三类恰恰是旧信息仍有价值的典型。需要
 *   更新时走显式 `forget` + 重新 `store`，留痕。
 *
 * ### `defaultScope` 取值理由
 *
 * - `preference` → `global`：用户偏好跨项目有效。
 * - `fact` / `decision` / `pitfall` → `workspace`：与具体代码库相关。
 * - `task_state` → `session`：只对当前会话有意义。
 *
 * @type {Readonly<Record<string, {
 *   halfLifeTurns: number | null,
 *   supersedable: boolean,
 *   defaultScope: import('./status.js').MemoryScope,
 * }>>}
 */
export const KIND_POLICY = Object.freeze({
  [MemoryKind.FACT]: Object.freeze({
    halfLifeTurns: null,
    supersedable: false,
    defaultScope: /** @type {const} */ ('workspace'),
  }),
  [MemoryKind.PREFERENCE]: Object.freeze({
    halfLifeTurns: null,
    supersedable: false,
    defaultScope: /** @type {const} */ ('global'),
  }),
  [MemoryKind.DECISION]: Object.freeze({
    halfLifeTurns: 200,
    supersedable: true,
    defaultScope: /** @type {const} */ ('workspace'),
  }),
  [MemoryKind.PITFALL]: Object.freeze({
    halfLifeTurns: null,
    supersedable: false,
    defaultScope: /** @type {const} */ ('workspace'),
  }),
  [MemoryKind.TASK_STATE]: Object.freeze({
    halfLifeTurns: 20,
    supersedable: true,
    defaultScope: /** @type {const} */ ('session'),
  }),
})

/**
 * 判断一个值是否是合法记忆类型。
 *
 * 用显式 `includes` 而不是 `in` 或真值判断：`Object.prototype` 上的键
 * （如 `'constructor'`）会让 `key in KIND_POLICY` 意外为真，而来自 JSON 或
 * 模型输出的不可信输入恰好可以构造这样的键。
 *
 * @param {unknown} value
 * @returns {value is typeof MEMORY_KINDS[number]}
 */
export function isMemoryKind(value) {
  return typeof value === 'string' && /** @type {readonly string[]} */ (MEMORY_KINDS).includes(value)
}
