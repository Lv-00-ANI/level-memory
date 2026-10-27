/**
 * 特征共享工具 —— **只含无状态纯函数**。
 *
 * 放在 `features/shared/` 而不是 `core/` 的原因：这些函数只被 feature 使用，
 * 不属于"缓存感知注入"的核心算法。放进 core 会让 core 的职责边界变模糊。
 *
 * 放在 `features/` 下的**子目录**而不是 `features/` 根的原因：架构测试要求
 * 「feature 之间零互相 import」，而 `features/index.js` 是注册表（装配者，
 * 允许 import 全部模块）。把共享工具放进 `features/shared/` 并让
 * `features/index.js` 之外的模块只能 import 它，可以保持这条边界清晰：
 * shared 是"货架"，不是"某个 feature"。
 *
 * @module
 */

/**
 * 判断一个值是否是普通对象（排除 null 与数组）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 带硬截止的 Promise 竞争。
 *
 * 为什么不用 `AbortSignal`：本插件要兼容任何 fetch 实现（Node 内置、
 * 用户注入、测试桩）。`AbortSignal` 的语义依赖实现的配合，而超时**必须
 * 无条件生效**——一个不响应 abort 的 fetch 不能让前台召回永久挂住。
 *
 * 超时后原 Promise 仍在跑：这是刻意的（无法真正取消一个不配合的 fetch），
 * 但调用方立刻得到结果并继续。迟到的结果被丢弃。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs 0 或负数表示不设超时。
 * @param {() => Error} [makeError]
 * @returns {Promise<T>}
 */
export function withDeadline(promise, timeoutMs, makeError) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(makeError?.() ?? new Error(`timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    // **刻意不调 `timer.unref()`。**
    //
    // 早期这里调了 `unref()`，理由是"不让定时器阻止进程退出，测试与脚本
    // 场景必备"。那是个错误的权衡：
    //
    // `unref()` 让定时器**不计入事件循环的存活条件**。当进程里只剩这一个
    // 定时器时（没有 socket、文件流、其它 timer），事件循环判定"没事可做"
    // 直接退出，**超时回调永远不执行**——于是"硬截止"这条保证只在
    // "恰好还有别的活跃句柄"时成立。
    //
    // 实测（Node 24）：只留这个定时器时，`await withDeadline(永不 settle
    // 的 Promise, 30)` 打出一行 `Warning: Detected unsettled top-level await`
    // 然后进程以 13 退出；加一个 `setInterval` 撑着就正常超时。
    //
    // 取舍：不 unref 意味着**进程最多多存活 timeoutMs 毫秒**；
    // 而超时失效会让一次卡住的召回把整轮拖住、且没有任何报错。
    // 前者是可接受的延迟，后者是静默失效——这个项目一贯选前者。
    //
    // 如果将来确实需要"进程不被这个定时器拖住"，正确做法不是 unref，
    // 而是在调用点确保有一个真正该存在的活跃句柄（例如宿主连接）。
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 把错误转成一行可读的原因。
 * @param {unknown} error
 * @returns {string}
 */
export function reasonOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * 余弦相似度。
 *
 * 边界处理：
 *   - 任一向量模长为 0 → 返回 0（而非 NaN）。零向量是真实会出现的
 *     （模型对空输入返回全零），NaN 会污染整个排序。
 *   - 维度不一致 → 抛错而不是截断。截断会静默给出错误的相似度，
 *     那比直接失败危险得多。
 *
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number} [-1, 1]
 */
export function cosineSimilarity(a, b) {
  if (a.length !== b.length) {
    throw new RangeError(`dimension mismatch: ${a.length} vs ${b.length}`)
  }
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index]
    const y = b[index]
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

/**
 * 把 Float32Array 编码为小端 BLOB。
 *
 * 为什么固定小端：跨平台读取。JS 的 `Float32Array` 视图继承宿主字节序
 * （x86/ARM 都是小端，但规范不保证），显式写小端让库文件可以在任何平台
 * 之间复制。
 *
 * @param {ArrayLike<number>} values
 * @returns {Uint8Array}
 */
export function encodeVector(values) {
  const buffer = new ArrayBuffer(values.length * 4)
  const view = new DataView(buffer)
  for (let index = 0; index < values.length; index += 1) {
    view.setFloat32(index * 4, values[index], true)
  }
  return new Uint8Array(buffer)
}

/**
 * 把小端 BLOB 解码为 Float32Array。
 * @param {Uint8Array} bytes
 * @param {number} [dim]
 * @returns {Float32Array}
 */
export function decodeVector(bytes, dim) {
  if (bytes.length % 4 !== 0) {
    throw new RangeError(`vector blob length ${bytes.length} is not a multiple of 4`)
  }
  const expected = dim ?? bytes.length / 4
  if (bytes.length / 4 !== expected) {
    throw new RangeError(`vector blob holds ${bytes.length / 4} values but ${expected} were expected`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out = new Float32Array(expected)
  for (let index = 0; index < expected; index += 1) {
    out[index] = view.getFloat32(index * 4, true)
  }
  return out
}

/**
 * 把浮点数组归一化为 L2 单位向量。
 *
 * 归一化的价值：余弦相似度此后等价于点积，可以省掉每次查询的模长计算。
 * 对"每次召回都要算几百次相似度"的场景这是实在的节省。
 *
 * @param {ArrayLike<number>} values
 * @returns {Float32Array}
 */
export function l2Normalize(values) {
  let sum = 0
  for (let index = 0; index < values.length; index += 1) sum += values[index] * values[index]
  const norm = Math.sqrt(sum)
  const out = new Float32Array(values.length)
  if (norm === 0) return out
  for (let index = 0; index < values.length; index += 1) out[index] = values[index] / norm
  return out
}
