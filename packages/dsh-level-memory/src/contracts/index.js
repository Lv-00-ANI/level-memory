/**
 * 契约层聚合导出 —— 上层只从这一个入口 import，**不直接深入子文件**。
 *
 * 这条规则的作用不是美观，而是让 `test/architecture.spec.js` 能用一条正则
 * 检查依赖方向：任何 `from '../contracts/<子文件>.js'` 都是违规，任何
 * `from '../../core/...'` 出现在 contracts 里也是违规。把「契约层不依赖任何
 * 东西」变成可机械检查的事实，而不是口头约定。
 *
 * @module
 */

export * from './kind.js'
export * from './status.js'
export * from './addr.js'
export * from './feature.js'
export * from './memory.js'
export * from './invariant.js'
export * from './cost.js'
