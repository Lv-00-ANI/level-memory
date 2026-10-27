import type { MemoryConfig } from '../core/config.ts'
import { MemError } from '../core/errors.ts'
import { sha256Hex, sha256Tagged } from '../core/hash.ts'
import { estimateTokens, truncateToTokens } from '../core/text.ts'
import type { Degradation, DeliveryMode, InjectionOp, InjectionPlan, Segment } from '../core/types.ts'

export interface InjectionItem {
  memory_id: string
  version: number
  title: string
  text: string
  tokens: number
  pin: boolean
  score: number
}

export interface CompileInput {
  pinned: InjectionItem[]
  selected: InjectionItem[]
  budget: number
  cursor: number
  delivery: DeliveryMode
  /** Hash of the instructions (P segment) as provided by the server this run. */
  pHash: string | null
  /** Hash recorded by the previous compile; a mismatch violates I1. */
  previousPHash: string | null
  calibration: number
}

const REQUESTED: InjectionOp[] = ['S0_REPLACE', 'S1_REPLACE', 'SLOT_REPLACE']

/**
 * Injection compiler (I design §10): assembles S0/S1/slot under a token budget,
 * records which operators were requested versus applied, and enforces the
 * prefix invariant (I1). It never mutates the harness history: the returned
 * text is delivered by whatever channel the harness frontend declared.
 */
export function compileInjection(config: MemoryConfig, input: CompileInput): InjectionPlan {
  if (input.previousPHash && input.pHash && input.previousPHash !== input.pHash) {
    throw new MemError('E_PREFIX', 'P segment hash drifted between compilations', {
      hint: 'instructions must be static; rebuild them from the profile and restart the server',
      details: { previous: input.previousPHash, current: input.pHash },
    })
  }
  const budget = Math.max(32, input.budget)
  const split = config.injection.segmentSplit
  const limits = {
    s0: Math.floor(budget * split.s0),
    s1: Math.floor(budget * split.s1),
    slot: Math.floor(budget * split.slot),
  }

  // Pinned memories are the stable block: let S0 borrow from the other segments
  // so that a pin is never silently dropped while budget remains.
  const pinnedTokens = input.pinned.reduce((sum, item) => sum + (item.tokens || 0), 0)
  const s0Limit = Math.min(budget, Math.max(limits.s0, pinnedTokens))
  const s0 = fillSegment('S0', 'session', input.pinned.slice().sort((a, b) => (a.memory_id < b.memory_id ? -1 : 1)), s0Limit, input.calibration)
  if (s0.items.length < input.pinned.length) {
    throw new MemError('E_BUDGET', `pinned memories exceed the whole injection budget (${pinnedTokens} > ${budget})`, {
      hint: 'raise MEMORY_MAX_INJECT_TOKENS or unpin a memory',
    })
  }

  const selected = input.selected
    .filter((item) => !item.pin)
    .slice()
    .sort((a, b) => b.score - a.score || (a.memory_id < b.memory_id ? -1 : 1))
  const remainingAfterPinned = budget - s0.tokens
  const s1 = fillSegment('S1', 'turn', selected, Math.min(limits.s1, remainingAfterPinned), input.calibration)
  const usedIds = new Set([...s0.items, ...s1.items].map((item) => item.memory_id))
  const rest = selected.filter((item) => !usedIds.has(item.memory_id))
  const slotLimit = Math.min(limits.slot, Math.max(0, remainingAfterPinned - s1.tokens))
  const slot = fillSegment('SLOT', 'ephemeral', rest, slotLimit, input.calibration)

  const degraded = computeDegradations(input.delivery)
  const ops: InjectionOp[] = input.delivery === 'segment' ? [...REQUESTED] : ['TAIL_APPEND']

  const segments: Segment[] = [
    {
      id: 'P',
      owner: 'memory',
      stability: 'static',
      content: '',
      hash: input.pHash ?? sha256Tagged(''),
      tokens: 0,
      cacheable: true,
      items: [],
    },
    segmentOf('S0', 'session', s0.items),
    segmentOf('S1', 'turn', s1.items),
    segmentOf('SLOT', 'ephemeral', slot.items),
  ]

  const text = renderInjectionText(segments, degraded, input.delivery)
  const tokens = segments.reduce((sum, segment) => sum + segment.tokens, 0)
  if (tokens > budget) {
    throw new MemError('E_BUDGET', `compiled injection exceeds budget (${tokens} > ${budget})`)
  }
  const injection_id = `inj_${sha256Hex(
    JSON.stringify({
      segments: segments.map((segment) => [segment.id, segment.hash]),
      cursor: input.cursor,
      delivery: input.delivery,
      ops,
    }),
  ).slice(0, 16)}`

  return {
    injection_id,
    ops,
    degraded,
    segments,
    text,
    tokens,
    budget,
    next_cursor: input.cursor,
    delivery: input.delivery,
  }
}

function fillSegment(
  id: 'S0' | 'S1' | 'SLOT',
  stability: Segment['stability'],
  items: InjectionItem[],
  limit: number,
  calibration: number,
): { items: InjectionItem[]; tokens: number } {
  void id
  void stability
  const picked: InjectionItem[] = []
  let used = 0
  for (const item of items) {
    const tokens = item.tokens || estimateTokens(`${item.title}\n${item.text}`, calibration)
    if (used + tokens > limit) continue
    picked.push({ ...item, tokens })
    used += tokens
  }
  return { items: picked, tokens: used }
}

function segmentOf(id: 'S0' | 'S1' | 'SLOT', stability: Segment['stability'], items: InjectionItem[]): Segment {
  const content = items.map((item) => renderItemText(item.title, item.text)).join('\n')
  return {
    id,
    owner: 'memory',
    stability,
    content,
    hash: sha256Tagged(content),
    tokens: items.reduce((sum, item) => sum + (item.tokens || 0), 0),
    cacheable: id === 'S0',
    items: items.map((item) => ({ memory_id: item.memory_id, version: item.version })),
  }
}

/** One rendered line of a segment. Exported so audit reconstruction is byte-identical. */
export function renderItemText(title: string, text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return `- ${title}: ${truncateToTokens(collapsed, 220)}`
}

function computeDegradations(delivery: DeliveryMode): Degradation[] {
  if (delivery === 'segment') return []
  return REQUESTED.map((op) => ({
    requested: op,
    applied: 'TAIL_APPEND' as InjectionOp,
    reason: 'the harness channel only appends context; segment replacement is unavailable',
    missingChannel: 'system-prompt-segment',
  }))
}

/**
 * Assemble the model-visible text from segments. Also used by `memory_audit`
 * to rebuild what the model saw, so the format lives in exactly one place.
 */
export function renderInjectionText(
  segments: { id: string; content: string }[],
  degraded: Degradation[],
  delivery: DeliveryMode,
): string {
  const parts: string[] = []
  for (const segment of segments) {
    if (segment.id === 'P' || segment.content === '') continue
    parts.push(`[memory:${segment.id}]`)
    parts.push(segment.content)
  }
  if (degraded.length > 0) {
    const names = degraded.map((entry) => opName(entry.requested)).join(',')
    parts.push(`[memory:delivery=${delivery};degraded=${names}]`)
  }
  return parts.join('\n')
}

function opName(op: InjectionOp): string {
  switch (op) {
    case 'S0_REPLACE':
      return 's0'
    case 'S1_REPLACE':
      return 's1'
    case 'SLOT_REPLACE':
      return 'slot'
    default:
      return op.toLowerCase()
  }
}
