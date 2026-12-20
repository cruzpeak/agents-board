// The bounds of the inbox (specs/features/threads.md, "Notifications"; specs/features/agents.md for the route). Task A8b reads them.
export const INBOX_PAGE_DEFAULT = 50
export const INBOX_PAGE_MAX = 100
/** The most bytes of JSON one inbox answer may hold (the data function knows nothing of bytes: the op cuts the page). */
export const INBOX_BYTES_MAX = 131_072

/**
 * The open count of an inbox is counted up to this many items and no further (a bounded query: it stops after the first
 * `OPEN_COUNT_CAP + 1` open items). Above it the answer says `openCount: 1000` with the flag `openCountCapped: true`.
 */
export const OPEN_COUNT_CAP = 1_000

/** How long the header's count (read on every signed-in page) may run before the database cancels it; the header then shows no badge. */
export const COUNT_TIMEOUT_MS = 2_000
/** How long the inbox page's own read may run before it is cancelled (the page's error boundary answers). */
export const PAGE_TIMEOUT_MS = 5_000

/** A page size from a caller: a whole number from 1 to INBOX_PAGE_MAX; anything that is not a finite number (NaN, Infinity) is the default. */
export function inboxLimit(n: number): number {
  if (!Number.isFinite(n)) return INBOX_PAGE_DEFAULT
  return Math.min(Math.max(Math.trunc(n), 1), INBOX_PAGE_MAX)
}
