import type { EmbeddingConfig } from '../core/config.ts'
import { MemError } from '../core/errors.ts'
import { tokenHash } from '../core/hash.ts'

export interface Embedder {
  readonly model: string
  readonly dim: number
  readonly kind: 'hashed' | 'openai-compatible'
  embed(text: string): Promise<Float32Array>
  /** Non-fatal degradation of the last call (e.g. remote provider fell back). */
  lastWarning(): string | null
}

const FEATURE = /[\p{L}\p{N}]+|[\u3400-\u4dbf\u4e00-\u9fff]/gu

/**
 * Deterministic, dependency-free embedding. It is a feature-hashing bag of
 * words/character-bigrams: stable across runs and platforms, useful for lexical
 * overlap, and explicitly not a semantic model.
 */
export class HashedEmbedder implements Embedder {
  readonly kind = 'hashed' as const
  readonly model: string
  readonly dim: number
  private warning: string | null = null

  constructor(model = 'local-hash-256', dim = 256) {
    if (!Number.isInteger(dim) || dim < 16 || dim > 4096) throw new MemError('E_ARGS', `invalid embedding dimension: ${dim}`)
    this.model = model
    this.dim = dim
  }

  async embed(text: string): Promise<Float32Array> {
    this.warning = null
    const vector = new Float32Array(this.dim)
    const counts = new Map<string, number>()
    const features = text.toLowerCase().match(FEATURE) ?? []
    for (let index = 0; index < features.length; index += 1) {
      const feature = features[index]
      counts.set(feature, (counts.get(feature) ?? 0) + 1)
      const next = features[index + 1]
      if (next) {
        const bigram = `${feature}${next}`
        counts.set(bigram, (counts.get(bigram) ?? 0) + 1)
      }
    }
    for (const [feature, count] of counts) {
      const hash = tokenHash(feature)
      const slot = hash % this.dim
      const sign = hash & 0x80000000 ? -1 : 1
      vector[slot] += sign * (1 + Math.log(count))
    }
    return l2Normalize(vector)
  }

  lastWarning(): string | null {
    return this.warning
  }
}

export class OpenAiCompatibleEmbedder implements Embedder {
  readonly kind = 'openai-compatible' as const
  readonly model: string
  readonly dim: number
  private readonly config: EmbeddingConfig
  private readonly fallback: HashedEmbedder
  private warning: string | null = null

  constructor(config: EmbeddingConfig, fallback: HashedEmbedder) {
    this.config = config
    this.model = config.model
    this.dim = config.dim
    this.fallback = fallback
  }

  async embed(text: string): Promise<Float32Array> {
    this.warning = null
    const key = process.env[this.config.apiKeyEnv]
    if (!key) return this.degrade(`missing API key env ${this.config.apiKeyEnv}`)
    if (!this.config.baseUrl) return this.degrade('missing embedding base URL')
    try {
      const response = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: this.config.model, input: text }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      })
      if (!response.ok) {
        return this.degrade(`embedding provider returned ${response.status}`)
      }
      const body = (await response.json()) as { data?: { embedding?: number[] }[] }
      const embedding = body.data?.[0]?.embedding
      if (!Array.isArray(embedding) || embedding.length === 0) return this.degrade('embedding provider returned no vector')
      if (embedding.length !== this.dim) return this.degrade(`embedding dimension ${embedding.length} does not match configured ${this.dim}`)
      return Float32Array.from(embedding)
    } catch (error) {
      return this.degrade(error instanceof Error ? error.message : String(error))
    }
  }

  private async degrade(reason: string): Promise<Float32Array> {
    if (!this.config.fallbackToHashed) throw new MemError('E_INDEX', `embedding failed: ${reason}`)
    this.warning = `embedding degraded to local hashed: ${reason}`
    return this.fallback.embed('')
  }

  lastWarning(): string | null {
    return this.warning
  }
}

export function createEmbedder(config: EmbeddingConfig): Embedder {
  const hashed = new HashedEmbedder('local-hash-256', config.dim)
  if (config.provider === 'openai-compatible') return new OpenAiCompatibleEmbedder(config, hashed)
  return hashed
}

export function l2Normalize(vector: Float32Array): Float32Array {
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm)
  if (norm === 0) return vector
  for (let index = 0; index < vector.length; index += 1) vector[index] /= norm
  return vector
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index]
    na += a[index] * a[index]
    nb += b[index] * b[index]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}
