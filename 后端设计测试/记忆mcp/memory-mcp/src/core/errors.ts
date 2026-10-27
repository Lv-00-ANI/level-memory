/**
 * Stable error codes. Callers (agents, CLI, harness frontends) branch on
 * `code`, never on the message text.
 */
export const ErrorCodes = {
  HOME: 'E_HOME',
  NODE: 'E_NODE',
  VERSION: 'E_VERSION',
  HASH: 'E_HASH',
  BUDGET: 'E_BUDGET',
  PREFIX: 'E_PREFIX',
  INDEX: 'E_INDEX',
  GIT: 'E_GIT',
  ARGS: 'E_ARGS',
  PROFILE: 'E_PROFILE',
  FACET: 'E_FACET',
  CONCEPT: 'E_CONCEPT',
  IO: 'E_IO',
  NOT_FOUND: 'E_NOT_FOUND',
  NOT_IMPLEMENTED: 'E_NOT_IMPLEMENTED',
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

export interface MemErrorJson {
  code: ErrorCode
  message: string
  hint?: string
  details?: Record<string, unknown>
}

export class MemError extends Error {
  readonly code: ErrorCode
  readonly hint?: string
  readonly details?: Record<string, unknown>

  constructor(
    code: ErrorCode,
    message: string,
    options?: { hint?: string; details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'MemError'
    this.code = code
    this.hint = options?.hint
    this.details = options?.details
  }

  toJSON(): MemErrorJson {
    const out: MemErrorJson = { code: this.code, message: this.message }
    if (this.hint !== undefined) out.hint = this.hint
    if (this.details !== undefined) out.details = this.details
    return out
  }
}

export function isMemError(value: unknown): value is MemError {
  return value instanceof MemError
}

/** Wrap an unknown thrown value as a MemError without losing the original message. */
export function asMemError(value: unknown, code: ErrorCode, context: string): MemError {
  if (isMemError(value)) return value
  const message = value instanceof Error ? value.message : String(value)
  return new MemError(code, `${context}: ${message}`, { cause: value })
}
