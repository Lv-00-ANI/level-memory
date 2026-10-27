/**
 * Configuration is environment-first so the server can be launched by any
 * harness without a config file. Every path is derived from a single `home`,
 * which keeps the workspace relocatable (tests use a temp home).
 *
 * Env vars (all optional): MEMORY_HOME, MEMORY_SERVER_NAME, MEMORY_ACTOR,
 * MEMORY_DELIVERY, MEMORY_MCP_INSTRUCTIONS, MEMORY_MAX_INSTRUCTION_BYTES,
 * MEMORY_MAX_INJECT_TOKENS, MEMORY_TOKEN_CALIBRATION, MEMORY_MAX_FACETS,
 * MEMORY_MAX_ATOMS, MEMORY_HOOK_BUDGET_TOKENS, MEMORY_HOOK_DEDUP_MS,
 * MEMORY_SESSION_TTL_MS, MEMORY_EMBEDDING_*.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DeliveryMode } from './types.ts'

export interface FacetLimits {
  maxPerMemory: number
  maxTotal: number
  maxLength: number
  namespaces: string[]
}

export interface HookConfig {
  /** Token budget for automatic hook injection. */
  budgetTokens: number
  /** Same prompt inside this window is injected only once. */
  dedupWindowMs: number
}

export interface EmbeddingConfig {
  provider: 'hashed' | 'openai-compatible'
  model: string
  dim: number
  baseUrl?: string
  apiKeyEnv: string
  timeoutMs: number
  /** When the remote provider fails, fall back to the deterministic local one. */
  fallbackToHashed: boolean
}

export interface InjectionConfig {
  maxInjectTokens: number
  /** Relative share of the memory budget for S0 / S1 / slot. Must sum to 1. */
  segmentSplit: { s0: number; s1: number; slot: number }
  rrfK: number
  rrfWeights: { exact: number; fca: number; lexical: number; vector: number }
  reservedSlots: { exact: number; fca: number }
  maxCandidates: number
  tokenCalibration: number
  /** Value-model weights (I design 14.2, reduced form). */
  value: { relevance: number; recency: number; fcaAffinity: number; pin: number; cost: number }
  recencyHalfLifeDays: number
}

export interface MemoryConfig {
  home: string
  memoriesDir: string
  metaDir: string
  indexDir: string
  logDir: string
  sessionsDir: string
  dbPath: string
  stateDir: string
  statePath: string
  activeSessionPath: string
  harnessDir: string
  serverName: string
  actor: string
  delivery: DeliveryMode
  instructionsFile?: string
  /** Static text that carries the P segment through MCP server instructions. */
  maxInstructionBytes: number
  facets: FacetLimits
  hook: HookConfig
  sessionTtlMs: number
  embedding: EmbeddingConfig
  injection: InjectionConfig
  clock: () => Date
}

export interface ConfigOverrides {
  home?: string
  serverName?: string
  actor?: string
  delivery?: DeliveryMode
  instructionsFile?: string
  clock?: () => Date
  env?: NodeJS.ProcessEnv
}

export const DEFAULT_NAMESPACES = [
  'domain',
  'task',
  'artifact',
  'symptom',
  'cause',
  'tool',
  'lang',
  'project',
  'person',
  'env',
  'status',
  'time',
]

export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.MEMORY_HOME?.trim() || join(homedir(), '.memory-mcp')
}

export function loadConfig(overrides: ConfigOverrides = {}): MemoryConfig {
  const env = overrides.env ?? process.env
  const home = overrides.home ?? defaultHome(env)

  const embedding: EmbeddingConfig = {
    provider: (env.MEMORY_EMBEDDING_PROVIDER as EmbeddingConfig['provider']) || 'hashed',
    model: env.MEMORY_EMBEDDING_MODEL || 'local-hash-256',
    dim: Number.parseInt(env.MEMORY_EMBEDDING_DIM || '256', 10),
    baseUrl: env.MEMORY_EMBEDDING_BASE_URL,
    apiKeyEnv: env.MEMORY_EMBEDDING_API_KEY_ENV || 'MEMORY_EMBEDDING_API_KEY',
    timeoutMs: Number.parseInt(env.MEMORY_EMBEDDING_TIMEOUT_MS || '15000', 10),
    fallbackToHashed: env.MEMORY_EMBEDDING_FALLBACK !== '0',
  }

  const injection: InjectionConfig = {
    maxInjectTokens: Number.parseInt(env.MEMORY_MAX_INJECT_TOKENS || '800', 10),
    segmentSplit: { s0: 0.35, s1: 0.35, slot: 0.3 },
    rrfK: 60,
    rrfWeights: { exact: 1.6, fca: 1.2, lexical: 1.0, vector: 0.8 },
    reservedSlots: { exact: 2, fca: 3 },
    maxCandidates: 64,
    tokenCalibration: Number.parseFloat(env.MEMORY_TOKEN_CALIBRATION || '1'),
    value: { relevance: 1.0, recency: 0.4, fcaAffinity: 0.3, pin: 0.5, cost: 0.15 },
    recencyHalfLifeDays: 30,
  }

  return {
    home,
    memoriesDir: join(home, 'memories'),
    metaDir: join(home, 'memories', 'meta'),
    indexDir: join(home, 'memories', 'index'),
    logDir: join(home, 'log'),
    sessionsDir: join(home, 'log', 'sessions'),
    dbPath: join(home, 'index.sqlite'),
    stateDir: join(home, 'state'),
    statePath: join(home, 'state', 'state.json'),
    activeSessionPath: join(home, 'state', 'active-session.json'),
    harnessDir: join(home, 'harness'),
    serverName: overrides.serverName ?? env.MEMORY_SERVER_NAME ?? 'memory',
    actor: overrides.actor ?? env.MEMORY_ACTOR ?? 'agent',
    delivery: overrides.delivery ?? ((env.MEMORY_DELIVERY as DeliveryMode) || 'tail'),
    instructionsFile: overrides.instructionsFile ?? (env.MEMORY_MCP_INSTRUCTIONS || undefined),
    maxInstructionBytes: Number.parseInt(env.MEMORY_MAX_INSTRUCTION_BYTES || '32768', 10),
    facets: {
      maxPerMemory: Number.parseInt(env.MEMORY_MAX_FACETS || '8', 10),
      maxTotal: Number.parseInt(env.MEMORY_MAX_ATOMS || '5000', 10),
      maxLength: 32,
      namespaces: DEFAULT_NAMESPACES,
    },
    hook: {
      budgetTokens: Number.parseInt(env.MEMORY_HOOK_BUDGET_TOKENS || '300', 10),
      dedupWindowMs: Number.parseInt(env.MEMORY_HOOK_DEDUP_MS || '5000', 10),
    },
    sessionTtlMs: Number.parseInt(env.MEMORY_SESSION_TTL_MS || String(30 * 60 * 1000), 10),
    embedding,
    injection,
    clock: overrides.clock ?? (() => new Date()),
  }
}
