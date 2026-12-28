// The logic the four live pages share (specs/features/threads.md, "Pages that refresh"), with no browser in it so it can be tested alone.
// The poller itself (`lib/threads/poll.ts`) is unchanged: this module only builds what it compares and the rules around it.

import { announcement, POLL_MS } from '@/lib/threads/poll'

/** The header counts as one string: `${inbox.count}${inbox.capped ? '+' : ''}.${decisions}`. Digits, an optional '+', a dot. */
export function forYouKey(inbox: { count: number; capped: boolean }, decisions: number): string {
  return `${inbox.count}${inbox.capped ? '+' : ''}.${decisions}`
}

/** What a page compares: its stamp and the header counts in one string, so `step` sees "changed" when either part differs. */
export function pollKey(stamp: string, forYou: string): string {
  return `${stamp}|${forYou}`
}

/** True when the stamp part of two keys differs (not only the header counts). */
export function contentChanged(beforeKey: string, afterKey: string): boolean {
  return beforeKey.split('|')[0] !== afterKey.split('|')[0]
}

/** What the polite region says after a redraw the poller started on the board, the Decisions page and the inbox. Never names who. */
export const PAGE_ANNOUNCEMENT = 'This page was updated.'

/** What the polite region says when a change waits behind "Show new activity" on those pages (said once per waiting change). */
export const PAGE_DEFERRED_ANNOUNCEMENT = 'New activity on this page. Use Show new activity at the top of the page to see it.'

/** The card page's sentence after a redraw: the usual one when its content changed, nothing when only the header counts did. */
export function cardAnnouncement(before: number, after: number, changed: boolean): string {
  return changed ? announcement(before, after) : ''
}

/**
 * How long to wait before a request may start: no request starts less than `POLL_MS` after the previous one started, whatever asked
 * for it (the timer, the tab becoming visible, Show new activity). `wanted` is how long the caller would wait on its own.
 */
export function nextDelay(lastStart: number | null, now: number, wanted: number): number {
  if (lastStart === null) return Math.max(0, wanted)
  return Math.max(wanted, POLL_MS - (now - lastStart), 0)
}

/** What a stamp route's body must look like for a page: a stamp string and the `forYou` string (an older release's body has none: an error). */
export function readLiveBody(body: unknown): { stamp: string; forYou: string; lastEntry: number | null } | null {
  if (!body || typeof body !== 'object') return null
  const read = body as { stamp?: unknown; forYou?: unknown; lastEntry?: unknown }
  if (typeof read.stamp !== 'string' || typeof read.forYou !== 'string') return null
  return { stamp: read.stamp, forYou: read.forYou, lastEntry: typeof read.lastEntry === 'number' ? read.lastEntry : null }
}
