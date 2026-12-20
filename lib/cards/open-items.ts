import 'server-only'
import { and, asc, eq, inArray, isNull, or, type SQL } from 'drizzle-orm'
import { cardEntries, projectRoles, users } from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { OPEN_ITEM_KINDS, type OpenItemKind, type WaitingTarget } from './workflow'

// What is still open on a card's thread: a question or a Decision that nobody has closed (specs/features/threads.md). Kept out of
// lib/threads/, which imports lib/cards/data.ts: the move rules read it, and that would be a cycle.
//
// "Open" is `closed_at is null and removed_at is null`. "Open blocking" adds `blocking`, and nothing about the kind: it
// is the predicate of `card_entries_open_blocking_idx`, so a blocking Decision is caught with no change here.

export type OpenBlocker = { number: number; kind: OpenItemKind }

/** The one predicate of "open blocking" (`openBlockers`, and `openHolds` in lib/threads/data.ts, which reads the same set capped). */
export const openBlockingOf = (...scope: (SQL | undefined)[]) =>
  and(...scope, eq(cardEntries.blocking, true), isNull(cardEntries.closedAt), isNull(cardEntries.removedAt))

/** The open blocking entries of a card, by entry number. The guard of every forward move and of the approval. */
export async function openBlockers(db: Pick<Db, 'select'>, cardId: string): Promise<OpenBlocker[]> {
  const rows = await db
    .select({ number: cardEntries.number, kind: cardEntries.kind })
    .from(cardEntries)
    .where(openBlockingOf(eq(cardEntries.cardId, cardId)))
    .orderBy(asc(cardEntries.number))
  return rows.map((r) => ({ number: r.number, kind: r.kind as OpenItemKind }))
}

export type OpenSummary = {
  /** Open questions and Decisions (blocking or not): `questions + decisions`. */
  count: number
  questions: number
  decisions: number
  /** The open blocking ones, by entry number. */
  blocking: OpenBlocker[]
  /** The open question or Decision with the lowest number, with its addressee (null when it has none). */
  oldest: { number: number; kind: OpenItemKind; target: WaitingTarget | null } | null
}

/**
 * The open items of one card (`{ cardId }`), of a set of cards (`{ cardIds }`: an empty set runs no query) or of every card of a
 * project (`{ projectId }`), in ONE query however many entries there are. A card with nothing open has no key in the map.
 */
export async function openSummaries(
  db: Pick<Db, 'select'>,
  scope: { cardId: string } | { cardIds: readonly string[] } | { projectId: string },
): Promise<Map<string, OpenSummary>> {
  if ('cardIds' in scope && scope.cardIds.length === 0) return new Map()
  const rows = await db
    .select({
      cardId: cardEntries.cardId,
      number: cardEntries.number,
      kind: cardEntries.kind,
      blocking: cardEntries.blocking,
      userId: users.id,
      displayName: users.displayName,
      handle: users.handle,
      userKind: users.kind,
      userDisabledAt: users.disabledAt,
      roleId: projectRoles.id,
      roleKey: projectRoles.key,
      roleName: projectRoles.name,
      roleArchivedAt: projectRoles.archivedAt,
    })
    .from(cardEntries)
    .leftJoin(users, eq(users.id, cardEntries.addressedUserId))
    .leftJoin(projectRoles, and(eq(projectRoles.projectId, cardEntries.projectId), eq(projectRoles.id, cardEntries.addressedRoleId)))
    .where(
      and(
        'cardId' in scope
          ? eq(cardEntries.cardId, scope.cardId)
          : 'cardIds' in scope
            ? inArray(cardEntries.cardId, [...scope.cardIds])
            : eq(cardEntries.projectId, scope.projectId),
        isNull(cardEntries.closedAt),
        isNull(cardEntries.removedAt),
        or(inArray(cardEntries.kind, [...OPEN_ITEM_KINDS]), eq(cardEntries.blocking, true)),
      ),
    )
    .orderBy(asc(cardEntries.cardId), asc(cardEntries.number))
  const out = new Map<string, OpenSummary>()
  for (const r of rows) {
    const s = out.get(r.cardId) ?? { count: 0, questions: 0, decisions: 0, blocking: [], oldest: null }
    out.set(r.cardId, s)
    if ((OPEN_ITEM_KINDS as readonly string[]).includes(r.kind)) {
      s.count += 1
      if (r.kind === 'decision') s.decisions += 1
      else s.questions += 1
      if (!s.oldest) {
        const target: WaitingTarget | null = r.userId
          ? { kind: 'user', id: r.userId, displayName: r.displayName!, handle: r.handle!, userKind: r.userKind!, inactive: r.userDisabledAt !== null }
          : r.roleId
            ? { kind: 'role', id: r.roleId, key: r.roleKey!, name: r.roleName!, inactive: r.roleArchivedAt !== null }
            : null
        s.oldest = { number: r.number, kind: r.kind as OpenItemKind, target }
      }
    }
    if (r.blocking) s.blocking.push({ number: r.number, kind: r.kind as OpenItemKind })
  }
  return out
}
