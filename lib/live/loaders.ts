import 'server-only'
import { cache } from 'react'
import { unstable_rethrow } from 'next/navigation'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { withReadTimeout } from '@/lib/db/read-timeout'
import type { Db } from '@/lib/db/types'
import { countInboxAll, inboxStamp } from '@/lib/notifications/data'
import { loadInboxCount } from '@/lib/notifications/loaders'
import { loadDecisionCount } from '@/lib/threads/loaders'
import { cardStamp, countDecisionsToPick, decisionsStamp, projectStamp } from '@/lib/threads/data'
import type { Actor } from '@/lib/projects/data'
import { STAMP_TIMEOUT_MS } from './limits'
import { forYouKey } from './page-poll'

// The loaders of the pages that refresh themselves (task A9b, specs/features/threads.md, "Pages that refresh"): one per stamp route, and
// `loadForYou` for the pages' own render. Each `load…Live` checks the signed-in user first, then opens ONE read-only transaction with a
// 2 s `statement_timeout` and reads the stamp, the Inbox count and the Decisions count in it, each exactly once: a poll costs one user
// check and these three statements. A statement over the bound is cancelled by the database, the error reaches the route, and the route
// answers 503. They live here, not in a feature's `loaders.ts`, so neither feature imports the other's data module (decision of A9b, Q4).

type NotFound = { ok: false; reason: 'not-found' }
export type Live<T> = { ok: true; value: T & { forYou: string } } | NotFound

/** The two header counts, read once each in the same transaction as the stamp, as one string (`forYouKey`). */
async function forYouIn(tx: Db, user: Actor): Promise<string> {
  const inbox = await countInboxAll(tx, user)
  const decisions = await countDecisionsToPick(tx, user)
  return forYouKey(inbox, decisions)
}

/**
 * The header counts for a page's own render (cached per render): the same cached loaders the shell reads, so the header and the page
 * share one read of each count (a failed one is cached too, so it is not read twice). When either count cannot be read the answer is
 * null, not a made-up 0.0: the page then has no baseline for the counts, and its poller adopts the first answer's without a redraw
 * (otherwise a page drawn with 0.0 would redraw every poll, and fail the same way each time). The shell logs the failure.
 */
export const loadForYou = cache(async (): Promise<string | null> => {
  await requireUser()
  try {
    const inbox = await loadInboxCount()
    const decisions = await loadDecisionCount()
    return forYouKey(inbox, decisions)
  } catch (error) {
    unstable_rethrow(error)
    return null
  }
})

/** The project board's poll: its stamp and the header counts. A project the viewer cannot see, an archived or an unknown one: not-found. */
export async function loadProjectLive(slug: string): Promise<Live<{ stamp: string }>> {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, async (tx) => {
    const stamp = await projectStamp(tx, user, slug)
    if (!stamp.ok) return stamp
    return { ok: true, value: { stamp: stamp.value.stamp, forYou: await forYouIn(tx, user) } }
  })
}

/** The Decisions page's poll: its stamp and the header counts. */
export async function loadDecisionsLive(): Promise<Live<{ stamp: string }>> {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, async (tx) => {
    const { stamp } = await decisionsStamp(tx, user)
    return { ok: true, value: { stamp, forYou: await forYouIn(tx, user) } }
  })
}

/** The inbox page's poll (newest page only): its stamp and the header counts. */
export async function loadInboxLive(): Promise<Live<{ stamp: string }>> {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, async (tx) => {
    const { stamp } = await inboxStamp(tx, user)
    return { ok: true, value: { stamp, forYou: await forYouIn(tx, user) } }
  })
}

/** The card page's poll: its stamp, its last entry and the header counts. */
export async function loadCardLive(slug: string, number: unknown): Promise<Live<{ stamp: string; lastEntry: number }>> {
  const user = await requireUser()
  return withReadTimeout(getDb(), STAMP_TIMEOUT_MS, async (tx) => {
    const stamp = await cardStamp(tx, user, slug, number)
    if (!stamp.ok) return stamp
    return { ok: true, value: { stamp: stamp.value.stamp, lastEntry: stamp.value.lastEntry, forYou: await forYouIn(tx, user) } }
  })
}
