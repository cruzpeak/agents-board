// The numbers of the write frame (specs/features/agents.md, "Writes"). Pure.

/** Spec section 11, "Rate limits": writes per token, counted in the database (`agent_api_writes`). */
export const WRITES_PER_MINUTE = 30
export const WRITES_PER_HOUR = 300
/** How long an idempotency key keeps its answer. */
export const KEY_TTL_HOURS = 24
/** The whole body of a write must arrive within this time (408), so a slow sender cannot hold a connection open. */
export const BODY_READ_MS = 10_000
/**
 * Set local to every write transaction. The body is read before the transaction opens (10 s at most), and a route's `maxDuration`
 * is 30 s. A lock wait is bounded by 5 s (the first three statements of `lockForWrite` can each wait: 15 s at the very worst), a
 * statement by 10 s, and a stalled client holding the transaction open by 15 s, so the body deadline plus the lock waits fit
 * inside the 30 s ceiling and a write cannot hold the project lock for long.
 */
export const WRITE_LOCK_TIMEOUT_MS = 5_000
export const WRITE_STATEMENT_TIMEOUT_MS = 10_000
export const WRITE_IDLE_IN_TRANSACTION_MS = 15_000

/** A stored answer stays far below the 16,384 bytes `agent_api_writes_response_check` allows (`fitAnswer`, `write-frame.ts`). */
export const ANSWER_MAX_BYTES = 8_192
/** At most this many handles and this many role keys in a `tagged` answer; more are cut and `truncated: true` says so. */
export const TAGGED_MAX = 50
/** At most this many open blocking items in a `blocking-open` refusal's `open`; `openCount` is always the total. */
export const OPEN_LIST_MAX = 20
