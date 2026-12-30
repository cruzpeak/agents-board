import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import { cache } from 'react'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { describeDbError } from '@/lib/db/connection'
import { withReadTimeout } from '@/lib/db/read-timeout'
import { STAMP_TIMEOUT_MS } from '@/lib/live/limits'
import { countInboxAll, inboxItemState, inboxStamp, listInboxAll } from './data'
import type { InboxPageCursor } from './inbox-cursor'
import { COUNT_TIMEOUT_MS, INBOX_PAGE_DEFAULT, PAGE_TIMEOUT_MS } from './limits'

// Page loaders of the owner's inbox: check the signed-in user first, then call the data function. Cached for one request, so a
// page and what it renders share one set of queries (specs/features/threads.md, "The owner's inbox").

/** One page of the signed-in user's open items in every project they can see. `before` is a parsed cursor (`parseInboxBefore`) or undefined for the newest. */
export const loadInboxPage = cache(async (before: InboxPageCursor | undefined) => {
  const user = await requireUser()
  // A page read that runs over five seconds is cancelled and the page's error boundary answers, not a request that waits on.
  return withReadTimeout(getDb(), PAGE_TIMEOUT_MS, (db) => listInboxAll(db, user, { before, limit: INBOX_PAGE_DEFAULT }))
})

/** The stamp of the newest inbox page, for the page's render (read before the page's own data). Under the stamp bound. Never a cursor page. */
export const loadInboxStamp = cache(async () => {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, (db) => inboxStamp(db, user))
})

/** The header's count (cached per request, so the shell and a page share one read). */
export const loadInboxCount = cache(async () => {
  const user = await requireUser()
  // The shell reads this on every signed-in page: a read that runs over two seconds (items hidden by an archived card or a lost role
  // are walked too) is cancelled and the header shows no badge (`loadInboxCountOrZero`), instead of every page waiting for it.
  return withReadTimeout(getDb(), COUNT_TIMEOUT_MS, (db) => countInboxAll(db, user))
})

/**
 * For the shell's header. If the count cannot be read the header still renders (without a count) and the page below shows its own
 * error. A sign-in redirect is never swallowed.
 */
export async function loadInboxCountOrZero(): Promise<{ count: number; capped: boolean }> {
  try {
    return await loadInboxCount()
  } catch (error) {
    unstable_rethrow(error)
    // Name and code only: the message of a cancelled statement holds nothing the log needs.
    console.error(`inbox count failed: ${describeDbError(error, null)}`)
    return { count: 0, capped: false }
  }
}

/** The fact an address claims after a dismiss (`?dismissed=`): the user's own item about that entry, whatever its state, or null. */
export const loadInboxItem = cache(async (slug: string, card: unknown, entry: unknown) => {
  const user = await requireUser()
  return inboxItemState(getDb(), user, slug, card, entry)
})
