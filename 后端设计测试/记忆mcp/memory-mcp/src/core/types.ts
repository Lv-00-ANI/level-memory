/** Shared domain types. This module must stay dependency-free. */

export type ChannelName = 'exact' | 'fca' | 'lexical' | 'vector'

/** Gaze state: `up` = captured as a concept, `none` = element (not captured). */
export type Gaze = 'up' | 'none'

export interface MemoryFrontmatter {
  memory_id: string
  version: number
  content_hash: string
  /** The only free input of the classification pipeline (`obs`). */
  facets: string[]
  /** Derived: hash of the closed attribute set. Absent for elements. */
  concept_id?: string
  /** Optional human name for the concept. Never used as identity. */
  label?: string
  gaze: Gaze
  created_at: string
  updated_at: string
  source_session?: string
  tags: string[]
  related: string[]
  pin?: boolean
  sensitive?: boolean
}

export interface MemoryEntry {
  frontmatter: MemoryFrontmatter
  body: string
  file_path: string
}

export interface RegistryRecord {
  memory_id: string
  version: number
  file_path: string
  content_hash: string
  concept_id: string | null
  label: string | null
  gaze: Gaze
  facets: string[]
  updated_at: string
  forgotten?: boolean
}

export interface VersionRecord {
  memory_id: string
  version: number
  hash: string
  file_path: string
  timestamp: string
}

export interface ConceptRecord {
  id: string
  /** Sorted attribute atoms; identity of the concept. */
  intent: string[]
  label: string | null
  created_at: string
}

export interface ConceptEdge {
  parent: string
  child: string
}

export interface LatticeDocument {
  version: 1
  concepts: ConceptRecord[]
  edges: ConceptEdge[]
}

export interface Candidate {
  memory_id: string
  version: number
  content_hash: string
  concept_id: string | null
  score: number
  channels: ChannelName[]
  ranks: Partial<Record<ChannelName, number>>
  tokens: number
  updated_at: string
  pin: boolean
  sensitive: boolean
  title: string
}

export type SegmentId = 'P' | 'R' | 'S0' | 'S1' | 'SLOT'
export type SegmentStability = 'static' | 'session' | 'turn' | 'ephemeral'

export interface SegmentItemRef {
  memory_id: string
  version: number
}

export interface Segment {
  id: SegmentId
  owner: 'harness' | 'memory'
  stability: SegmentStability
  content: string
  hash: string
  tokens: number
  cacheable: boolean
  /** Content references, so an audit can rebuild exactly what the model saw. */
  items: SegmentItemRef[]
}

export type InjectionOp =
  | 'TAIL_APPEND'
  | 'SLOT_REPLACE'
  | 'S0_REPLACE'
  | 'S1_REPLACE'
  | 'RETROACTIVE_INSERT'

export interface Degradation {
  requested: InjectionOp
  applied: InjectionOp
  reason: string
  missingChannel: string
}

export interface InjectionPlan {
  injection_id: string
  ops: InjectionOp[]
  degraded: Degradation[]
  segments: Segment[]
  text: string
  tokens: number
  budget: number
  next_cursor: number
  delivery: DeliveryMode
}

export type DeliveryMode = 'tail' | 'segment' | 'hook-tail'

export type LogEventType =
  | 'memory.read'
  | 'memory.write'
  | 'memory.update'
  | 'memory.forget'
  | 'memory.gaze'
  | 'injection.applied'
  | 'projection.apply'
  | 'branch.fork'
  | 'branch.merge'
  | 'branch.checkout'
  | 'session.start'
  | 'session.end'

export interface LogEvent {
  seq: number
  type: LogEventType
  timestamp: string
  actor: string
  session: string
  branch_ref: string
  parent_seq: number | null
  payload: Record<string, unknown>
}

export interface AppendedEvent {
  event: LogEvent
  commit: string
}

// ---------------------------------------------------------------------------
// Harness frontend (profile) types
// ---------------------------------------------------------------------------

export type DiscoveryKind = 'cordis-patch' | 'mcp-json' | 'toml' | 'cli-flag' | 'manual'
export type TransportKind = 'stdio' | 'streamable-http'
export type InstructionsChannel = 'mcp-server-instructions' | 'none'
export type LifecycleKind = 'plugin-managed' | 'session-managed' | 'external'
export type VerifyKind = 'dump-config' | 'mcp-handshake' | 'file-parse'

export interface HarnessCapabilities {
  discovery: DiscoveryKind
  transport: TransportKind[]
  channels: {
    tools: boolean
    instructions: InstructionsChannel
    resources: boolean
    systemPromptSegment: boolean
    projection: boolean
    hookContext: boolean
    cacheUsage: boolean
  }
  toolNaming: { pattern: string; maxLen: number; charset: string }
  envPolicy: { scrub: string[]; allow: string[] }
  lifecycle: LifecycleKind
  verification: VerifyKind[]
}

export interface HarnessTarget {
  scope: 'global' | 'profile' | 'project'
  path: string
}

export interface HarnessEntry {
  plugin: string
  id: string
  serverName: string
}

export interface HarnessProfile {
  schemaVersion: 1
  id: string
  displayName: string
  tier: 'T0' | 'T1' | 'T2' | 'T3'
  match: { versionRange?: string; homeEnv?: string }
  capabilities: HarnessCapabilities
  targets: HarnessTarget[]
  entry: HarnessEntry
  instructions: { profile: string; includeProviderGuidance: boolean }
  defaults: {
    transport: TransportKind
    toolCallTimeoutMs: number
    maxInstructionBytes: number
    maxInjectTokens: number
  }
  verify: { dumpConfig: boolean; handshake: boolean }
}

export interface PlannedDelivery {
  delivery: DeliveryMode
  applied: InjectionOp[]
  degraded: Degradation[]
  requested: InjectionOp[]
}

export interface Artifact {
  kind: string
  /** Absolute destination path. */
  path: string
  content: string
  sha256: string
}

export interface Manifest {
  schemaVersion: 1
  profile: string
  profileTier: string
  serverName: string
  generatedAt: string
  nodeBinary: string
  serverEntry: string
  home: string
  scope: 'global' | 'profile' | 'project'
  targetPath: string
  blockSha256: string
  targetBeforeSha256: string | null
  delivery: DeliveryMode
  degraded: Degradation[]
  artifacts: { kind: string; path: string; sha256: string }[]
}

export interface SearchRequest {
  query?: string
  concept?: string
  k?: number
  channels?: ChannelName[]
  includeSensitive?: boolean
  session?: string
}

export interface SearchResult {
  candidates: Candidate[]
  strategy_version: string
  channels: ChannelName[]
  classified: boolean
  concept_ids: string[]
  took_ms: number
}
