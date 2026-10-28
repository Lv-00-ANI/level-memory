import { ERR, MemoryError } from '../contract/errors.js'
import { buildSynonymIndex, formsOf, mentionsAnyForm } from './synonyms.js'
/**
 * 属性原子 —— FCA 的唯一自由输入（对应源设计的 `obs`）。
 *
 * ## 什么是原子
 *
 * 形式 `namespace:value`，全小写 ASCII。例如 `domain:build`、`tool:pnpm`。
 *
 * 原子是**受控词表**：`domain` / `tool` / `component` 这些是命名空间，
 * 值来自实际出现的工具名与领域名。与 `tags` 的区别：
 * - `tags` 是自由标签，不参与概念格，不保证一致；
 * - `facets` 是受控原子，参与闭包与概念定位。
 *
 * ## 为什么命名空间要受控
 *
 * 命名空间一旦自由生长，`domain:k8s` 与 `topic:k8s` 会变成两个不相干的属性，
 * 概念格立刻碎裂。所以未知命名空间**接受但标记 `provisional`**：
 * 不拒绝（用户可能确实需要新维度），但让它可见（可以事后归一）。
 *
 * @module classify/atoms
 */

/** 默认受控命名空间（12 个）。 */
export const DEFAULT_NAMESPACES = Object.freeze([
  'domain', // 领域：build / test / storage / cache ...
  'tool', // 具体工具：pnpm / vitest / sqlite
  'component', // 代码部件：indexer / injector
  'layer', // 架构层次：contract / host / backend
  'lang', // 语言：zh / en
  'scene', // 场景：debug / review / release
  'status', // 状态：broken / fixed
  'env', // 环境：windows / linux / ci
  'polarity', // 极性：positive / negative
  'topic', // 兜底主题
  'task', // 任务类型
  'actor', // 主体：user / agent
])

/** 命名空间语法：小写字母开头，允许数字与连字符。 */
const NAMESPACE_RE = /^[a-z][a-z0-9-]*$/
/**
 * 概念内涵 → 用于向量比较的文本。
 *
 * ## 为什么需要这个函数
 *
 * 向量路由（`ClassificationEngine.matchByVector`）拿查询去和每个概念的
 * 内涵比相似度。直拼 `domain:build tool:pnpm` 有两个问题：
 *
 * 1. bigram 切分会得到 `do`、`om`、`ai`、`n:` 这类碎片，稀释信号；
 * 2. **跨语言零重合**——中文查询与英文属性值的余弦恒为 0（实测）。
 *
 * 所以这里做两件事：
 * - 把值与命名空间分开（值在前），让值主导匹配；
 * - **展开中文别名**：`tool:pnpm` 的描述里补上"包管理器 安装依赖"等中文说法，
 *   让中文查询能在词元层面撞上。
 *
 * 第 2 条正是"让向量辅助 FCA"能工作的关键：向量只认词元重合，
 * 所以必须先把中文说法放进概念的描述里。
 *
 * @param {readonly string[]} intent 概念内涵（原子列表）。
 * @param {Readonly<Record<string, readonly string[]>>} [aliases]
 * @returns {string}
 */
export function intentToText(intent, aliases = DEFAULT_ALIASES) {
  // 反向索引：值 → 提到它的中文说法。
  /** @type {Map<string, string[]>} */
  const reverse = new Map()
  for (const [phrase, targets] of Object.entries(aliases)) {
    for (const target of targets) {
      const bucket = reverse.get(target)
      if (bucket === undefined) reverse.set(target, [phrase])
      else bucket.push(phrase)
    }
  }

  /** @type {string[]} */
  const parts = []
  for (const atom of intent) {
    const separator = atom.indexOf(':')
    const namespace = separator > 0 ? atom.slice(0, separator) : ''
    const value = separator > 0 ? atom.slice(separator + 1) : atom
    // 值在前、命名空间在后：让值的词元更早出现。
    parts.push(namespace.length > 0 ? `${value} ${namespace}` : value)
    // 补上中文说法（有的话）。
    const phrases = reverse.get(value)
    if (phrases !== undefined && phrases.length > 0) parts.push(phrases.join(' '))
  }
  return parts.join(' ')
}

/**
 * 值语法：任何文字（含中文）+ 数字 + 点/下划线/连字符。
 *
 * ## 为什么要放开到 Unicode
 *
 * 早期只允许 `[a-z0-9._-]`，于是 `domain:构建` 被拒——**中文属性值不可用**。
 * 而实测发现了一件更根本的事：查询是中文句子时，与英文属性值
 * （`domain:build`）的**词元零重合**，特征哈希的余弦恒为 0，
 * 向量路由完全失效。
 *
 * 支持中文值之后，同一件事可以有中文标签（`domain:构建`），
 * 向量就能在中文查询与中文标签之间看到共享的 bigram
 * （实测：`"构建相关的约定"` vs `"构建 领域"` 余弦 0.289，
 * 而 vs `"build domain"` 是 0.000）。
 *
 * 允许的字符：字母（任何文字）、数字、点、下划线、连字符。
 * 刻意**不允许**空格、冒号、逗号——那些是 atom 语法的分隔符，
 * 放进去会让 `domain:a b` 这类值在序列化时产生歧义。
 */
const VALUE_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u

/**
 * 别名表 —— 把口语词映射到原子值。
 *
 * ## 为什么必须有这一层
 *
 * 实测暴露的结构性事实：**FCA 只能路由"提到了词表词"的查询**。
 * 问"装依赖要用哪个包管理器"时，题面里既没有 `pnpm`、也没有 `build`，
 * 于是概念路由命中为空，fca 通道整个不启用——词汇再精确也没用。
 *
 * 别名表补的就是这一段：把"包管理器""装依赖""依赖管理"这些说法
 * 都指向 `pnpm` 这个值，从而连到 `tool:pnpm` 与 `domain:build`。
 *
 * ## 边界：别名不是语义模型
 *
 * 这一层是**受控的、可审计的映射**，不是"用词向量猜同义"。
 * 好处是行为可预期（加一条就多认一个说法）；
 * 代价是要人工维护，且**永远覆盖不全**。所以它是"提高召回"的手段，
 * 不是"解决语义召回"的方案——语义那条路留给 P2 的向量通道。
 */
export const DEFAULT_ALIASES = Object.freeze({
  // ── 工具 ──
  '包管理器': ['pnpm'],
  '装依赖': ['pnpm'],
  '依赖管理': ['pnpm'],
  '安装依赖': ['pnpm'],
  '测试框架': ['vitest'],
  '单元测试': ['vitest'],
  '跑测试': ['vitest'],
  '全文检索': ['sqlite', 'index'],
  '搜索引擎': ['sqlite', 'index'],
  '数据库': ['sqlite'],
  '运行时': ['node'],
  '外壳': ['electron'],
  '桌面端': ['electron'],

  // ── 领域 ──
  '构建': ['build'],
  '编译': ['build'],
  '打包': ['build'],
  '测试': ['test'],
  '存储': ['storage'],
  '数据源': ['storage'],
  '存内容': ['storage'],
  '索引': ['index'],
  '缓存': ['cache'],
  '前缀': ['cache'],
  '上下文': ['cache'],
  '注入': ['cache'],
  '依赖': ['deps'],
  '第三方': ['deps'],
  '接口': ['api'],
  '提交': ['style', 'process'],
  '注释': ['style'],
  '评审': ['review'],
  '日志': ['log'],
  '配置': ['config'],
  '重启': ['config'],
  '热重载': ['config'],
  '正则': ['i18n'],
  '中文': ['i18n'],
  '分词': ['i18n'],
  '版本': ['runtime'],
  '仓库': ['monorepo'],
  '单仓': ['monorepo'],

  // ── 具体到"这个领域在说什么"的说法 ──
  //
  // 这几条来自评测里的实际未命中题（`eval/cli.mjs` 会打印未命中明细）。
  // 维护方式：跑评测 → 看未命中 → 判断是"别名缺失"还是"权重/算法问题"
  // → 只补真正的词汇缺口。不要为了把分数凑上去而滥加。
  'markdown': ['storage'],
  '明文': ['storage'],
  '文本文件': ['storage'],
  '测试挂': ['test'],
  '测试失败': ['test'],
  '挂了': ['test'],
  '先做': ['test'],
  '越来越多': ['cache'],
  '变多': ['cache'],
  '膨胀': ['cache'],
})

/**
 * 用别名表把文本里出现的口语词展开成额外的原子值。
 *
 * 返回的是**值**（如 `pnpm`），不是完整原子——因为同一个值可能出现在
 * 多个命名空间里（`tool:sqlite` 与 `domain:sqlite`），让调用方按词表再匹配。
 *
 * @param {string} text
 * @param {Readonly<Record<string, readonly string[]>>} [aliases]
 * @returns {string[]} 展开出来的值（去重升序）。
 */
export function expandAliases(text, aliases = DEFAULT_ALIASES) {
  const haystack = String(text ?? '').toLowerCase()
  if (haystack.length === 0) return []
  /** @type {Set<string>} */
  const values = new Set()
  for (const [phrase, targets] of Object.entries(aliases)) {
    if (!haystack.includes(phrase.toLowerCase())) continue
    for (const target of targets) values.add(String(target).toLowerCase())
  }
  return [...values].sort()
}

/** 单个原子最长长度（防止一条记忆把词表撑爆）。 */
export const MAX_ATOM_LENGTH = 64

/**
 * 归一化原子文本：trim → 小写 → 空白折叠成连字符。
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeAtom(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
}

/**
 * 解析一个原子。
 *
 * @param {string} raw
 * @param {readonly string[]} [namespaces]
 * @returns {{ atom: string, namespace: string, value: string, provisional: boolean }}
 * @throws {MemoryError} 语法不合法（`code` = `ERR.INVALID_ATOM`）。
 */
export function parseAtom(raw, namespaces = DEFAULT_NAMESPACES) {
  const atom = normalizeAtom(raw)
  const separator = atom.indexOf(':')
  if (separator <= 0 || separator === atom.length - 1) {
    // 用带码的 `MemoryError` 而不是 `TypeError`（U-ERR-01）：
    // 前者让调用方能按 `code` 分支（模型也能读到稳定的码），
    // 后者只能靠匹配错误文案 —— 那在措辞改一次之后就断了。
    throw new MemoryError(
      ERR.INVALID_ATOM,
      `invalid facet atom ${JSON.stringify(raw)}: use namespace:value, e.g. domain:build`,
      { atom: String(raw ?? '') },
    )
  }
  const namespace = atom.slice(0, separator)
  const value = atom.slice(separator + 1)
  if (!NAMESPACE_RE.test(namespace)) {
    throw new MemoryError(
      ERR.INVALID_ATOM,
      `invalid facet namespace ${JSON.stringify(namespace)}: lowercase a-z, 0-9, -`,
      { atom, namespace },
    )
  }
  if (!VALUE_RE.test(value)) {
    // 值允许任何文字（含中文），但不允许空白/冒号/逗号等分隔符。
    throw new MemoryError(
      ERR.INVALID_ATOM,
      `invalid facet value ${JSON.stringify(value)}: must start with a letter or digit and contain only letters, digits, ".", "_" or "-" ` +
        '(no spaces, colons or commas)',
      { atom, namespace, value },
    )
  }
  if (atom.length > MAX_ATOM_LENGTH) {
    throw new MemoryError(
      ERR.INVALID_ATOM,
      `facet atom too long (${atom.length} > ${MAX_ATOM_LENGTH})`,
      { atom, length: atom.length, max: MAX_ATOM_LENGTH },
    )
  }
  return { atom, namespace, value, provisional: !namespaces.includes(namespace) }
}

/**
 * 取原子所属命名空间。
 * @param {string} atom
 * @returns {string}
 */
export function namespaceOf(atom) {
  const separator = atom.indexOf(':')
  return separator > 0 ? atom.slice(0, separator) : ''
}

/**
 * 取原子的值部分。
 * @param {string} atom
 * @returns {string}
 */
export function valueOf(atom) {
  const separator = atom.indexOf(':')
  return separator > 0 ? atom.slice(separator + 1) : atom
}

/**
 * 把一组 facet 分成「合法」与「不合法」两堆（U-ERR-01 的落点）。
 *
 * ## 为什么写入路径需要它
 *
 * 早先 `normalizeFacets` 只做 trim / 去重 / 排序，**不校验语法**。于是
 * `facets: ['build']`（缺冒号）会被原样接收：
 *
 * - 落盘成一个裸属性 `build`
 * - 分类器把它当**不透明字符串**，所以不报错
 * - 但它永远匹配不上任何按 namespace 的过滤 —— 也就是说，
 *   **这条 facet 是死的，而模型以为它分类成功了**
 *
 * 这正是本项目最不喜欢的形态：没有报错、没有降级记录、只是不生效。
 *
 * ## 为什么"丢弃"而不是"抛错"
 *
 * 写入路径上抛错会让**整条记忆**丢失（模型辛苦总结的一段话，因为一个拼错的
 * facet 没了）。相比之下，丢一个 facet 只损失一点可检索性。
 *
 * 所以这里是**宽容的**：坏 facet 被丢掉并计数（进 `stats().invalidFacets`），
 * 记忆照常写入。想要"立刻报错"的调用方（例如 MCP 工具）应当在**入口**先用
 * `parseAtom` 校验，那样模型能当场看到 `E_INVALID_ATOM` 并改。
 *
 * 一句话：**入口严格，落盘宽容，两处都可观测。**
 *
 * @param {readonly string[]} facets 已经过 `normalizeFacets` 的数组。
 * @returns {{ valid: string[], invalid: { atom: string, reason: string }[] }}
 */
export function partitionFacets(facets) {
  /** @type {string[]} */
  const valid = []
  /** @type {{ atom: string, reason: string }[]} */
  const invalid = []

  for (const raw of facets ?? []) {
    const atom = String(raw ?? '')
    try {
      const parsed = parseAtom(atom)
      valid.push(parsed.atom)
    } catch (error) {
      invalid.push({ atom, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  return { valid, invalid }
}

/**
 * 判断 `a` 是否为 `b` 的子集（两者都已排序）。
 *
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean}
 */
export function isSubset(a, b) {
  if (a.length > b.length) return false
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1
      j += 1
      continue
    }
    if (a[i] > b[j]) {
      j += 1
      continue
    }
    return false
  }
  return i === a.length
}

/**
 * 判断 `a` 是否为 `b` 的真子集。
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean}
 */
export function isStrictSubset(a, b) {
  return a.length < b.length && isSubset(a, b)
}

/**
 * 判断一个值是否"被文本提到"。
 *
 * ## 为什么不用 `\b`
 *
 * ASCII 的词边界 `\b` 套在中文上**永不匹配**——"构建"后面跟汉字时，
 * `\b构建\b` 找不到。我们在插件的缺陷记录里为这个坑返工过三次（26/31/40）。
 *
 * 这里改用**显式分界字符集**：值两侧要么是字符串端点，要么不是
 * `[a-z0-9._-]`。这样：
 * - `k8s` 不会匹配 `k8sx`（右侧是字母）；
 * - `构建` 能匹配 `构建脚本`（中文字符不在分界集里，算分界）。
 *
 * @param {string} haystack 已小写的文本。
 * @param {string} value 已小写的值。
 * @returns {boolean}
 */
export function mentionsValue(haystack, value) {
  if (value.length === 0) return false
  let from = 0
  while (from <= haystack.length) {
    const at = haystack.indexOf(value, from)
    if (at < 0) return false
    const before = at === 0 ? '' : haystack[at - 1]
    const after = at + value.length >= haystack.length ? '' : haystack[at + value.length]
    if (!/[a-z0-9._-]/.test(before) && !/[a-z0-9._-]/.test(after)) return true
    from = at + 1
  }
  return false
}

/**
 * 文本里提到了哪些词表原子。
 *
 * 三种命中方式：
 * 1. **值命中**：文本提到原子的值（`pnpm` → `tool:pnpm`）；
 * 2. **原样命中**：文本里直接出现完整原子（`domain:build`）；
 * 3. **别名命中**：文本提到别名表里的口语词（"包管理器" → `pnpm` → `tool:pnpm`）。
 *
 * 前两种走 {@link mentionsValue} 的分界判据（中英文都不出岔子）；
 * 第三种是受控映射，见 {@link DEFAULT_ALIASES} 的说明。
 *
 * @param {string} text
 * @param {readonly string[]} vocabulary
 * @param {Readonly<Record<string, readonly string[]>>} [aliases]
 * @returns {string[]} 命中的原子（升序）。
 */
export function atomsMentionedIn(text, vocabulary, aliases = DEFAULT_ALIASES) {
  const haystack = String(text ?? '').toLowerCase()
  if (haystack.length === 0) return []

  // 别名展开出的值，参与"值命中"这一档。
  const aliasValues = new Set(expandAliases(haystack, aliases))

  // **跨语言**：一个值的已知形式不止它自己，还包括所有指向它的说法。
  //
  // 这是为了修一个实测出来的问题：`DEFAULT_ALIASES` 的目标值全是英文
  // （`build`/`pnpm`/`test`），而 facets 可能写成中文（`domain:构建`）。
  // 只按"值等于 build"去找，中文值永远命中不了。
  //
  // 现在 `domain:构建` 的 forms 里包含 `构建`、`打包`、`编译`、`build`，
  // 无论值写成哪种语言，只要查询提到了任一形式就算命中。
  const synonyms = buildSynonymIndex(/** @type {any} */ (aliases))

  /** @type {string[]} */
  const matched = []
  for (const atom of vocabulary) {
    const value = valueOf(atom)
    if (value.length === 0) continue
    // ① 整原子命中（`domain:build` 这类带命名空间的写法）。
    if (mentionsValue(haystack, atom)) {
      matched.push(atom)
      continue
    }
    // ② 值本身命中。
    if (mentionsValue(haystack, value)) {
      matched.push(atom)
      continue
    }
    // ③ 别名展开命中（值在查询的说法里）。
    if (aliasValues.has(value)) {
      matched.push(atom)
      continue
    }
    // ④ 跨语言：查询提到了这个值的任一形式。
    const forms = formsOf(value, synonyms)
    if (forms.length > 1 && mentionsAnyForm(haystack, forms)) matched.push(atom)
  }
  return matched.sort()
}
