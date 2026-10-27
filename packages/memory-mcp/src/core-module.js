/**
 * 解析 `memory-core` 模块 —— 三种布局都要能工作。
 *
 * ## 为什么是动态解析
 *
 * | 布局 | core 在哪 | 怎么找 |
 * |---|---|---|
 * | 开发期（本仓库） | `packages/memory-core` | 相对路径 `../../memory-core/src/index.js` |
 * | 安装后（npm） | `node_modules/@level0000x/memory-core` | 包名解析 |
 * | 没有 core | 不存在 | 明确报错并给出安装提示 |
 *
 * 关于第二种候选：`import('@level0000x/memory-core')` 写在源码里会被静态分析
 * 当作真实依赖，所以用一个变量间接引用，避免工具链在解析不了时报错。
 *
 * 顶层 `import` 在"没有 core"的布局下会让整个 MCP 服务起不来 ——
 * 那正是插件缺陷记录 42 号的形态（"装上等于没装"）。所以这里必须动态。
 *
 * @module core-module
 */

/** core 的包名（运行期动态引用，不做静态分析）。 */
const CORE_PACKAGE = '@level0000x/memory-core'

/**
 * 解析 core 模块。
 *
 * @returns {Promise<{ module: any } | { error: string }>}
 */
export async function resolveCoreModule() {
  /** @type {string[]} */
  const candidates = [
    // 开发期：从 src/ 回到 packages/ 再进 memory-core。
    new URL('../../memory-core/src/index.js', import.meta.url).href,
    // 安装后：交给 node 的包解析。用变量避免静态分析。
    CORE_PACKAGE,
  ]

  /** @type {string[]} */
  const failures = []
  for (const spec of candidates) {
    try {
      const module = await import(spec)
      if (typeof module.MemoryService === 'function') return { module }
      failures.push(`${spec}: the module has no MemoryService export`)
    } catch (error) {
      failures.push(`${spec}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    error:
      `cannot resolve ${CORE_PACKAGE}. Install it next to this package ` +
      `(\`npm i ${CORE_PACKAGE}\`) or run from the monorepo checkout. Tried: ${failures.join('; ')}`,
  }
}
