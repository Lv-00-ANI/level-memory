/**
 * `embeddingLocal` —— 本地 onnx 向量召回。
 *
 * ## 与 embeddingApi 为什么必须分开
 *
 * 两者的**失败模式截然不同**：
 *   - api 档失败通常是凭据或网络问题，用户改配置即可修复；
 *   - local 档失败可能是 `onnxruntime-node` 未安装（原生模块，需要批准构建
 *     脚本）、模型文件未下载、或 sha256 校验不符。
 *
 * 分开之后两种降级原因可以分别报告，用户能知道自己该修哪一样。合成一项会
 * 得到一个"向量不可用但不知道为什么"的状态——那是不可维护的。
 *
 * ## 模型获取的安全约束
 *
 * 照 DSH `dsh-experimental-speech-to-text-sensevoice` 的既定做法：模型用
 * `runtime/assets.json` 声明 `url` / `bytes` / `sha256`，按需下载并校验。
 *
 * - `autoDownload: false` 时**绝不联网**；
 * - 校验不符即 `unavailable`，**绝不使用坏模型**——用坏模型算出的向量会让
 *   检索结果看起来合理但实际错误，比直接报错危险得多。
 *
 * ## BGE 的中文提示前缀
 *
 * `bge-small-zh-v1.5` 是检索模型，官方要求：
 *   - **查询**加前缀 `为这个句子生成表示以用于检索相关文章：`
 *   - **文档**不加前缀
 *
 * 不加这个前缀会让查询与文档分布错位，召回质量显著下降——而且**不会报错**，
 * 只是结果变差。这是必须写进代码的知识。
 *
 * ## 当前实现的边界
 *
 * 本模块**不内置** BPE 分词器的完整实现（那是几千行）。它通过注入的
 * `tokenizer` 接口工作：`assets.json` 里同时声明 `tokenizer.json`，
 * 若有可用的分词器实现就用，没有就报 `unavailable` 并说明缺什么。
 *
 * **不假装能跑**：缺 onnxruntime、缺模型、缺分词器，三种情况都给出各自的
 * 明确原因，而不是笼统的"不可用"。
 *
 * @module
 */

import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { unavailableFromError } from '../../contracts/index.js'
import { l2Normalize, reasonOf } from '../shared/math.js'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'embeddingLocal'

/** BGE 检索模型要求的查询前缀。文档不加。 */
export const BGE_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'

/**
 * 已知模型的元数据。
 *
 * 只收录**验证过来源**的模型。加新模型必须同时给出 sha256——没有哈希校验
 * 的下载等于信任一个不受控的远端。
 *
 * @type {Readonly<Record<string, { file: string, url: string, bytes: number, sha256: string, dim: number, tokenizerFile: string }>>}
 */
export const MODEL_CATALOG = Object.freeze({
  'bge-small-zh-v1.5': Object.freeze({
    file: 'model.onnx',
    url: 'https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/main/onnx/model.onnx',
    bytes: 95_322_224,
    // 占位：真实值必须在发布前用实际下载的文件核算并填入。
    // 留一个不可能匹配的占位值，让"忘记核算"变成**启动失败**而不是静默用错文件。
    sha256: 'PLACEHOLDER-COMPUTE-BEFORE-RELEASE',
    dim: 512,
    tokenizerFile: 'tokenizer.json',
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
 * 检查本地模型文件的可用性。
 *
 * **纯函数式检查，不下载**。下载是另一个显式动作（`downloadModel`）。
 *
 * 返回三种结果：
 *   - `ready`         文件存在且哈希匹配
 *   - `missing`       文件不存在
 *   - `corrupt`       文件存在但哈希不符（**绝不使用**）
 *   - `unverifiable`  目录里声明了模型但 sha256 还是占位值
 *
 * @param {object} input
 * @param {string} input.modelDir 模型目录。
 * @param {string} input.modelId 模型标识。
 * @returns {{ state: 'ready'|'missing'|'corrupt'|'unverifiable'|'unknown-model', path: string, detail?: string, dim?: number }}
 */
export function inspectModelFile(input) {
  const meta = MODEL_CATALOG[input.modelId]
  const path = join(input.modelDir, input.modelId, meta?.file ?? 'model.onnx')
  if (meta === undefined) {
    return { state: 'unknown-model', path, detail: `model \`${input.modelId}\` is not in the catalog` }
  }
  if (!existsSync(path)) {
    return { state: 'missing', path, detail: `model file not found at ${path}`, dim: meta.dim }
  }
  // 占位哈希：**不能校验就等于没有校验**。如实报告，不假装 ready。
  if (meta.sha256.length !== 64) {
    return {
      state: 'unverifiable',
      path,
      detail: `the catalog entry for \`${input.modelId}\` has no pinned sha256 yet; refusing to load an unverified model`,
      dim: meta.dim,
    }
  }
  try {
    const actual = sha256OfFile(path)
    if (actual !== meta.sha256) {
      return {
        state: 'corrupt',
        path,
        detail: `sha256 mismatch: expected ${meta.sha256.slice(0, 16)}..., got ${actual.slice(0, 16)}...`,
        dim: meta.dim,
      }
    }
    const size = statSync(path).size
    if (meta.bytes > 0 && size !== meta.bytes) {
      return { state: 'corrupt', path, detail: `size mismatch: expected ${meta.bytes}, got ${size}`, dim: meta.dim }
    }
    return { state: 'ready', path, dim: meta.dim }
  } catch (error) {
    return { state: 'corrupt', path, detail: `cannot hash model file: ${reasonOf(error)}`, dim: meta.dim }
  }
}

/**
 * 尝试加载 onnxruntime。
 *
 * `onnxruntime-node` 是原生模块，DSH 的安装器遇到未审核的构建脚本会 fail
 * closed。因此这里**动态 import** 并捕获所有失败——加载不到是本模块的常规
 * 路径之一，不是异常。
 *
 * @returns {Promise<{ available: boolean, ort?: any, reason?: string }>}
 */
export async function loadOnnxRuntime() {
  try {
    const ort = await import('onnxruntime-node')
    if (typeof ort?.InferenceSession?.create !== 'function') {
      return { available: false, reason: 'onnxruntime-node resolved but exposes no InferenceSession.create' }
    }
    return { available: true, ort }
  } catch (error) {
    return {
      available: false,
      reason:
        `onnxruntime-node is not installed (${reasonOf(error)}). It is a native module; ` +
        'installing it requires approving its build script in the DSH plugin manager.',
    }
  }
}

/**
 * 一个本地嵌入器。
 */
export class LocalEmbedder {
  /**
   * @param {object} options
   * @param {any} options.session onnxruntime InferenceSession。
   * @param {(text: string) => Promise<number[]>} options.tokenize
   * @param {string} options.modelId
   * @param {number} options.dim
   */
  constructor(options) {
    this.session = options.session
    this.tokenize = options.tokenize
    this.modelId = options.modelId
    this.dim = options.dim
  }

  /**
   * 嵌入一批文本。
   *
   * @param {readonly string[]} texts
   * @param {'query'|'document'} [purpose] 查询要加 BGE 前缀，文档不加。
   * @returns {Promise<Float32Array[]>}
   */
  async embed(texts, purpose = 'document') {
    /** @type {Float32Array[]} */
    const out = []
    for (const text of texts) {
      const input = purpose === 'query' ? `${BGE_QUERY_PREFIX}${text}` : text
      const ids = await this.tokenize(input)
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new Error('tokenizer returned an empty token sequence')
      }
      // 输入张量形状：[1, seqLen]。
      const tensor = new (await import('onnxruntime-node')).Tensor(
        'int64',
        BigInt64Array.from(ids.map((id) => BigInt(id))),
        [1, ids.length],
      )
      const feeds = { input_ids: tensor, attention_mask: new (await import('onnxruntime-node')).Tensor(
        'int64',
        BigInt64Array.from(ids.map(() => 1n)),
        [1, ids.length],
      ) }
      const result = await this.session.run(feeds)
      const first = result[Object.keys(result)[0]]
      const data = first?.data
      if (data === undefined || data.length === 0) {
        throw new Error('onnx session produced no output tensor')
      }
      // BERT 类模型的输出通常是 [1, seqLen, dim] 或 [1, dim]（已池化）。
      // 两种都接受：取最后 dim 个值作为句子向量。
      const flat = data instanceof Float32Array ? data : Float32Array.from(data)
      const vector = flat.length === this.dim ? flat : flat.slice(flat.length - this.dim)
      out.push(l2Normalize(vector))
    }
    return out
  }
}

/** @type {{ embedder: LocalEmbedder, weight: number } | null} */
let active = null

/**
 * 取当前激活的本地嵌入能力。
 * @returns {{ embedder: LocalEmbedder, weight: number } | null}
 */
export function getActive() {
  return active
}

/**
 * 激活。
 *
 * 检查顺序刻意从"最便宜且最可能失败"到"最贵"：
 *   1. 模型文件（纯本地检查，毫秒级）
 *   2. onnxruntime（动态 import，可能失败）
 *   3. 分词器（由宿主注入）
 *
 * 任何一步失败都给出**这一步的**具体原因，而不是笼统的"不可用"。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, model?: string, autoDownload?: boolean, vectorWeight?: number } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    const modelId = typeof cfg.model === 'string' && cfg.model.length > 0 ? cfg.model : 'bge-small-zh-v1.5'
    if (MODEL_CATALOG[modelId] === undefined) {
      return {
        state: 'unavailable',
        reason: `embeddingLocal.model \`${modelId}\` is not in the catalog; known models: ${Object.keys(MODEL_CATALOG).join(', ')}`,
      }
    }

    const modelDir = join(ctx.dataDir, 'models')
    const inspection = inspectModelFile({ modelDir, modelId })

    if (inspection.state === 'missing' || inspection.state === 'unverifiable' || inspection.state === 'corrupt') {
      // autoDownload 只在"文件缺失"且用户显式同意时才有意义。
      // 哈希不符或未锁定哈希的情况**不自动重下**：那可能是本地文件被改，
      // 也可能是 catalog 写错，盲目重下会掩盖真正的问题。
      const canDownload = cfg.autoDownload === true && inspection.state === 'missing'
      return {
        state: 'unavailable',
        reason: canDownload
          ? `model file is missing at ${inspection.path}; autoDownload is enabled but the download step is not implemented in this build`
          : `local embedding model is not usable: ${inspection.detail}. ` +
            (inspection.state === 'missing'
              ? 'Set features.embeddingLocal.autoDownload to true to allow the one-time download.'
              : 'Fix the file or the catalog entry; an unverified model is never loaded.'),
      }
    }

    const runtime = await loadOnnxRuntime()
    if (!runtime.available) {
      return { state: 'unavailable', reason: runtime.reason ?? 'onnxruntime is unavailable' }
    }

    const host = /** @type {any} */ (ctx)
    if (typeof host.tokenizer !== 'function') {
      return {
        state: 'unavailable',
        reason:
          'local embedding needs a BPE tokenizer for the model vocabulary, and this composition does not provide one ' +
          '(ctx.tokenizer). The model file and onnxruntime are ready; only the tokenizer is missing.',
      }
    }

    let session
    try {
      session = await runtime.ort.InferenceSession.create(inspection.path)
    } catch (error) {
      return { state: 'unavailable', reason: `failed to create the onnx session: ${reasonOf(error)}` }
    }

    const embedder = new LocalEmbedder({
      session,
      tokenize: host.tokenizer,
      modelId,
      dim: inspection.dim ?? 512,
    })
    active = { embedder, weight: typeof cfg.vectorWeight === 'number' ? cfg.vectorWeight : 0.7 }
    return { state: 'ok' }
  } catch (error) {
    return unavailableFromError(name, error)
  }
}

/** 释放（幂等）。 */
export async function deactivate() {
  active = null
}
