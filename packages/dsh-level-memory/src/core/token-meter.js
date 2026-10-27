/**
 * Token 计量 —— 三档口径。
 *
 * ## 问题：两个数字，两种密度
 *
 * 本项目原来用 `ceil(UTF-8 字节 / 3)`。宿主 `dsh-token-meter` 用
 * `ceil(字符 / 4)`。两者在中文上差 **2.60 倍**：
 *
 * | 样本 | 本项目 | 宿主 | 倍率 |
 * |---|---|---|---|
 * | ASCII | 9 | 7 | 1.29× |
 * | **中文** | **13** | **5** | **2.60×** |
 * | 混合 | 10 | 5 | 2.00× |
 *
 * 后果：`maxTokensTotal: 2048` 按本项目口径数，中文场景**实际只相当于宿主
 * 785 token（38%）**。也就是说配置写着"占 32k 上下文的 6%"，实际只用了 2.3%。
 *
 * ## 为什么原来会那样写
 *
 * 原注释的理由是「上界估计，绝不低估，避免超窗」。那个理由**只对超窗检查成立**。
 * 对**分配注入预算**是反向的：高估意味着我们少注入了 2.6 倍的内容，
 * 白白浪费预算。
 *
 * ## 三档
 *
 * | 模式 | 公式 | 用在哪 | 为什么 |
 * |---|---|---|---|
 * | `meter` | 宿主的 `estimateMessage` | 宿主 `ctx.tokenMeter` 可用时 | 唯一权威，与宿主数字逐 token 一致 |
 * | `host` | `ceil(字符/4)` | 无 meter + **分配预算** | 与宿主同密度，数字可比；不一致比不准确更糟 |
 * | `conservative` | `ceil(UTF-8 字节/3)` | 无 meter + **超窗检查** | 低估会超窗，那是硬失败 |
 *
 * **默认走 `host`**：因为本项目的 token 数几乎全部用于分配预算，
 * 而超窗由宿主负责（它在拼 prompt 时自己会算）。
 *
 * ## 一个刻意的偏差
 *
 * 所有档位对空文本返回 **1** 而不是 0——避免出现"零成本条目"，
 * 那会让预算逻辑里的除法与比较出现退化的边界。代价是最多高估 1 token。
 *
 * @module core/token-meter
 */

/** 计量模式（闭集）。 */
export const TOKEN_ESTIMATE_MODES = Object.freeze(['meter', 'host', 'conservative'])

/**
 * 宿主的密度常数：每 4 个字符一个 token。
 *
 * 抄自 `@deepseek-ai/dsh-token-meter/lib/types/estimate.js:16` 的
 * `CHARS_PER_TOKEN = 4`。抄而不是 import：本项目对宿主是**可选依赖**，
 * 不能为了一个常数引入耦合。
 */
export const HOST_CHARS_PER_TOKEN = 4

/**
 * 宿主密度：`ceil(字符数 / 4)`。
 *
 * 用**码点数**（`[...text].length`）而不是 `text.length`：后者是 UTF-16
 * 代码单元数，astral 平面的字符（emoji 等）会被算成 2。宿主用的是
 * `text.length`，所以这里与宿主有 ≤1 token/字符 的偏差——在 CJK 与
 * ASCII 场景下两者相等，只在 emoji 场景下有差异，可接受。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateHostContent(text) {
  const value = String(text ?? '')
  const chars = [...value].length
  if (chars === 0) return 1
  return Math.max(1, Math.ceil(chars / HOST_CHARS_PER_TOKEN))
}

/**
 * 保守（上界）密度：`ceil(UTF-8 字节数 / 3)`。
 *
 * 这是本项目原来的口径。它对中文接近 1 字符/token（真实值约 1–1.5），
 * 对 ASCII 明显高估（约 1.33×）。**只在超窗检查里该用它**。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateConservative(text) {
  const value = String(text ?? '')
  if (value.length === 0) return 1
  return Math.max(1, Math.ceil(Buffer.byteLength(value, 'utf8') / 3))
}

/**
 * 用宿主的 `estimateMessage` 给一段纯文本定价。
 *
 * ## 为什么要减掉框架开销
 *
 * 宿主的 `estimateMessage({role:'user',content:[{type:'text',text}]})` 返回
 * `ceil(len/4) + 4`（块开销）+ `4`（角色开销）。而我们要的是**内容本身的
 * token 数**——每行候选都带 8 的固定开销会把逐行记账彻底扭曲
 * （一条 10 token 的候选会显示成 18）。
 *
 * 所以先算"同样形状但内容为空"的定价，再相减。这样框架开销被消掉，
 * 而且**用的是宿主自己的算术**，不依赖我们抄的常数。
 *
 * @param {{ estimateMessage?: (message: any) => number }} meter
 * @param {string} text
 * @returns {number}
 */
export function estimateWithMeter(meter, text) {
  const value = String(text ?? '')
  /** 构造一条只含该文本的 user 消息。 */
  const message = (content) => ({ role: 'user', content: [{ type: 'text', text: content }] })

  const withText = meter.estimateMessage(message(value))
  if (value.length === 0) return 1
  const framing = meter.estimateMessage(message(''))
  return Math.max(1, Number(withText) - Number(framing))
}

/**
 * 造一个 token 估计器。
 *
 * @param {object} [options]
 * @param {{ estimateMessage?: (message: any) => number } | undefined} [options.meter]
 *   宿主的 `ctx.tokenMeter`（可选）。给了就用它——那是唯一权威。
 * @param {'host' | 'conservative'} [options.fallback]
 *   没有 meter 时用哪种密度。**默认 `host`**（分配预算的场景），
 *   超窗检查请显式传 `conservative`。
 * @param {string} [options.source] 这个估计器属于谁（进 `memory_stats`，便于排障）。
 * @returns {{
 *   mode: string,
 *   source: string,
 *   estimate: (text: string) => number,
 *   describe: () => { mode: string, source: string, charsPerToken: number | null },
 * }}
 */
export function createTokenEstimator(options = {}) {
  const meter = options.meter
  const fallback = options.fallback ?? 'host'
  const source = options.source ?? 'default'

  // 只有当 meter 真的提供 estimateMessage 时才认它——
  // 有些宿主版本可能只提供 measure()，那对我们没有用。
  const meterUsable = meter !== undefined && meter !== null && typeof meter.estimateMessage === 'function'

  /** @type {string} */
  const mode = meterUsable ? 'meter' : fallback

  /** @type {(text: string) => number} */
  let estimate
  if (mode === 'meter') {
    estimate = (text) => {
      try {
        return estimateWithMeter(/** @type {any} */ (meter), text)
      } catch {
        // meter 抛错不能让注入挂掉——退回同密度的纯函数。
        return estimateHostContent(text)
      }
    }
  } else if (mode === 'conservative') {
    estimate = estimateConservative
  } else {
    estimate = estimateHostContent
  }

  return {
    mode,
    source,
    estimate,
    describe() {
      return {
        mode,
        source,
        charsPerToken: mode === 'meter' ? null : mode === 'host' ? HOST_CHARS_PER_TOKEN : null,
      }
    },
  }
}

/**
 * 默认估计器（没有宿主 meter 时用它）。
 *
 * 之所以做成模块级单例，是因为绝大多数调用点（`state.js` 的 S1 拟合、
 * `index.js` 的贡献大小上报）都不持有 facade，而它们需要与 facade 一致的
 * 口径。facade 在 `attachTokenMeter()` 时替换它。
 */
let activeEstimator = createTokenEstimator({ source: 'default' })

/**
 * 取当前生效的估计器。
 *
 * @returns {ReturnType<typeof createTokenEstimator>}
 */
export function getTokenEstimator() {
  return activeEstimator
}

/**
 * 换一个估计器（facade 在拿到宿主 `ctx.tokenMeter` 时调用）。
 *
 * 返回一个"还原"函数，便于测试与热重载把状态收回去。
 *
 * @param {ReturnType<typeof createTokenEstimator>} estimator
 * @returns {() => void}
 */
export function setTokenEstimator(estimator) {
  const previous = activeEstimator
  activeEstimator = estimator
  return () => {
    activeEstimator = previous
  }
}

/**
 * 用当前生效的估计器给一段文本定价。
 *
 * 这是绝大多数调用点应该用的函数——它自动跟随 facade 装配的档位。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  return activeEstimator.estimate(text)
}

/**
 * **上界**估计：不管当前档位，一律用保守密度。
 *
 * 只在"低估会导致硬失败"的地方用（超窗检查）。普通预算分配用
 * `estimateTokens()`——那里高估只是浪费，不值得为此少注入 2.6 倍内容。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokensUpperBound(text) {
  return estimateConservative(text)
}
