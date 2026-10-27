import type {
  Degradation,
  DeliveryMode,
  HarnessCapabilities,
  InjectionOp,
  PlannedDelivery,
} from '../core/types.ts'

/**
 * Capability → delivery planning.
 *
 * Planning happens *before* any artifact is emitted (design §5.4): the set of
 * degradations written into `manifest.json` is fixed here, and the whole point
 * is that nothing is silently dropped at runtime.
 *
 * Channels:
 * - `systemPromptSegment` → S0/S1/slot can land at their native positions.
 * - `hookContext`         → appended context after the user prompt (`hook-tail`).
 * - otherwise             → plain tail append (`tail`).
 *
 * `RETROACTIVE_INSERT` rewrites already-produced history. Even T3 needs a
 * native plugin for that; this version never applies it.
 */

const SEGMENT_OPS: InjectionOp[] = ['S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE']

export function planDelivery(caps: HarnessCapabilities): PlannedDelivery {
  const delivery: DeliveryMode = caps.channels.systemPromptSegment
    ? 'segment'
    : caps.channels.hookContext
      ? 'hook-tail'
      : 'tail'

  const requested: InjectionOp[] = ['TAIL_APPEND', ...SEGMENT_OPS, 'RETROACTIVE_INSERT']
  const applied: InjectionOp[] = ['TAIL_APPEND']
  const degraded: Degradation[] = []

  if (delivery === 'segment') {
    applied.push(...SEGMENT_OPS)
  } else {
    for (const op of SEGMENT_OPS) {
      degraded.push({
        requested: op,
        applied: 'TAIL_APPEND',
        reason: 'harness has no system prompt segment channel; content is appended at the tail',
        missingChannel: 'system-prompt-segment',
      })
    }
  }

  degraded.push({
    requested: 'RETROACTIVE_INSERT',
    applied: 'TAIL_APPEND',
    reason: 'retroactive insertion requires rewriting projected history, which no current harness exposes',
    missingChannel: 'projection',
  })

  return { delivery, applied, degraded, requested }
}
