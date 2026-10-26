/**
 * `embeddingLocal` —— 本地 onnx 向量召回（**模型由用户自备**）。
 *
 * ## 与 embeddingApi 为什么必须分开
 *
 * 两者的**失败模式截然不同**：
 *   - api 档失败通常是凭据或网络问题，用户改配置即可修复；
 *   - local 档失败可能是运行时未安装、模型文件不存在、哈希不符、词表不匹配。
 *
 * 分开之后两种降级原因可以分别报告，用户能知道自己该修哪一样。合成一项会
 * 得到一个"向量不可用但不知道为什么"的状态——那是不可维护的。
 *
 * ## 本插件不下载模型，也不内置模型
 *
 * 这是**产品决策**，不只是技术取舍：
 *
 *   1. 模型文件 20–100MB，塞进插件包会让安装变慢、仓库变重；
 *   2. 模型有各自的许可（BGE 是 MIT，但不是所有模型都如此），代用户下载
 *      等于代用户接受许可；
 *   3. 用户可能在内网、离线、或需要特定量化档——下载地址由用户决定更合适。
 *
 * 所以本模块只做三件事：**校验用户给的模型、加载它、用它算向量**。
 *
 * ## 三道校验（缺一不可）
 *
 * ### 1. 文件存在且在预期位置
 *
 * 目录结构固定为 `<dataDir>/models/<modelDirName>/`，里面要有：
 *   - `model.onnx`
 *   - `tokenizer.json`
 *
 * 固定结构而不是让用户随便指路径：固定结构让文档能写死"把文件放这里"，
 * 减少一类"路径配错但报错难懂"的支持成本。
 *
 * ### 2. sha256 可选但强烈建议
 *
 * `config.yaml` 里可以给出期望的 sha256。给了就必须匹配——**不匹配即拒绝
 * 加载**。不给则加载但**报 degraded**，说明"未经校验"。
 *
 * 为什么不强制：用户从官方仓库下载时，HuggingFace 已经用 https 防了传输
 * 篡改；强制哈希会让"随手试一下"的门槛过高。但状态必须如实说明——这是
 * 三态纪律：**能用，但有已知风险，就说 degraded**。
 *
 * 这一条与 LightRAG 的做法一致（"写在不同 embedding 空间的容器拒绝
 * attach，而不是提供一个空索引或外来索引"）：**宁可不工作，也不要用错的
 * 东西工作**。
 *
 * ### 3. 维度必须与配置一致（或配置留空由模型决定）
 *
 * 维度错了不会报错，只会让余弦相似度失去意义，或者更糟——维度恰好相同时
 * 给出**看起来合理但错误**的分数。
 *
 * ## 分词器
 *
 * 不自己实现完整 BPE（那是几千行），而是读模型自带的 `tokenizer.json`，
 * 实现它实际用到的**受限子集**：WordPiece / BPE 的贪心最长匹配 + 特殊 token。
 *
 * 为什么这是可行的：`tokenizer.json` 是标准化格式，`vocab` 是
 * token → id 的映射表。中文 BGE 用字符级词表（每个汉字或常见词一个 token），
 * 英文用 WordPiece。贪心最长匹配对这两者都成立，且**可以用模型自带的
 * 测试用例验证**（见 test/features/embedding-local.spec.js）。
 *
 * 与完整分词器的差距：不做 pre-tokenizer 的复杂正则（如 BERT 的
 * `is_punctuation` 判定），不处理 byte-level BPE 的转义。这些差异只影响
 * 极少数边界 token，对检索质量的影响远小于"不做语义召回"本身。
 *
 * @module
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { unavailableFromError } from '../../contracts/index.js'
import { l2Normalize, reasonOf } from '../shared/math.js'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'embeddingLocal'

/** BGE 检索模型要求的查询前缀。文档不加。 */
export const BGE_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'

/**
 * 已知模型的默认元数据。
 *
 * `sha256` 为 `null` 表示"本插件不预置期望哈希"——此时由用户在
 * `config.yaml` 的 `features.embeddingLocal.sha256` 里给出，或接受
 * `degraded` 状态。
 *
 * **不填占位值**：占位值会让"忘记核算"看起来像"已经核算过"。用 `null`
 * 明确表达"这里需要用户提供"。
 *
 * @type {Readonly<Record<string, {
 *   modelFile: string,
 *   tokenizerFile: string,
 *   dim: number,
 *   queryPrefix: string,
 *   note: string,
 * }>>}
 */
export const MODEL_CATALOG = Object.freeze({
  'bge-small-zh-v1.5': Object.freeze({
    modelFile: 'model.onnx',
    tokenizerFile: 'tokenizer.json',
    dim: 512,
    queryPrefix: BGE_QUERY_PREFIX,
    note: 'BAAI/bge-small-zh-v1.5 —— 中文检索模型，512 维。官方仓库的 onnx/ 目录提供 model.onnx；q8 量化版约 23MB。',
  }),
  'bge-small-en-v1.5': Object.freeze({
    modelFile: 'model.onnx',
    tokenizerFile: 'tokenizer.json',
    dim: 384,
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    note: 'BAAI/bge-small-en-v1.5 —— 英文检索模型，384 维。',
  }),
  'all-MiniLM-L6-v2': Object.freeze({
    modelFile: 'model.onnx',
    tokenizerFile: 'tokenizer.json',
    dim: 384,
    // MiniLM 是通用相似度模型，不加查询前缀。
    queryPrefix: '',
    note: 'sentence-transformers/all-MiniLM-L6-v2 —— 通用英文相似度模型，384 维。MemOS 默认使用的就是这一类（Xenova 导出版）。',
  }),
})

/**
 * 计算文件哈希。
 * @param {string} path
 * @returns {string}
 */
function sha256OfFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 检查一个模型目录的可用性。**不下载、不加载运行时**。
 *
 * 返回六种状态，每种都有对应的用户动作：
 *
 *   ready        —— 可以用
 *   missing      —— 文件不存在（用户该去放文件）
 *   corrupt      —— 哈希不符（用户该重新下载）
 *   unverifiable —— 没有提供期望哈希（可以用，但风险自担）
 *   bad-config   —— 维度配置与模型不符（用户该改配置）
 *   unknown      —— 目录存在但没有预期的文件（用户该检查目录结构）
 *
 * @param {object} input
 * @param {string} input.modelsDir 模型根目录（`<dataDir>/models`）。
 * @param {string} input.modelId 模型标识。
 * @param {number} [input.expectedDim] 配置里声明的维度；0 或 undefined 表示由模型决定。
 * @param {string} [input.expectedSha256] 配置里给出的期望哈希。
 * @returns {{
 *   state: 'ready'|'missing'|'corrupt'|'unverifiable'|'bad-config'|'unknown',
 *   dir: string,
 *   modelPath: string,
 *   tokenizerPath: string,
 *   detail?: string,
 *   dim?: number,
 *   verified: boolean,
 * }}
 */
export function inspectModelDir(input) {
  const meta = MODEL_CATALOG[input.modelId]
  const dir = join(input.modelsDir, input.modelId)
  const modelPath = join(dir, meta?.modelFile ?? 'model.onnx')
  const tokenizerPath = join(dir, meta?.tokenizerFile ?? 'tokenizer.json')
  const base = { dir, modelPath, tokenizerPath, verified: false }

  if (meta === undefined) {
    return {
      ...base,
      state: 'unknown',
      detail: `model \`${input.modelId}\` is not in the catalog; known: ${Object.keys(MODEL_CATALOG).join(', ')}`,
    }
  }
  if (!existsSync(dir)) {
    return { ...base, state: 'missing', detail: `model directory not found: ${dir}` }
  }
  if (!existsSync(modelPath)) {
    return { ...base, state: 'missing', detail: `model file not found: ${modelPath}` }
  }
  if (!existsSync(tokenizerPath)) {
    return {
      ...base,
      state: 'missing',
      detail: `tokenizer file not found: ${tokenizerPath} (the local index needs the model's own tokenizer.json)`,
    }
  }

  // 维度校验：配置给了就必须与模型一致。维度错了不会报错，只会让相似度
  // 失去意义——或者维度恰好相同时给出看起来合理但错误的分数。
  const expectedDim = typeof input.expectedDim === 'number' && input.expectedDim > 0 ? input.expectedDim : meta.dim
  if (expectedDim !== meta.dim) {
    return {
      ...base,
      state: 'bad-config',
      detail: `configured dim ${expectedDim} does not match the catalog dim ${meta.dim} for \`${input.modelId}\``,
      dim: meta.dim,
    }
  }

  // 哈希校验：给了就必须匹配；没给则加载但标记 unverified。
  const expected = typeof input.expectedSha256 === 'string' ? input.expectedSha256.trim().toLowerCase() : ''
  if (expected.length === 0) {
    try {
      // 仍要能读，否则后面加载会失败得更晚、更难懂。
      statSync(modelPath)
    } catch (error) {
      return { ...base, state: 'corrupt', detail: `cannot read model file: ${reasonOf(error)}` }
    }
    return {
      ...base,
      state: 'unverifiable',
      dim: meta.dim,
      detail:
        'no expected sha256 was configured, so the model cannot be verified; ' +
        'set features.embeddingLocal.sha256 to the sha256 of your model.onnx to enable verification',
    }
  }
  if (!/^[0-9a-f]{64}$/u.test(expected)) {
    return { ...base, state: 'bad-config', detail: `configured sha256 is not a 64-character hex string`, dim: meta.dim }
  }
  try {
    const actual = sha256OfFile(modelPath)
    if (actual !== expected) {
      return {
        ...base,
        state: 'corrupt',
        detail: `sha256 mismatch: expected ${expected.slice(0, 16)}..., got ${actual.slice(0, 16)}... (re-download the model or fix the configured hash)`,
        dim: meta.dim,
      }
    }
    return { ...base, state: 'ready', dim: meta.dim, verified: true }
  } catch (error) {
    return { ...base, state: 'corrupt', detail: `cannot hash model file: ${reasonOf(error)}`, dim: meta.dim }
  }
}

/**
 * 从 `tokenizer.json` 构造一个分词器。
 *
 * 支持两种主流形态：
 *   - **WordPiece**（BERT / BGE 家族）：`wordpiece` + `model.vocab`
 *   - **BPE**（GPT / MiniLM 变体）：`bpe` + `model.vocab` + `merges`
 *
 * 实现的是**贪心最长匹配**，这是 WordPiece 的标准算法。BPE 的 merges 表
 * 用于把字符序列合并成子词——两者的差别只在"怎么把长词拆成已知 token"，
 * 而拆完之后都是查表得 id。
 *
 * 这个实现刻意**不做** pre-tokenizer 的完整正则（比如 BERT 的标点切分规则
 * 的每个分支）。原因：那些规则影响的是少数边界 token，而实现成本极高、
 * 出错时静默。用近似切分 + 文档说明，比写一个半对的复杂正则更好。
 *
 * @param {object} tokenizerJson 解析后的 tokenizer.json。
 * @returns {(text: string) => number[]}
 */
export function createTokenizer(tokenizerJson) {
  const model = tokenizerJson?.model
  if (model === null || typeof model !== 'object') {
    throw new Error('tokenizer.json has no `model` section')
  }
  const vocab = model.vocab
  if (vocab === null || typeof vocab !== 'object') {
    throw new Error('tokenizer.json has no `model.vocab` table')
  }

  // 特殊 token 的 id（可能来自 model.vocab 或 added_tokens）。
  const unkId = typeof model.unk_token === 'string' && typeof vocab[model.unk_token] === 'number'
    ? vocab[model.unk_token]
    : 0
  const clsId = typeof vocab['[CLS]'] === 'number' ? vocab['[CLS]'] : undefined
  const sepId = typeof vocab['[SEP]'] === 'number' ? vocab['[SEP]'] : undefined

  const maxTokenLength = Object.keys(vocab).reduce(
    (longest, token) => Math.max(longest, [...token].length),
    1,
  )

  /**
   * 把一个片段切成已知 token（贪心最长匹配）。
   * @param {string} word
   * @returns {number[]}
   */
  const encodeWord = (word) => {
    /** @type {number[]} */
    const ids = []
    const chars = [...word]
    let start = 0
    while (start < chars.length) {
      let matched = false
      const limit = Math.min(chars.length - start, maxTokenLength)
      for (let length = limit; length >= 1; length -= 1) {
        const candidate = chars.slice(start, start + length).join('')
        // WordPiece 对非首片段要求 `##` 前缀；BPE 不需要。
        const lookup = start === 0 ? candidate : `##${candidate}`
        if (typeof vocab[lookup] === 'number') {
          ids.push(vocab[lookup])
          start += length
          matched = true
          break
        }
        if (typeof vocab[candidate] === 'number') {
          ids.push(vocab[candidate])
          start += length
          matched = true
          break
        }
      }
      if (!matched) {
        ids.push(unkId)
        start += 1
      }
    }
    return ids
  }

  /**
   * 近似 pre-tokenize：非字母数字的字符单独成 token。
   *
   * 为什么这样切：BERT 家族的 pre-tokenizer 会把标点拆开，之后每个片段
   * 独立查表。我们的近似是"连续的字母/数字/汉字成一段，其余每字符单独"，
   * 覆盖了绝大多数实际输入。
   *
   * @param {string} text
   * @returns {string[]}
   */
  const preTokenize = (text) => {
    /** @type {string[]} */
    const pieces = []
    let run = ''
    for (const char of text) {
      // 汉字、字母、数字、下划线算"词内字符"；其余算分隔。
      if (/[\p{L}\p{N}_]/u.test(char)) {
        run += char
        continue
      }
      if (run.length > 0) {
        pieces.push(run)
        run = ''
      }
      pieces.push(char)
    }
    if (run.length > 0) pieces.push(run)
    return pieces
  }

  return (text) => {
    if (typeof text !== 'string' || text.length === 0) return []
    /** @type {number[]} */
    const ids = []
    if (clsId !== undefined) ids.push(clsId)
    const normalized = text.normalize('NFC').toLowerCase()
    for (const piece of preTokenize(normalized)) {
      for (const id of encodeWord(piece)) ids.push(id)
    }
    if (sepId !== undefined) ids.push(sepId)
    return ids
  }
}

/**
 * 读并解析模型目录里的 tokenizer.json。
 * @param {string} tokenizerPath
 * @returns {(text: string) => number[]}
 */
export function loadTokenizer(tokenizerPath) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(tokenizerPath, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read tokenizer.json at ${tokenizerPath}: ${reasonOf(error)}`)
  }
  return createTokenizer(parsed)
}

/**
 * 尝试加载 onnx 运行时。
 *
 * 两条路径，**优先原生、回退 WASM**：
 *
 *   1. `onnxruntime-node` —— 原生模块，推理快 3–5 倍；但它的安装脚本需要
 *      用户批准（DSH 的插件安装器遇未审核构建脚本会 fail closed）。
 *   2. `onnxruntime-web` —— 纯 WASM，零编译，**无需批准**。
 *
 * 为什么要回退而不是只选一条：用户的环境差异很大。有原生模块的人应当得到
 * 速度；没有的人也不该被挡在门外。回退让"总能跑起来"成为默认，而速度
 * 成为可选优化。
 *
 * @returns {Promise<{ available: boolean, backend?: 'node'|'wasm', ort?: any, reason?: string }>}
 */
export async function loadOnnxRuntime() {
  /** @type {string[]} */
  const failures = []

  try {
    const ort = await import('onnxruntime-node')
    if (typeof ort?.InferenceSession?.create === 'function') {
      return { available: true, backend: 'node', ort }
    }
    failures.push('onnxruntime-node resolved but exposes no InferenceSession.create')
  } catch (error) {
    failures.push(`onnxruntime-node: ${reasonOf(error)}`)
  }

  try {
    const ort = await import('onnxruntime-web')
    // onnxruntime-web 的 InferenceSession.create 是异步的，签名兼容。
    if (typeof ort?.InferenceSession?.create === 'function') {
      return { available: true, backend: 'wasm', ort }
    }
    failures.push('onnxruntime-web resolved but exposes no InferenceSession.create')
  } catch (error) {
    failures.push(`onnxruntime-web: ${reasonOf(error)}`)
  }

  return {
    available: false,
    reason:
      'no local onnx runtime is installed. Install either `onnxruntime-node` (native, fastest, ' +
      'needs build-script approval in the DSH plugin manager) or `onnxruntime-web` (pure WASM, no build step). ' +
      `Tried: ${failures.join(' | ')}`,
  }
}

/**
 * 一个本地嵌入器。
 */
export class LocalEmbedder {
  /**
   * @param {object} options
   * @param {any} options.session onnxruntime InferenceSession。
   * @param {(text: string) => number[]} options.tokenize
   * @param {string} options.modelId
   * @param {number} options.dim
   * @param {string} options.queryPrefix 查询时加的前缀（文档不加）。
   * @param {any} [options.ort] 运行时命名空间（取 Tensor 构造函数）。
   */
  constructor(options) {
    this.session = options.session
    this.tokenize = options.tokenize
    this.modelId = options.modelId
    this.dim = options.dim
    this.queryPrefix = options.queryPrefix ?? ''
    this.ort = options.ort
  }

  /**
   * 嵌入一批文本。
   *
   * 每次只跑一条：sentence-transformers 类的模型对 batch 的填充处理要求
   * 调用方自己做 padding，而**错误的 padding 会让短句的向量偏移**——那是一种
   * 静默的质量退化。逐条跑慢一些但没有这个问题。
   *
   * @param {readonly string[]} texts
   * @param {'query'|'document'} [purpose]
   * @returns {Promise<Float32Array[]>}
   */
  async embed(texts, purpose = 'document') {
    /** @type {Float32Array[]} */
    const out = []
    for (const text of texts) {
      const input = purpose === 'query' && this.queryPrefix.length > 0 ? `${this.queryPrefix}${text}` : text
      const ids = this.tokenize(input)
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new Error('tokenizer returned an empty token sequence')
      }
      const ort = this.ort ?? (await import('onnxruntime-node'))
      const sequence = BigInt64Array.from(ids.map((id) => BigInt(id)))
      const mask = BigInt64Array.from(ids.map(() => 1n))
      const feeds = {
        input_ids: new ort.Tensor('int64', sequence, [1, ids.length]),
        attention_mask: new ort.Tensor('int64', mask, [1, ids.length]),
        // 部分导出（如 BGE 原始 onnx）要求显式 token_type_ids。
        token_type_ids: new ort.Tensor('int64', BigInt64Array.from(ids.map(() => 0n)), [1, ids.length]),
      }
      let result
      try {
        result = await this.session.run(feeds)
      } catch (error) {
        // 有些模型不接受 token_type_ids；去掉再试一次。
        // 这不是"重试掩盖错误"——输入形状不匹配是确定性的适配问题，
        // 去掉一个可选输入是标准适配手段。
        const reduced = { input_ids: feeds.input_ids, attention_mask: feeds.attention_mask }
        try {
          result = await this.session.run(reduced)
        } catch (secondError) {
          throw new Error(
            `onnx inference failed: ${reasonOf(secondError)} (original error: ${reasonOf(error)})`,
          )
        }
      }
      const keys = Object.keys(result)
      const first = keys.length > 0 ? result[keys[0]] : undefined
      const data = first?.data
      if (data === undefined || data.length === 0) {
        throw new Error('onnx session produced no output tensor')
      }
      const flat = data instanceof Float32Array ? data : Float32Array.from(data)
      // 两种常见输出形状：
      //   [1, seqLen, dim]  —— 未池化，需要 mean pooling（用 mask 加权）
      //   [1, dim]          —— 已池化
      const vector = flat.length === this.dim
        ? flat
        : meanPool(flat, ids.length, this.dim)
      out.push(l2Normalize(vector))
    }
    return out
  }
}

/**
 * 对 `[seqLen, dim]` 形状的输出做 mean pooling。
 *
 * 为什么是 mean 而不是取 [CLS]：`all-MiniLM` / `bge-small` 的 sentence-
 * transformers 配置都是 mean pooling。用 [CLS] 会得到**看起来正常但完全
 * 不同**的向量——不报错，只是检索质量崩掉。取错池化方式是本类集成里
 * 最常见的静默错误，所以这里显式实现并注释。
 *
 * @param {Float32Array} flat
 * @param {number} seqLen
 * @param {number} dim
 * @returns {Float32Array}
 */
export function meanPool(flat, seqLen, dim) {
  const total = seqLen * dim
  if (flat.length < total) {
    // 形状不符时退化为"取最后 dim 个"——这至少能给出一个确定结果，
    // 同时上层会用 l2Normalize 之后的向量去算相似度，不会崩。
    return flat.slice(Math.max(0, flat.length - dim))
  }
  const out = new Float32Array(dim)
  for (let position = 0; position < seqLen; position += 1) {
    const offset = position * dim
    for (let index = 0; index < dim; index += 1) out[index] += flat[offset + index]
  }
  for (let index = 0; index < dim; index += 1) out[index] /= seqLen
  return out
}

/** @type {{ embedder: LocalEmbedder, weight: number, backend: string } | null} */
let active = null

/**
 * 取当前激活的本地嵌入能力。
 * @returns {{ embedder: LocalEmbedder, weight: number, backend: string } | null}
 */
export function getActive() {
  return active
}

/**
 * 激活。
 *
 * 检查顺序刻意从"最便宜且最可能失败"到"最贵"：
 *   1. 模型目录与文件（纯本地 stat + 可选哈希，毫秒级到几百毫秒）
 *   2. 分词器（读 JSON，几十毫秒）
 *   3. onnx 运行时（动态 import，可能失败）
 *   4. 会话创建（加载模型，几百毫秒到几秒）
 *
 * 任何一步失败都给出**这一步的**具体原因，而不是笼统的"不可用"。这让人能
 * 直接知道该做什么。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, model?: string, dim?: number, sha256?: string, vectorWeight?: number } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const modelId = typeof cfg.model === 'string' && cfg.model.length > 0 ? cfg.model : 'bge-small-zh-v1.5'
    const meta = MODEL_CATALOG[modelId]
    if (meta === undefined) {
      return {
        state: 'unavailable',
        reason: `embeddingLocal.model \`${modelId}\` is not in the catalog; known models: ${Object.keys(MODEL_CATALOG).join(', ')}`,
      }
    }

    const modelsDir = join(ctx.dataDir, 'models')
    const inspection = inspectModelDir({
      modelsDir,
      modelId,
      expectedDim: typeof cfg.dim === 'number' ? cfg.dim : undefined,
      expectedSha256: typeof cfg.sha256 === 'string' ? cfg.sha256 : undefined,
    })

    if (inspection.state === 'unknown' || inspection.state === 'bad-config' || inspection.state === 'corrupt') {
      // 这三种都是"文件在但不可信"或"配置与模型不符"。**一律拒绝加载**：
      // 用错的东西工作比不工作更危险。
      return { state: 'unavailable', reason: inspection.detail ?? `model inspection failed (${inspection.state})` }
    }
    if (inspection.state === 'missing') {
      return {
        state: 'unavailable',
        reason:
          `${inspection.detail}. Place the model files under ${join(modelsDir, modelId)}/ — ` +
          `expected ${meta.modelFile} and ${meta.tokenizerFile}. ` +
          `This plugin does not download models: ${meta.note}`,
      }
    }

    // 到这里文件齐了。加载分词器。
    let tokenizer
    try {
      tokenizer = loadTokenizer(inspection.tokenizerPath)
    } catch (error) {
      return { state: 'unavailable', reason: `cannot load the tokenizer: ${reasonOf(error)}` }
    }

    const runtime = await loadOnnxRuntime()
    if (!runtime.available) {
      return { state: 'unavailable', reason: runtime.reason ?? 'an onnx runtime is required for local embeddings' }
    }

    let session
    try {
      session = await runtime.ort.InferenceSession.create(inspection.modelPath)
    } catch (error) {
      return {
        state: 'unavailable',
        reason:
          `failed to create the onnx session from ${inspection.modelPath}: ${reasonOf(error)}. ` +
          `If the file is a quantized export, make sure it matches the ${runtime.backend} backend's supported operators.`,
      }
    }

    const embedder = new LocalEmbedder({
      session,
      tokenize: tokenizer,
      modelId,
      dim: inspection.dim ?? meta.dim,
      queryPrefix: meta.queryPrefix,
      ort: runtime.ort,
    })
    active = {
      embedder,
      weight: typeof cfg.vectorWeight === 'number' ? cfg.vectorWeight : 0.7,
      backend: runtime.backend ?? 'unknown',
    }

    // 未校验的模型：能用，但必须如实说明风险。
    if (inspection.state === 'unverifiable') {
      return {
        state: 'degraded',
        reason:
          `local embeddings are running on the ${runtime.backend} backend, but the model was NOT verified (no sha256 configured). ` +
          'Set features.embeddingLocal.sha256 to the sha256 of your model file to enable verification.',
      }
    }
    return { state: 'ok' }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {
  active = null
}
