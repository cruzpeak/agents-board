import { COUNT_TIMEOUT_MS } from '@/lib/notifications/limits'

// The bound of every stamp read (task A9b, specs/features/threads.md, "Pages that refresh"). A stamp is read on every poll of every open
// page, so it runs under the same 2 s the header's count has (requirement 1 of the A9 security review): the database cancels it, the
// route answers 503 and the page does not redraw and waits longer.

/** How long a stamp read, and the two counts that travel with it, may run before the database cancels it. */
export const STAMP_TIMEOUT_MS = COUNT_TIMEOUT_MS
