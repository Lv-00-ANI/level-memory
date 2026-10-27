import type { MemoryConfig } from '../core/config.ts'
import { sha256Tagged } from '../core/hash.ts'
import type { InjectionPlan } from '../core/types.ts'
import type { SqliteIndex } from '../store/sqlite-index.ts'
import type { SessionManager } from '../store/session-manager.ts'

export interface AuditResult {
  created: boolean
  commit: string | null
}

/**
 * Persist an injection decision. Idempotent by `injection_id`: repeating the
 * same compile (same segments, same cursor) records it once.
 */
export function recordInjection(
  deps: { config: MemoryConfig; index: SqliteIndex; sessions: SessionManager },
  plan: InjectionPlan,
  session: string,
): AuditResult {
  const existing = deps.index.getProjection(plan.injection_id)
  if (existing) return { created: false, commit: existing.commit_hash }
  const segments = plan.segments.map((segment) => ({
    id: segment.id,
    hash: segment.hash,
    tokens: segment.tokens,
    items: segment.items,
  }))

  const appended = deps.sessions.append(
    'injection.applied',
    {
      injection_id: plan.injection_id,
      ops: plan.ops,
      tokens: plan.tokens,
      budget: plan.budget,
      delivery: plan.delivery,
      degraded: plan.degraded.map((entry) => entry.requested),
      segments,
    },
    session,
  )

  deps.index.insertProjection({
    injection_id: plan.injection_id,
    commit_hash: appended.commit,
    ts: appended.event.timestamp,
    ops_json: JSON.stringify(plan.ops),
    segments_json: JSON.stringify(segments),
    tokens: plan.tokens,
    budget: plan.budget,
    delivery: plan.delivery,
    degraded_json: JSON.stringify(plan.degraded),
    strategy_version: 'v1',
    embedding_model: deps.config.embedding.model,
    fca_build_version: 'v1',
  })
  deps.index.insertLogEvent(appended.event, appended.commit, sha256Tagged(JSON.stringify(appended.event.payload)))
  return { created: true, commit: appended.commit }
}
