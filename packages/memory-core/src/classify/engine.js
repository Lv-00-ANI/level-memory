/**
 * 分类引擎 —— 把形式背景与概念格组装成"可分派概念"的运行时。
 *
 * ## 它解决什么问题
 *
 * 检索里的 `fca` 通道需要一件事：**给一段自由文本，返回一个概念 id 列表**。
 * 这就是 `matchText()`。
 *
 * ## 为什么这比词面检索强
 *
 * 词面检索只能问"字面对不对得上"。概念查询能问"**这类东西**有哪些"：
 *
 * - `domain:build` 这个概念的**外延**是所有关于构建的记忆；
 * - 概念格的**子树**让它能覆盖更具体的概念
 *   （`domain:build, tool:pnpm` 是 `domain:build` 的子概念）。
 *
 * 于是"这个项目装依赖要用哪个包管理器"可以命中
 * `domain:build, tool:pnpm` 那条记忆，即使题面里没有 "pnpm" 三个字。
 *
 * ## 增量一致性（验收 A7）
 *
 * 逐条插入与批量构建必须得到**同一个格**。实现上靠两点：
 * 1. 对象只影响"它自己贡献的属性"对应的概念；
 * 2. 概念集合是**属性闭包的并集**，与插入顺序无关（集合天然无序）。
 *
 * @module classify/engine
 */

import { atomsMentionedIn, isStrictSubset } from './atoms.js'
import { FormalContext, conceptIdOf } from './context.js'

/**
 * 分类引擎。
 */
export class ClassificationEngine {
  /**
   * @param {FormalContext} [context]
   */
  constructor(context) {
    /** @type {FormalContext} */
    this.context = context ?? new FormalContext()
    /** @type {Map<string, { id: string, intent: string[], label: string | undefined }>} */
    this.concepts = new Map()
    /** @type {Map<string, Set<string>>} 概念 → 子概念 id */
    this.children = new Map()
    /** @type {Map<string, Set<string>>} 概念 → 父概念 id */
    this.parents = new Map()
  }

  /**
   * 从观测集全量构建（重建的唯一入口）。
   *
   * @param {{ memory_id: string, facets: string[] }[]} observations
   * @returns {ClassificationEngine}
   */
  /**
   * 从观测构建引擎。
   *
   * @param {{ memory_id: string, facets: string[] }[]} observations
   * @param {object} [options]
   * @param {Map<string, string>} [options.merges]
   *   归并映射（源原子 → 目标原子）。来自记忆库里的 `ns:merge` 记忆，
   *   由 LLM 整理产生。应用之后**同义的原子会收敛成同一个**，
   *   概念数因此不会随长尾原子线性膨胀。
   * @returns {ClassificationEngine}
   */
  static build(observations, options = {}) {
    const engine = new ClassificationEngine()
    const merges = options.merges
    for (const observation of observations) {
      // 归并在建格**之前**做：否则同义的原子会先各自造出概念，
      // 之后即使合并，那些"只包含一条"的概念也已经进了格。
      const facets = merges === undefined || merges.size === 0
        ? observation.facets
        : applyMerges(observation.facets, merges)
      engine.insert(observation.memory_id, facets)
    }
    return engine
  }

  /**
   * 插入/更新一个观测，并同步概念。
   *
   * @param {string} memoryId
   * @param {readonly string[]} facets
   * @returns {{ id: string, intent: string[] } | undefined} 该对象所属概念。
   */
  insert(memoryId, facets) {
    this.context.add(memoryId, facets)
    const concept = this.context.conceptOf(memoryId)
    if (concept === undefined) {
      // 要素（无 facets）：不入格，但数据仍在。这是合法状态。
      return undefined
    }
    this.#ensureConcept(concept.intent)
    return concept
  }

  /**
   * 移除一个观测。
   *
   * @param {string} memoryId
   * @returns {string[]} 因此失去支持而被移除的概念 id。
   */
  remove(memoryId) {
    if (!this.context.remove(memoryId)) return []
    return this.#pruneUnsupported()
  }

  /**
   * 确保概念存在（增量）。
   *
   * @param {readonly string[]} intent
   * @returns {string} 概念 id。
   */
  #ensureConcept(intent) {
    const id = conceptIdOf(intent)
    if (this.concepts.has(id)) return id

    this.concepts.set(id, { id, intent: [...intent].sort(), label: undefined })
    this.children.set(id, new Set())
    this.parents.set(id, new Set())
    this.#recomputeCovers(id)
    return id
  }

  /**
   * 重算一个概念的上下覆盖关系。
   *
   * 覆盖（cover）的判据：`p` 覆盖 `c` 当且仅当
   * `intent(p) ⊊ intent(c)` 且不存在 `m` 满足
   * `intent(p) ⊊ intent(m) ⊊ intent(c)`。
   *
   * 概念格是**多父 DAG**（不是树）：一个概念可以同时属于多个上层概念。
   * 这一点是源设计 H3 明确要求的（"目录不是概念格"）。
   *
   * @param {string} id
   */
  #recomputeCovers(id) {
    const self = this.concepts.get(id)
    if (self === undefined) return

    // 候选父：内涵比自己小且是子集。
    /** @type {{ id: string, intent: string[] }[]} */
    const candidates = []
    for (const other of this.concepts.values()) {
      if (other.id === id) continue
      if (!isStrictSubset(other.intent, self.intent)) continue
      candidates.push(other)
    }

    // 只保留**极大**的候选（去掉被其他候选真包含的）。
    const maximal = candidates.filter((candidate) => {
      return !candidates.some(
        (other) =>
          other.id !== candidate.id &&
          isStrictSubset(candidate.intent, other.intent),
      )
    })

    for (const parent of maximal) {
      this.parents.get(id)?.add(parent.id)
      this.children.get(parent.id)?.add(id)
    }

    // 反向：自己是别人的父时也要补上（新概念可能是旧概念的父）。
    for (const other of this.concepts.values()) {
      if (other.id === id) continue
      if (!isStrictSubset(self.intent, other.intent)) continue
      const siblings = [...this.concepts.values()].filter(
        (candidate) =>
          candidate.id !== id &&
          candidate.id !== other.id &&
          isStrictSubset(self.intent, candidate.intent) &&
          isStrictSubset(candidate.intent, other.intent),
      )
      if (siblings.length === 0) {
        this.children.get(id)?.add(other.id)
        this.parents.get(other.id)?.add(id)
      }
    }
  }

  /**
   * 清掉失去支持的概念（无外延）。
   *
   * @returns {string[]} 被移除的概念 id。
   */
  #pruneUnsupported() {
    /** @type {string[]} */
    const removed = []
    for (const concept of [...this.concepts.values()]) {
      if (this.context.extent(concept.intent).length > 0) continue
      this.concepts.delete(concept.id)
      this.children.delete(concept.id)
      this.parents.delete(concept.id)
      removed.push(concept.id)
    }
    if (removed.length > 0) {
      // 关系表里残留的引用一并清掉。
      const gone = new Set(removed)
      for (const bucket of this.children.values()) for (const id of gone) bucket.delete(id)
      for (const bucket of this.parents.values()) for (const id of gone) bucket.delete(id)
    }
    return removed
  }

  /** 概念数。 */
  size() {
    return this.concepts.size
  }

  /**
   * 取一个概念。
   * @param {string} id
   */
  get(id) {
    return this.concepts.get(id)
  }

  /**
   * 一个概念的外延（哪些记忆属于它）。
   * @param {string} id
   * @returns {string[]}
   */
  extent(id) {
    const concept = this.concepts.get(id)
    if (concept === undefined) return []
    return this.context.extent(concept.intent)
  }

  /**
   * 一个概念的子概念 id。
   * @param {string} id
   * @returns {string[]}
   */
  childrenOf(id) {
    return [...(this.children.get(id) ?? [])].sort()
  }

  /**
   * 一个概念的父概念 id。
   * @param {string} id
   * @returns {string[]}
   */
  parentsOf(id) {
    return [...(this.parents.get(id) ?? [])].sort()
  }

  /**
   * 一个概念连同其全部后代概念（用于"这类东西"的检索）。
   *
   * 深度优先 + 去环保护：格理论上无环，但数据损坏时不该死循环。
   *
   * @param {string} id
   * @returns {string[]} 含自身，升序。
   */
  subtree(id) {
    /** @type {Set<string>} */
    const seen = new Set()
    /** @type {string[]} */
    const stack = [id]
    while (stack.length > 0) {
      const current = stack.pop()
      if (current === undefined || seen.has(current)) continue
      seen.add(current)
      for (const child of this.children.get(current) ?? []) stack.push(child)
    }
    return [...seen].sort()
  }

  /**
   * 全部概念 id。
   * @returns {string[]}
   */
  allIds() {
    return [...this.concepts.keys()].sort()
  }

  /**
   * 词表：当前上下文里出现过的全部原子。
   * @returns {string[]}
   */
  vocabulary() {
    return this.context.atoms()
  }

  /**
   * 自由文本 → 概念。
   *
   * 步骤：
   * 1. 从文本里找出被提到的原子（`atomsMentionedIn`）；
   * 2. 找**内涵包含至少一个命中原子**的概念；
   * 3. 按"命中数多、内涵更具体"排序。
   *
   * 第 3 步的顺序是关键：命中数相同的两个概念，内涵更具体的那个
   * （原子更多）更可能是用户想要的——因为它的外延更小、更精确。
   *
   * @param {string} text
   * @param {string} text 查询文本。
   * @param {Readonly<Record<string, readonly string[]>>} [aliases]
   *   别名表（说法 → 目标值列表）。缺省用代码内默认；
   *   调用方可传入**合并了记忆库别名**的版本。
   * @returns {{ conceptId: string, hits: string[], intent: string[] }[]}
   */
  matchText(text, aliases) {
    const hits = aliases === undefined
      ? atomsMentionedIn(text, this.vocabulary())
      : atomsMentionedIn(text, this.vocabulary(), aliases)
    return this.matchAtoms(hits)
  }

  /**
   * 原子 → 概念。
   *
   * @param {readonly string[]} atoms
   * @returns {{ conceptId: string, hits: string[], intent: string[] }[]}
   */
  matchAtoms(atoms) {
    if (atoms.length === 0) return []
    const wanted = new Set(atoms)

    /** @type {{ conceptId: string, hits: string[], intent: string[] }[]} */
    const matches = []
    for (const concept of this.concepts.values()) {
      const hits = concept.intent.filter((atom) => wanted.has(atom))
      if (hits.length === 0) continue
      matches.push({ conceptId: concept.id, hits, intent: concept.intent })
    }

    return matches.sort((a, b) => {
      if (b.hits.length !== a.hits.length) return b.hits.length - a.hits.length
      // 命中数相同：内涵更具体（原子更多）的优先。
      if (b.intent.length !== a.intent.length) return b.intent.length - a.intent.length
      return a.conceptId < b.conceptId ? -1 : 1
    })
  }

  /**
   * 用**向量相似度**给概念出候选 —— 补 FCA 的结构性缺陷。
   *
   * ## 为什么需要它
   *
   * `matchText()` 的路线是"自由文本 → 命中的词表原子 → 概念"。
   * 它有一个硬限制：**查询里必须出现词表里的词**。
   *
   * 实测反例：问"装依赖要用哪个包管理器"时，题面里既没有 `pnpm`、
   * 也没有 `build`，`matchText()` 返回空，fca 通道整个不启用。
   * 别名表（`DEFAULT_ALIASES`）能补一部分，但它是**人工维护的受控映射**，
   * 永远覆盖不全——每加一个说法就要改一次代码。
   *
   * 这个方法换一个角度：不问"查询里有没有词表词"，而问
   * "**查询和哪个概念的描述听起来最像**"。概念的内涵是几个原子
   * （`domain:build`、`tool:pnpm`），把它们拼成一段文本，用
   * 特征哈希算与查询的相似度——语义仍然没有，但**词形**层面的相近
   * 能被捕捉到（"包管理器"与 `tool:pnpm` 里的 `pnpm` 共享 bigram 的机会
   * 比整句匹配大得多）。
   *
   * ## 它在架构里的位置
   *
   * 向量**不参与排序**，只影响"看哪些概念"。噪声被概念粒度过滤：
   * 一个错误的候选概念，只有当它的外延里真有东西时才会带来噪声，
   * 而且它在概念匹配里的名次靠后，展开的后代也有限。
   *
   * 这比"向量直接进 RRF"安全得多——实测后者会把 top1 从 91.7% 拉到 87.5%。
   *
   * @param {string} text 查询文本。
   * @param {import('../retrieve/vector.js').HashEmbedder} embedder
   * @param {object} [options]
   * @param {number} [options.limit] 最多返回几个概念。
   * @param {number} [options.floor] 余弦死区。
   * @returns {{ conceptId: string, similarity: number, intent: string[] }[]}
   */
  matchByVector(text, embedder, options = {}) {
    const query = String(text ?? '').trim()
    if (query.length === 0) return []
    if (this.concepts.size === 0) return []

    const limit = options.limit ?? 3
    const floor = options.floor ?? embedder.floor

    // 概念的内涵 → 用于比较的文本。
    //
    // 为什么把原子拆成"值和命名空间两部分"再拼：`tool:pnpm` 直接拼进文本时，
    // bigram 切分会得到 `to`、`oo`、`ol`、`l:` 这类无意义的碎片，把信号稀释。
    // 用空格分隔并把值放在前面（`pnpm tool`），让值主导匹配。
    const documents = [...this.concepts.values()].map((concept) => ({
      memory_id: concept.id,
      text: concept.intent.map((atom) => {
        const separator = atom.indexOf(':')
        return separator > 0 ? `${atom.slice(separator + 1)} ${atom.slice(0, separator)}` : atom
      }).join(' '),
      intent: concept.intent,
    }))

    const ranked = embedder.rank(query, documents)
    return ranked
      .filter((entry) => entry.cosine > floor)
      .slice(0, limit)
      .map((entry) => ({
        conceptId: entry.memory_id,
        similarity: entry.cosine,
        intent: documents.find((document) => document.memory_id === entry.memory_id)?.intent ?? [],
      }))
  }


  /**
   * 给概念起名（人读用，不参与身份）。
   *
   * @param {string} id
   * @param {string} label
   * @returns {{ id: string, intent: string[], label: string } | undefined}
   */
  setLabel(id, label) {
    const concept = this.concepts.get(id)
    if (concept === undefined) return undefined
    concept.label = label
    return { id: concept.id, intent: concept.intent, label }
  }

  /**
   * 统计（给 `memory_stats` 用）。
   * @returns {{ observations: number, concepts: number, atoms: number, edges: number }}
   */
  stats() {
    let edges = 0
    for (const bucket of this.children.values()) edges += bucket.size
    return {
      observations: this.context.size(),
      concepts: this.concepts.size,
      atoms: this.context.atoms().length,
      edges,
    }
  }

  /**
   * 导出为可视化文档（给 doctor / 调试用）。
   * @returns {{ concepts: unknown[], edges: { parent: string, child: string }[] }}
   */
  toDoc() {
    /** @type {{ parent: string, child: string }[]} */
    const edges = []
    for (const [parent, children] of this.children) {
      for (const child of children) edges.push({ parent, child })
    }
    return {
      concepts: [...this.concepts.values()].map((concept) => ({
        id: concept.id,
        intent: concept.intent,
        ...(concept.label === undefined ? {} : { label: concept.label }),
      })),
      edges: edges.sort((a, b) =>
        a.parent < b.parent ? -1 : a.parent > b.parent ? 1 : a.child < b.child ? -1 : 1,
      ),
    }
  }
}
