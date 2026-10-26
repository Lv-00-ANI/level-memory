/**
 * 确定性排序 —— v6.0 §4.6「确定性契约」的技术实现。
 *
 * ## 为什么这一个文件值得单独存在
 *
 * §4.6 要求：两个独立实现给定相同输入，应产出**逐字节相同**的结果。而 JS 里
 * 有五个隐蔽的非确定性来源，任何一个都会让这句话失效：
 *
 *   1. `Array.prototype.sort` 自 ES2019 起是**稳定**的，但「稳定」只保证相等
 *      元素保持输入顺序——而输入顺序本身可能非确定（见 2/3/4）。稳定排序
 *      不能把非确定的输入变成确定的输出。
 *   2. `Object.keys` 对「整数索引键」有特殊规则（按数值升序前置），与直觉
 *      不符；混用整数键与字符串键时，遍历顺序并不等于插入顺序。
 *   3. `Set` / `Map` 的遍历顺序继承插入顺序，而插入顺序常来自
 *      `Promise.all` 的完成顺序，也就是 I/O 完成顺序。
 *   4. 浮点求和顺序不同会得到不同的最低位；任何「边收集边累加」的写法都会
 *      让分数在两次运行间产生末位差异。
 *   5. 字符串默认按 UTF-16 码元比较，对代理对（emoji、CJK 扩展 B 及以后）
 *      与人类直觉相反。
 *
 * 本文件的策略是**结构性地消除**这五条，而不是靠作者自律：
 *
 *   - 每个排序都要求**全序比较器**：设计上以唯一标识（`id` / `addr`）收尾，
 *     因此比较器只有在两个元素完全相同时才返回 0；
 *   - 所有字符串比较走**码点序**（`compareCodePoints`），不依赖 `<`；
 *   - 所有数值比较显式处理 `NaN`（`compareNumbers`），不让 `NaN` 被 sort
 *     当成 0；
 *   - 提供 `sumInOrder` 这类**定序累加**工具，禁止调用方自己写 `+=` 循环；
 *   - `stableSort` 额外用原索引兜底，作为「忘了写全序」时的安全网。
 *
 * @module
 */

/**
 * 按 Unicode 码点比较两个字符串（**不是** UTF-16 码元）。
 *
 * `Array.prototype.sort` 的默认比较与 `<` 运算符都按码元比较。对 BMP 内的
 * 字符两者一致，但 BMP 之外会翻转：例如 U+1F600（😀，码点 128512）在码元序
 * 里是 `D83D DE00`，会排在 U+FFFD（65533）之前。码点序才是自然的字典序。
 *
 * 用 `for...of` 而非索引访问，因为字符串迭代协议按**码点**产出。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} 负数表示 a<b，正数表示 a>b，0 表示相等。
 */
export function compareCodePoints(a, b) {
  const ai = a[Symbol.iterator]()
  const bi = b[Symbol.iterator]()
  for (;;) {
    const an = ai.next()
    const bn = bi.next()
    if (an.done === true && bn.done === true) return 0
    if (an.done === true) return -1
    if (bn.done === true) return 1
    const ac = /** @type {string} */ (an.value).codePointAt(0) ?? 0
    const bc = /** @type {string} */ (bn.value).codePointAt(0) ?? 0
    if (ac !== bc) return ac < bc ? -1 : 1
  }
}

/**
 * 数值比较，`NaN` 显式排在最后。
 *
 * 为什么必须显式处理：若比较器写成 `a - b`，当任一侧是 `NaN` 时结果也是
 * `NaN`，而 `Array#sort` 把 `NaN` 视为 0（即「相等」）。于是排序静默退化为
 * 「保持输入顺序」，输入顺序又可能非确定——确定性契约就此断裂，而且
 * **没有任何报错**。这是最难定位的一类缺陷。
 *
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export function compareNumbers(a, b) {
  const aNan = Number.isNaN(a)
  const bNan = Number.isNaN(b)
  if (aNan && bNan) return 0
  if (aNan) return 1
  if (bNan) return -1
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * 用一组比较器构造全序比较器：依次比较，第一个非零结果胜出。
 *
 * @param {Array<(a: any, b: any) => number>} comparators
 * @returns {(a: any, b: any) => number}
 */
export function lexicographic(comparators) {
  return (a, b) => {
    for (const comparator of comparators) {
      const result = comparator(a, b)
      if (result !== 0) return result
    }
    return 0
  }
}

/**
 * 稳定排序：先按比较器，再按原索引兜底。
 *
 * 注意这只是**安全网**。真正的确定性来自调用方给出**本身已是全序**的比较器
 * （以唯一 id 收尾）；本函数存在的意义是：即便调用方忘了，也不会退化成
 * 「完全依赖输入顺序」。
 *
 * 不修改输入数组。
 *
 * @template T
 * @param {readonly T[]} items
 * @param {(a: T, b: T) => number} comparator
 * @returns {T[]} 新数组。
 */
export function stableSort(items, comparator) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const result = comparator(left.item, right.item)
      if (result !== 0) return result
      return compareNumbers(left.index, right.index)
    })
    .map((entry) => entry.item)
}

/**
 * 全序比较器：按字符串字段升序；字段缺失（`undefined`）排在最后。
 *
 * @param {(item: any) => string | undefined} pick
 * @returns {(a: any, b: any) => number}
 */
export function byStringField(pick) {
  return (a, b) => {
    const av = pick(a)
    const bv = pick(b)
    if (av === undefined && bv === undefined) return 0
    if (av === undefined) return 1
    if (bv === undefined) return -1
    return compareCodePoints(av, bv)
  }
}

/**
 * 全序比较器：按数值字段升序；字段缺失排在最后。
 *
 * @param {(item: any) => number | undefined} pick
 * @returns {(a: any, b: any) => number}
 */
export function byNumberField(pick) {
  return (a, b) => {
    const av = pick(a)
    const bv = pick(b)
    if (av === undefined && bv === undefined) return 0
    if (av === undefined) return 1
    if (bv === undefined) return -1
    return compareNumbers(av, bv)
  }
}

/**
 * 全序比较器：按数值字段**降序**（用于分数）。
 *
 * 缺失值仍排在最后——因为「没有分数」在语义上比「分数很低」更差，不应因
 * 降序而被顶到最前。
 *
 * @param {(item: any) => number | undefined} pick
 * @returns {(a: any, b: any) => number}
 */
export function byNumberFieldDesc(pick) {
  return (a, b) => {
    const av = pick(a)
    const bv = pick(b)
    if (av === undefined && bv === undefined) return 0
    if (av === undefined) return 1
    if (bv === undefined) return -1
    return compareNumbers(bv, av)
  }
}

/**
 * 按布尔字段排序：`true` 优先。
 *
 * @param {(item: any) => boolean | undefined} pick
 * @returns {(a: any, b: any) => number}
 */
export function byBooleanField(pick) {
  return (a, b) => {
    const av = pick(a) === true
    const bv = pick(b) === true
    if (av === bv) return 0
    return av ? -1 : 1
  }
}

/**
 * 定序求和 —— 把「累加顺序」这件事收进一个函数。
 *
 * 浮点加法不满足结合律：`(a+b)+c` 与 `a+(b+c)` 可能差一个 ulp。若调用方
 * 自己写 `for (const x of items) total += x`，结果就依赖 `items` 的顺序；
 * 而 `items` 的顺序可能来自异步完成顺序。本函数先按键排序再累加，让同一
 * 多重集的求和结果恒定。
 *
 * 用 Kahan 补偿求和进一步压低下溢误差——这对「把很多小分数累加成排序键」
 * 的场合是必要的。
 *
 * @template T
 * @param {readonly T[]} items
 * @param {(item: T) => number} pick
 * @param {(a: T, b: T) => number} [comparator] 累加前的定序键；缺省不额外排序。
 * @returns {number}
 */
export function sumInOrder(items, pick, comparator) {
  const ordered = comparator === undefined ? [...items] : stableSort(items, comparator)
  let sum = 0
  let compensation = 0
  for (const item of ordered) {
    const value = pick(item)
    if (!Number.isFinite(value)) continue
    const adjusted = value - compensation
    const total = sum + adjusted
    compensation = total - sum - adjusted
    sum = total
  }
  return sum
}

/**
 * 把分数收敛到 `[0, 1]`，并把 `NaN` 映到 0。
 *
 * 排序键里出现 `NaN` 会让整个比较器失效（见 `compareNumbers` 的说明），
 * 所以在**产生分数的地方**就把它消掉，比在比较器里兜底更早、更省。
 *
 * @param {number} value
 * @returns {number}
 */
export function clamp01(value) {
  // NaN 必须映到 0，但 ±Infinity 是有确定极值的：它表示「远超范围」，
  // 应钳到对应的端点而不是 0。把 Infinity 一并当成 NaN 会让「极大值」
  // 变成「零分」，方向完全相反——这是比 NaN 更危险的静默错误。
  if (Number.isNaN(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

/**
 * 比较两个字符串数组（逐个元素按码点比较，短者在前）。
 *
 * 用于「同分时按来源链排序」这类需要比较序列的场合。
 *
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {number}
 */
export function compareStringArrays(a, b) {
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const result = compareCodePoints(a[index], b[index])
    if (result !== 0) return result
  }
  return compareNumbers(a.length, b.length)
}
