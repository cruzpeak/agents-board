import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import { cache } from 'react'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { describeDbError } from '@/lib/db/connection'
import { withReadTimeout } from '@/lib/db/read-timeout'
import { STAMP_TIMEOUT_MS } from '@/lib/live/limits'
import { COUNT_TIMEOUT_MS } from '@/lib/notifications/limits'
import { cardStamp, countDecisionsToPick, decisionsStamp, listAddressees, listOpenDecisions, loadThread, openHolds, projectStamp } from './data'
import { HOLDS_SHOWN } from './limits'

// Page loaders: check the signed-in user first, then call the data function.
// Cached for one request, so a page and what it renders share one set of queries.

/**
 * The latest page of a card's thread, or the page before entry `before` (a plain digit string from the address, already
 * parsed by the page with `parseBefore`; undefined for the latest).
 */
export const loadThreadPage = cache(async (slug: string, number: unknown, before: unknown) => {
  const user = await requireUser()
  return loadThread(getDb(), user, slug, number, before === undefined ? {} : { before })
})

/** Who a question on this project can be addressed to (the writing box's list). */
export const loadAddressees = cache(async (slug: string) => {
  const user = await requireUser()
  return listAddressees(getDb(), user, slug)
})

/**
 * One entry of a card's thread by its number, or null when there is none. Used only to check the fact an address claims
 * (`?done=answered&entry=5`): the page states what this read finds, never what the address says.
 */
export const loadThreadEntry = cache(async (slug: string, number: unknown, entry: number) => {
  const user = await requireUser()
  const read = await loadThread(getDb(), user, slug, number, { before: entry + 1, limit: 1 })
  if (!read.ok) return null
  const found = read.value.entries[0]
  return found?.number === entry ? found : null
})

/** The card's open blocking questions and Decisions, the first `HOLDS_SHOWN` with who can lift each, and how many there are (the Waiting on sheet). */
export const loadOpenHolds = cache(async (slug: string, number: unknown) => {
  const user = await requireUser()
  return openHolds(getDb(), user, slug, number, { limit: HOLDS_SHOWN })
})

/** The stamp of one card, for the card page's render (the poll reads it through `lib/live/loaders.ts`): under the stamp bound. */
export const loadCardStamp = cache(async (slug: string, number: unknown) => {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, (db) => cardStamp(db, user, slug, number))
})

/** The stamp of a project's board, for the board's render (read before the board's own data). Under the stamp bound. */
export const loadProjectStamp = cache(async (slug: string) => {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, (db) => projectStamp(db, user, slug))
})

/** The stamp of the open Decisions the user can see, for the Decisions page's render (read before the list). Under the stamp bound. */
export const loadDecisionsStamp = cache(async () => {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, (db) => decisionsStamp(db, user))
})

/** The open Decisions of every project the user can see, oldest first (the Decisions page). */
export const loadOpenDecisions = cache(async () => {
  const user = await requireUser()
  return listOpenDecisions(getDb(), user)
})

/**
 * How many open Decisions the user can pick, for the header: one indexed count per page render, under the same 2 s bound as the Inbox
 * count (a read that runs longer is cancelled and the header shows no badge, `loadDecisionCountOrZero`).
 */
export const loadDecisionCount = cache(async () => {
  const user = await requireUser()
  return withReadTimeout(getDb(), COUNT_TIMEOUT_MS, (db) => countDecisionsToPick(db, user))
})

/**
 * For the shell's header. If the count cannot be read the header still renders (without a count) and the page below shows its
 * own error, like the project list. A sign-in redirect is never swallowed.
 */
export async function loadDecisionCountOrZero(): Promise<number> {
  try {
    return await loadDecisionCount()
  } catch (error) {
    unstable_rethrow(error)
    // Name and code only (as the inbox count and the routes log): the message of a cancelled statement holds nothing the log needs.
    console.error(`decision count failed: ${describeDbError(error, null)}`)
    return 0
  }
}
