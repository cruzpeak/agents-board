// The logic the four live pages share (specs/features/threads.md, "Pages that refresh"), with no browser in it so it can be tested alone.
// The poller itself (`lib/threads/poll.ts`) is unchanged: this module only builds what it compares and the rules around it.

import { announcement, POLL_MS } from '@/lib/threads/poll'

/** The header counts as one string: `${inbox.count}${inbox.capped ? '+' : ''}.${decisions}`. Digits, an optional '+', a dot. */
export function forYouKey(inbox: { count: number; capped: boolean }, decisions: number): string {
  return `${inbox.count}${inbox.capped ? '+' : ''}.${decisions}`
}

/** What the counts part of a key says when the page could not read the header counts while it rendered (never a value `forYouKey` makes). */
export const UNKNOWN_FOR_YOU = '-'

/**
 * What a page compares: its stamp and the header counts in one string, so `step` sees "changed" when either part differs. A page that
 * could not read the counts (`forYou` null) has no baseline for them: see `adoptsCounts`.
 */
export function pollKey(stamp: string, forYou: string | null): string {
  return `${stamp}|${forYou ?? UNKNOWN_FOR_YOU}`
}

/**
 * The page was drawn without a count (the read failed while it rendered) and the first answer shows the same content: the answer's
 * counts become the page's baseline and nothing is redrawn (a redraw would fail the same way and loop every five seconds). An answer
 * whose stamp part differs is a real change and redraws as usual.
 */
export function adoptsCounts(baselineKey: string, answeredKey: string): boolean {
  const [stamp, counts] = splitKey(baselineKey)
  const [answeredStamp, answeredCounts] = splitKey(answeredKey)
  return counts === UNKNOWN_FOR_YOU && answeredCounts !== UNKNOWN_FOR_YOU && stamp === answeredStamp
}

function splitKey(key: string): [string, string] {
  const at = key.lastIndexOf('|')
  return [key.slice(0, at), key.slice(at + 1)]
}

/**
 * What a change that cannot be shown yet (the page is busy) does on screen. Only a change of the page's content shows "Show new
 * activity" and says so once; a change of the header counts alone waits silently (no button, no sentence) and is shown when the
 * page is no longer busy. `answeredKey` is null when no answer has been seen.
 */
export function deferEffect(baselineKey: string, answeredKey: string | null, alreadySaid: boolean): { button: boolean; say: boolean } {
  const changed = answeredKey !== null && contentChanged(baselineKey, answeredKey)
  return { button: changed, say: changed && !alreadySaid }
}

/** A request that has not answered after this long is given up (it counts as an error and the poller backs off). */
export const FETCH_TIMEOUT_MS = 15000

/** Polls in a row that failed before the page says live updates are paused. */
export const PAUSED_AFTER_FAILURES = 3

/** The quiet line (no announcement) the poller shows after `PAUSED_AFTER_FAILURES` failed polls in a row, until the next one answers. */
export const PAUSED_LINE = 'Live updates are paused. This page will try again.'

export function isPaused(failures: number): boolean {
  return failures >= PAUSED_AFTER_FAILURES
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
export function readLiveBody(body: unknown, withLastEntry = false): { stamp: string; forYou: string; lastEntry: number } | null {
  if (!body || typeof body !== 'object') return null
  const read = body as { stamp?: unknown; forYou?: unknown; lastEntry?: unknown }
  if (typeof read.stamp !== 'string' || typeof read.forYou !== 'string') return null
  // The card page's answer carries `lastEntry`; one without it is an error there, never a 0 (which would read as "no entries").
  if (withLastEntry && (typeof read.lastEntry !== 'number' || !Number.isInteger(read.lastEntry) || read.lastEntry < 0)) return null
  return { stamp: read.stamp, forYou: read.forYou, lastEntry: typeof read.lastEntry === 'number' ? read.lastEntry : 0 }
}
