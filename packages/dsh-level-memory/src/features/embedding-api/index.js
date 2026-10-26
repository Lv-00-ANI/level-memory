/**
 * `embeddingApi` —— 外部 HTTP embedding 向量召回。
 *
 * ## 为什么这个 feature 存在
 *
 * 默认档的召回是 FTS5 + 中文 bigram，那是**词形匹配**：搜"怎么处理缓存失效"
 * 不会命中一条写着"避免前缀被改写"的记忆。真正的语义召回需要向量。
 *
 * 本模块对接任何 OpenAI 兼容的 `POST {baseURL}/embeddings`。
 *
 * ## 四条硬约束
 *
 * ### 1. 凭据只从环境变量读
 *
 * 配置里存的是**变量名**（`apiKeyEnv`），不是密钥本身。这保证配置文件可以
 * 被提交进版本库、被分享、被贴进 issue——而不泄露凭据。
 *
 * ### 2. 失败即降级，绝不假装可用
 *
 * 请求失败 / 超时 / 维度不符 / 响应格式错误 → 状态报 `degraded` 或
 * `unavailable`，召回退回 FTS。**不重试**：畸形响应重试没有收益，只会放大
 * 延迟。
 *
 * ### 3. 维度变化必须重建索引
 *
 * 换模型意味着旧向量全部失效。静默混用不同维度的向量会让余弦相似度失去
 * 意义——更糟的是，维度相同时会给出**看起来合理但错误**的分数。因此模型
 * 不一致时清空重建，并在状态里如实报告"索引被重建过"。
 *
 * ### 4. 探测先行
 *
 * 激活时先发一次真实请求确认端点、凭据、维度都可用。宁可激活慢一点，也
 * 不要留下一个"配置看起来对、调用时才炸"的半可用状态。
 *
 * @module
 */

import { unavailableFromError } from '../../contracts/index.js'
import { cosineSimilarity, decodeVector, encodeVector, l2Normalize, reasonOf, withDeadline } from '../shared/math.js'

/** @type {import('../../contracts/index.js').FeatureName} */
export const name = 'embeddingApi'

/** 单次请求最多嵌入多少条文本。 */
export const MAX_BATCH = 64

/**
 * 向量客户端的接口形状。
 *
 * 抽出来是为了让测试可以注入一个假实现，而不需要真的发 HTTP。
 *
 * @typedef {object} EmbeddingClient
 * @property {string} modelId 模型标识（进 digest，换模型即 digest 变化）。
 * @property {number} dim 向量维度（首次成功调用后才知道）。
 * @property {(texts: readonly string[]) => Promise<Float32Array[]>} embed
 */

/**
 * 构造一个 OpenAI 兼容的 embedding 客户端。
 *
 * @param {object} options
 * @param {string} options.baseURL 例如 `https://api.openai.com/v1`。
 * @param {string} options.model 例如 `text-embedding-3-small`。
 * @param {string} options.apiKey 已解析的密钥（调用方从环境变量取）。
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl] 允许注入（测试 / 自定义传输）。
 * @returns {EmbeddingClient}
 */
export function createApiClient(options) {
  const base = options.baseURL.replace(/\/+$/u, '')
  const endpoint = base.endsWith('/embeddings') ? base : `${base}/embeddings`
  const timeoutMs = options.timeoutMs ?? 5000
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  /** 维度在首次成功响应后确定；0 表示未知。 */
  let cachedDim = 0

  return {
    modelId: options.model,
    get dim() {
      return cachedDim
    },
    async embed(texts) {
      if (typeof fetchImpl !== 'function') {
        throw new Error('no fetch implementation is available in this runtime')
      }
      if (texts.length === 0) return []
      if (texts.length > MAX_BATCH) {
        throw new RangeError(`batch of ${texts.length} exceeds the ${MAX_BATCH}-text limit`)
      }

      let response
      try {
        response = await withDeadline(
          fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              // 密钥只在请求头里出现：不写日志、不落盘。
              authorization: `Bearer ${options.apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ model: options.model, input: texts }),
          }),
          timeoutMs,
          () => new Error(`embedding request timed out after ${timeoutMs}ms`),
        )
      } catch (error) {
        throw new Error(`embedding request failed: ${reasonOf(error)}`)
      }

      if (!response.ok) {
        // 取一小段响应体用于诊断，但**不回显密钥**（密钥不在响应体里，
        // 这里只是避免把整个错误体打进日志）。
        let detail = ''
        try {
          detail = (await response.text()).slice(0, 300)
        } catch {
          detail = '<unreadable body>'
        }
        throw new Error(`embedding endpoint returned HTTP ${response.status}: ${detail}`)
      }

      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw new Error(`embedding response is not valid JSON: ${reasonOf(error)}`)
      }

      const data = payload?.data
      if (!Array.isArray(data) || data.length !== texts.length) {
        throw new Error(
          `embedding response shape mismatch: expected ${texts.length} items, got ${Array.isArray(data) ? data.length : typeof data}`,
        )
      }

      /** @type {Float32Array[]} */
      const vectors = []
      for (const [index, item] of data.entries()) {
        const embedding = item?.embedding
        if (!Array.isArray(embedding) || embedding.length === 0) {
          throw new Error(`embedding item ${index} has no usable vector`)
        }
        if (cachedDim === 0) {
          cachedDim = embedding.length
        } else if (embedding.length !== cachedDim) {
          // 维度在客户端内部就变了：服务端换了模型。抛错让上层重建索引。
          throw new Error(
            `embedding dimension changed mid-session: ${cachedDim} -> ${embedding.length}; the index must be rebuilt`,
          )
        }
        vectors.push(l2Normalize(embedding))
      }
      return vectors
    },
  }
}

/**
 * 向量索引 —— 与记忆表关联的向量存取。
 *
 * 用独立表 `memory_vectors` 而不是复用默认档的 `memories_vec`：后者在默认档
 * 不建，而且这里的向量必须**与模型绑定**（换模型要整表重建，不能影响记忆本体）。
 */
export class VectorIndex {
  /**
   * @param {object} options
   * @param {any} options.store SqliteStore。
   * @param {string} options.modelId
   */
  constructor(options) {
    this.store = options.store
    this.modelId = options.modelId
  }

  /** 当前模型的 meta 键。 */
  get metaKey() {
    return 'embedding.modelId'
  }

  /**
   * 确保索引表存在，且与当前模型匹配。模型变了就清空。
   * @returns {{ rebuilt: boolean, previousModelId?: string }}
   */
  ensureModel() {
    const db = this.store.requireDb()
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_vectors (
        addr   TEXT PRIMARY KEY,
        model  TEXT NOT NULL,
        dim    INTEGER NOT NULL,
        vec    BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_vectors_model ON memory_vectors(model);
    `)
    const previous = this.store.getMeta(this.metaKey)
    if (previous !== undefined && previous !== this.modelId) {
      db.exec('DELETE FROM memory_vectors')
      this.store.setMeta(this.metaKey, this.modelId)
      return { rebuilt: true, previousModelId: previous }
    }
    this.store.setMeta(this.metaKey, this.modelId)
    return { rebuilt: false }
  }

  /**
   * 写入一条向量。
   * @param {string} addr
   * @param {ArrayLike<number>} vector
   */
  put(addr, vector) {
    const db = this.store.requireDb()
    const blob = encodeVector(vector)
    db.prepare(
      'INSERT INTO memory_vectors (addr, model, dim, vec) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(addr) DO UPDATE SET model = excluded.model, dim = excluded.dim, vec = excluded.vec',
    ).run(addr, this.modelId, vector.length, blob)
  }

  /**
   * 读取一条向量。
   * @param {string} addr
   * @returns {Float32Array | undefined}
   */
  get(addr) {
    const row = this.store
      .requireDb()
      .prepare('SELECT dim, vec FROM memory_vectors WHERE addr = ? AND model = ?')
      .get(addr, this.modelId)
    if (row === undefined) return undefined
    return decodeVector(new Uint8Array(/** @type {Uint8Array} */ (row.vec)), Number(row.dim))
  }

  /**
   * 列出**尚未**被索引的地址（需要补嵌）。
   * @param {number} [limit]
   * @returns {string[]}
   */
  listMissing(limit = 128) {
    const rows = this.store
      .requireDb()
      .prepare(
        `SELECT m.addr FROM memories m
         LEFT JOIN memory_vectors v ON v.addr = m.addr AND v.model = ?
         WHERE v.addr IS NULL AND m.status IN ('active', 'superseded')
         ORDER BY m.rev DESC LIMIT ?`,
      )
      .all(this.modelId, limit)
    return rows.map((row) => String(row.addr))
  }

  /** 清空本模型的全部向量。 */
  clear() {
    this.store.requireDb().prepare('DELETE FROM memory_vectors WHERE model = ?').run(this.modelId)
  }

  /** 统计。 */
  stats() {
    const row = this.store
      .requireDb()
      .prepare('SELECT COUNT(*) AS n FROM memory_vectors WHERE model = ?')
      .get(this.modelId)
    return { model: this.modelId, indexed: Number(row?.n ?? 0), dim: 0 }
  }
}

/**
 * 在给定候选集上做向量精排。
 *
 * 两阶段（FTS 粗筛 → 向量精排）的理由：全库向量扫描在记忆量大时不可接受，
 * 而 FTS 能快速把候选压到几十条。代价是**纯语义匹配但零词形重叠**的记忆
 * 搜不到——这个限制必须承认，所以 `memory_stats` 会同时显示两个档位。
 *
 * 混合方式：FTS 的 bm25 先归一化到 [0,1]，再与余弦相似度按权重线性混合。
 * 没有向量的候选**上限是 `1 - weight`**——缺向量是信息不足，不能因此反被判
 * 满分（详见函数内的说明），也不能被判 0（那会让唯一命中的那条排到末尾）。
 *
 * @param {object} input
 * @param {Float32Array} input.queryVector
 * @param {readonly { addr: string, score: number }[]} input.candidates FTS 粗筛结果（bm25，越小越相关）。
 * @param {VectorIndex} input.index
 * @param {number} [input.vectorWeight] 向量权重（0..1）；其余给 FTS。
 * @returns {{ addr: string, score: number, vectorScore: number | null }[]}
 */
export function rerankWithVectors(input) {
  const weight = clampWeight(input.vectorWeight ?? 0.7)
  /** @type {{ addr: string, score: number, vectorScore: number | null }[]} */
  const scored = []

  let minFts = Infinity
  let maxFts = -Infinity
  for (const candidate of input.candidates) {
    if (candidate.score < minFts) minFts = candidate.score
    if (candidate.score > maxFts) maxFts = candidate.score
  }
  const span = Number.isFinite(minFts) && Number.isFinite(maxFts) && maxFts > minFts ? maxFts - minFts : 0

  for (const candidate of input.candidates) {
    const vector = input.index.get(candidate.addr)
    const vectorScore = vector === undefined ? null : cosineSimilarity(input.queryVector, vector)
    const ftsRel = span === 0 ? 1 : (maxFts - candidate.score) / span
    // 混合公式 —— 关键细节：**没有向量的候选要乘上 (1 - weight)**。
    //
    // 直觉上会让缺向量的候选只是"只用 FTS 分"，但那会让它在向量权重不低的
    // 配置下（weight=0.7）直接判满分（ftsRel 可能 = 1），从而系统性压过
    // 真正同时命中词形与语义的候选。实测出现过：一条未嵌入的记忆排在两个
    // 已嵌入候选之前，只因为它在 FTS 里是第一名。
    //
    // 正确做法：缺向量意味着**信息不足**，它的上限是 `1 - weight`。
    // 这样它不会因为信息缺口反被判高分，也不会被判 0（0 会让"唯一命中的
    // 那条"被排到末尾）。它落在一个诚实的中间位置：FTS 很好时仍能进前十，
    // 但压不过"词形+语义都好"的候选。
    const combined =
      vectorScore === null ? (1 - weight) * ftsRel : weight * ((vectorScore + 1) / 2) + (1 - weight) * ftsRel
    scored.push({ addr: candidate.addr, score: combined, vectorScore })
  }

  // 确定性排序：score desc → addr asc。addr 收尾保证全序。
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    if (a.addr === b.addr) return 0
    return a.addr < b.addr ? -1 : 1
  })
  return scored
}

/**
 * 钳制权重到 [0,1]，NaN 视作默认值。
 * @param {number} value
 * @returns {number}
 */
function clampWeight(value) {
  if (!Number.isFinite(value)) return 0.7
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * 当前激活的客户端与索引（供门面驱动后台补嵌与召回排序）。
 * @type {{ client: EmbeddingClient, index: VectorIndex, weight: number } | null}
 */
let active = null

/**
 * 取当前激活的向量能力。
 * @returns {{ client: EmbeddingClient, index: VectorIndex, weight: number } | null}
 */
export function getActive() {
  return active
}

/**
 * 激活。
 *
 * @param {import('../../contracts/index.js').FeatureContext} ctx
 * @param {{ enabled?: boolean, baseURL?: string, apiKeyEnv?: string, model?: string, timeoutMs?: number, vectorWeight?: number } | undefined} cfg
 * @returns {Promise<import('../../contracts/index.js').FeatureState>}
 */
export async function activate(ctx, cfg) {
  if (cfg === undefined || cfg.enabled !== true) return { state: 'disabled' }
  try {
    if (typeof cfg.baseURL !== 'string' || cfg.baseURL.length === 0) {
      return { state: 'unavailable', reason: 'embeddingApi.enabled is true but baseURL is empty' }
    }
    if (typeof cfg.apiKeyEnv !== 'string' || cfg.apiKeyEnv.length === 0) {
      return {
        state: 'unavailable',
        reason:
          'embeddingApi.enabled is true but apiKeyEnv is empty (the config stores an env var name, never the key itself)',
      }
    }
    if (typeof cfg.model !== 'string' || cfg.model.length === 0) {
      return { state: 'unavailable', reason: 'embeddingApi.enabled is true but model is empty' }
    }
    const apiKey = ctx.env(cfg.apiKeyEnv)
    if (apiKey === undefined || apiKey.length === 0) {
      return {
        state: 'unavailable',
        reason: `embeddingApi.apiKeyEnv names \`${cfg.apiKeyEnv}\` but that environment variable is not set`,
      }
    }
    const store = /** @type {any} */ (ctx).store
    if (store === null || store === undefined) {
      return { state: 'unavailable', reason: 'embeddingApi requires an open memory database' }
    }

    const client = createApiClient({
      baseURL: cfg.baseURL,
      model: cfg.model,
      apiKey,
      timeoutMs: cfg.timeoutMs,
    })
    const index = new VectorIndex({ store, modelId: cfg.model })
    const { rebuilt, previousModelId } = index.ensureModel()

    // 探测一次：确认端点、凭据、维度都可用。失败即降级，不留半可用状态。
    let probe
    try {
      probe = await client.embed(['dsh-level-memory embedding probe'])
    } catch (error) {
      return { state: 'unavailable', reason: `embedding endpoint probe failed: ${reasonOf(error)}` }
    }
    if (!Array.isArray(probe) || probe.length !== 1 || probe[0].length === 0) {
      return { state: 'unavailable', reason: 'embedding endpoint probe returned no usable vector' }
    }

    active = { client, index, weight: typeof cfg.vectorWeight === 'number' ? cfg.vectorWeight : 0.7 }

    if (rebuilt) {
      return {
        // 换模型本身是成功的，但"索引被清空重建"必须让用户知道——
        // 报 ok 会让他以为历史向量还在。
        state: 'degraded',
        reason: `index was rebuilt because the embedding model changed from \`${previousModelId}\` to \`${cfg.model}\`; memories must be re-embedded`,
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
