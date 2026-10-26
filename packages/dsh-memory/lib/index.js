/**
 * 门面入口 —— 重导出到 `src/`。
 *
 * ## 为什么不把源码指向 `src/`
 *
 * `package.json` 的 `main` 指向 `lib/index.js` 是约定：DSH 的 Loader 按
 * `main` 加载插件。让 `lib/` 成为一层薄重导出，带来两个好处：
 *
 *   1. **改代码不需要编译**：源码就是可运行的 ESM，重导出只是转发；
 *   2. **发布时可以替换 `lib/`** 为真正的构建产物，而 `exports` 路径不变。
 *
 * 代价是多一层间接。对一个百来行的入口来说，值得。
 *
 * @module
 */

export { apply, name, inject, resolveConfig, defaultDataDir, handleSessionEvent } from '../src/index.js'
