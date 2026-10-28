/**
 * 把真模型的稠密向量适配成 core 要的稀疏 `Map`（`R-VEC-01` 的落地）。
 *
 * ## 为什么需要一层适配
 *
 * `MemoryService` 的 embedder 契约是 `embed(text) -> Map<维度下标, 权重>`。
 * 而真模型几乎都返回**稠密**数组（`number[]` / `Float32Array`，768 或 1536 维）。
 *
 * 直接把稠密数组塞进去不是不行 —— 但本项目的场景是"逐条比对几百条记忆"，
 * 一个 1536 维数组里可能只有几十个非零，其余全是 0。搬运这些零不产生任何
 * 信息，只是把每次比较的成本乘上 20 倍。
 *
 * 所以这里做一次转换：**丢掉零，只留非零项**。
 *
 * ## 这不是"优化"，是让契约可用的必要条件
 *
 * 稠密数组的余弦与稀疏 `Map` 的余弦**结果相同**（都是点积除以模长），
 * 但前者要走另一条代码路径。与其在 core 里加一个"如果传数组就走这个分支"，
 * 不如让边界清晰：core 只认一种形态，适配放在需要它的地方。
 *
 * ## 用的时候
 *
 * ```js
 * import { createDenseEmbedder } from 'memory-core'
 *
 * const service = new MemoryService({
 *   home,
 *   embedder: createDenseEmbedder(async or sync (text) => model.embed(text)),
 * })
 * ```
 *
 * 注意 `embed()` 本身是**同步**契约（core 的召回是同步的）。真模型的调用
 * 通常是异步的，所以要么用同步的本地模型（`embedding-local` 那类），
 * 要么在写入路径预先算好向量并缓存 —— 后者超出本模块的范围，需要自己接。
 *
 * @module retrieve/dense
 */

/**
 * 把一个稠密向量转成稀疏 `Map`（丢掉 0 与 NaN）。
 *
 * @param {readonly number[] | Float32Array | Float64Array} dense
 * @returns {Map<number, number>}
 * @throws {TypeError} 不是数字序列时。
 */
export function denseToSparse(dense) {
  // 字符串有 `.length`，会被"类数组"检查放过 —— 于是每个字符 `Number('t')`
  // 得到 NaN、全部被丢，最终**静默返回空 Map**。那正是本项目最不喜欢的
  // 失败形态：不报错、只是不生效。所以字符串要显式拒绝。
  if (typeof dense === 'string') {
    throw new TypeError('denseToSparse expects an array-like of numbers, got a string')
  }
  if (dense === null || dense === undefined || typeof dense === 'number') {
    throw new TypeError('denseToSparse expects an array-like of numbers')
  }
  if (typeof (/** @type {any} */ (dense).length) !== 'number') {
    throw new TypeError('denseToSparse expects an array-like of numbers')
  }

  /** @type {Map<number, number>} */
  const sparse = new Map()
  const values = /** @type {ArrayLike<number>} */ (dense)
  for (let index = 0; index < values.length; index += 1) {
    const value = Number(values[index])
    // `value === 0` 覆盖 +0/-0；`!Number.isFinite` 覆盖 NaN/±Infinity。
    // 模型偶尔会吐 NaN（比如全零输入归一化），保留它会让余弦变成 NaN，
    // 而那会静默污染整批排序 —— 所以这里直接丢。
    if (value === 0 || !Number.isFinite(value)) continue
    sparse.set(index, value)
  }
  return sparse
}

/**
 * 用一个"文本 → 稠密向量"的函数造 core 能用的 embedder。
 *
 * 传给它的函数必须**同步**返回向量（core 的召回是同步的）。异步的模型需要
 * 自己先缓存向量，见模块头注释。
 *
 * @param {(text: string) => ArrayLike<number>} embedText
 * @param {{ tier?: string }} [options]
 * @returns {{ embed: (text: string) => Map<number, number>, tier: string }}
 */
export function createDenseEmbedder(embedText, options = {}) {
  if (typeof embedText !== 'function') {
    throw new TypeError('createDenseEmbedder expects a function (text) => number[]')
  }
  return {
    tier: options.tier ?? 'dense',
    /**
     * @param {string} text
     * @returns {Map<number, number>}
     */
    embed(text) {
      return denseToSparse(embedText(String(text)))
    },
  }
}
