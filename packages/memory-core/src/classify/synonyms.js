/**
 * 值的同义扩展 —— 让别名表**跨语言**工作。
 *
 * ## 问题
 *
 * 实测发现：facets 一旦用中文值（`domain:构建`），整套召回掉 4.2 个百分点。
 *
 * 原因不在检索算法，在**别名表指向的语言**：`DEFAULT_ALIASES` 里
 * 20 个目标值全是英文（`build`、`pnpm`、`test`…），而记忆的 facets
 * 可能写成 `domain:构建`。于是：
 *
 * ```
 * 查询"构建" → 别名展开 → 'build' → 找 domain:build  ✅
 *                                  → 找不到 domain:构建  ❌
 * ```
 *
 * 别名把中文说法翻译成了英文值，但原子的值本身也是中文——
 * **翻译方向错了**。
 *
 * ## 解法：别名表变成"值 → 该值的全部说法"
 *
 * 一个值 `build` 的已知形式不只是 `build`，还包括所有指向它的说法
 * （`构建`、`打包`、`编译`）。匹配时**这些形式都算命中**：
 *
 * ```
 * 查询"构建" → 展开 → ['build', '构建', '打包', '编译']
 *            → domain:构建 的值 '构建' 在集合里 → 命中 ✅
 *            → domain:build 的值 'build' 在集合里 → 命中 ✅
 * ```
 *
 * 于是一个别名表能同时服务英文值和中文值，**不需要维护两份**。
 *
 * ## 为什么不直接改 DEFAULT_ALIASES 的目标值为中文
 *
 * 那会让已有的英文 facets 全部失效（今天是反向的问题）。
 * 双向支持才是真正的解：**值是什么语言不重要，重要的是所有说法互相可达**。
 *
 * @module classify/synonyms
 */

// 刻意**不** import atoms.js：toms.js 会用本模块，两个文件互相 import
// 会形成循环。默认值由调用方传入，这里不持有别名表的来源。

/**
 * 从别名表构建"值 → 该值的全部已知形式"的映射。
 *
 * ## 用并查集，而不是单向累加
 *
 * 别名表是一张图：`构建 → build`、`打包 → build`、`编译 → build`。
 * 这些节点属于**同一个等价类**——都是"构建"这件事。
 *
 * 早期我用"逐条累加"（给 `build` 加 `构建`，再给 `构建` 加 `build`），
 * 结果 `构建` 的形式集合只有 `{build, 构建}`，缺了 `编译` 和 `打包`——
 * 因为那条边只连了 `构建` 与 `build`，没连到 `build` 的其它说法。
 *
 * 并查集一次就能算出完整等价类：一个值的形式 = 与它连通的所有节点。
 *
 * @param {Readonly<Record<string, readonly string[]>>} aliases 别名表（说法 → 目标值[]）。
 * @returns {Map<string, Set<string>>}
 */
export function buildSynonymIndex(aliases) {
  /** 每个节点的父指针（并查集）。 */
  const parent = new Map()

  /** 找根（带路径压缩）。 */
  const find = (node) => {
    let current = node
    while (parent.get(current) !== current) current = parent.get(current)
    // 路径压缩。
    let walk = node
    while (parent.get(walk) !== current) {
      const next = parent.get(walk)
      parent.set(walk, current)
      walk = next
    }
    return current
  }

  /** 建立节点。 */
  const ensure = (node) => {
    if (!parent.has(node)) parent.set(node, node)
    return node
  }

  /** 合并两个节点所在的集合。 */
  const union = (a, b) => {
    const rootA = find(ensure(a))
    const rootB = find(ensure(b))
    if (rootA !== rootB) parent.set(rootB, rootA)
  }

  // 每个「说法 ↔ 目标值」之间连一条边。
  for (const [phrase, targets] of Object.entries(aliases)) {
    const lowerPhrase = String(phrase).toLowerCase()
    ensure(lowerPhrase)
    for (const target of targets) {
      union(lowerPhrase, String(target).toLowerCase())
    }
  }

  // 按根分组，得到等价类。
  /** @type {Map<string, Set<string>>} */
  const classes = new Map()
  for (const node of parent.keys()) {
    const root = find(node)
    const bucket = classes.get(root)
    if (bucket === undefined) classes.set(root, new Set([node]))
    else bucket.add(node)
  }

  // 每个节点 → 它所在等价类的全部成员。
  /** @type {Map<string, Set<string>>} */
  const index = new Map()
  for (const members of classes.values()) {
    for (const node of members) index.set(node, members)
  }
  return index
}

/**
 * 取一个值的全部已知形式（含值本身）。
 *
 * @param {string} value 原子值。
 * @param {Map<string, Set<string>>} index buildSynonymIndex 的产物。
 * @returns {string[]} 小写形式，包含 value 自身。
 */
export function formsOf(value, index) {
  const key = String(value ?? '').toLowerCase()
  const map = index
  const bucket = map.get(key)
  if (bucket === undefined) return key.length === 0 ? [] : [key]
  return [...bucket]
}

/**
 * 判断一段文本是否提到了某个值的**任一形式**。
 *
 * 与 `mentionsValue` 的区别：这个函数接受"形式集合"，因此能跨语言。
 *
 * @param {string} haystack 已小写的查询文本。
 * @param {readonly string[]} forms 该值的形式集合。
 * @returns {boolean}
 */
export function mentionsAnyForm(haystack, forms) {
  if (haystack.length === 0) return false
  for (const form of forms) {
    if (form.length === 0) continue
    if (haystack.includes(form)) return true
  }
  return false
}