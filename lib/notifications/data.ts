import 'server-only'
import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { writeAudit } from '@/lib/audit'
import { openProject } from '@/lib/cards/data'
import { parseNumber } from '@/lib/cards/input'
import {
  cardEntries,
  cards,
  notifications,
  projectMemberRoles,
  projectMembers,
  projectRoles,
  projects,
  projectStages,
  users,
  type NotificationCause,
  type NotificationClosedHow,
} from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { parseSlug } from '@/lib/members/input'
import { visibleTo, type Actor } from '@/lib/projects/data'
import { canAnswerQuestion, canWithdrawQuestion, type ThreadPerson } from '@/lib/threads/data'
import { parseUuid } from '@/lib/uuid'
import { OPEN_COUNT_CAP, inboxLimit } from './limits'
import { viaRoleVisible } from './visibility'

// Reading a member's inbox and dismissing an item (specs/features/threads.md, "Notifications"). Same conventions as lib/threads/data.ts:
// pure functions that take the database handle and the acting user, never read the session, and enforce the rules themselves.
// A reader here writes nothing, takes no lock and uses the plain `Db`. `notify.ts` (not imported here) writes the rows.

export const NOTIFICATION_DISMISS = 'notification.dismiss'

type EntryKind = typeof cardEntries.$inferSelect.kind

/**
 * The open items a member sees in one project: open, not on an archived card, and, when they came through a role, the member
 * still holds that role and it is not archived (`viaRoleVisible`, shared with `notify`, which closes the open tag items this rule
 * hides before a new tag of the same member and card). The ONE predicate of the inbox: `listInbox`, `countInbox`, and later the
 * owner's page and the wake count use it, so the list and every count agree. The query must join `cards` (an item on an archived
 * card is hidden, not closed: it comes back on restore).
 */
export function openInboxWhere(userId: string, projectId: string): SQL {
  return and(openInboxRows(userId, projectId), isNull(cards.archivedAt))!
}

/**
 * The part of `openInboxWhere` that is about the notification row alone: the member's, in the project, open, and visible through
 * its role. `openInboxWhere` adds the card (not archived). `listInbox` puts that last condition inside the lateral lookup of the
 * item's card, so the page reads the notifications in the order of their index and looks each card and entry up by key.
 */
function openInboxRows(userId: string, projectId: string): SQL {
  return and(eq(notifications.userId, userId), eq(notifications.projectId, projectId), isNull(notifications.closedAt), viaRoleVisible())!
}

/** The roles the member holds in the project now, archived roles left out. One statement. */
async function heldRoleIds(db: Db, userId: string, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ id: projectMemberRoles.roleId })
    .from(projectMemberRoles)
    .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
    .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .where(
      and(
        eq(projectMemberRoles.projectId, projectId),
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, userId),
        eq(projectRoles.projectId, projectId),
        isNull(projectRoles.archivedAt),
      ),
    )
  return rows.map((r) => r.id)
}

/**
 * How many open items the member has in the project, counted up to `OPEN_COUNT_CAP` (1,000): `capped` says there are more. The
 * same predicate as the list (`openInboxWhere`). One statement, bounded: it reads at most `cap + 1` open rows, however many the
 * member has, so a read never costs more than that.
 */
export async function countInbox(
  db: Db,
  userId: string,
  projectId: string,
  cap: number = OPEN_COUNT_CAP,
): Promise<{ count: number; capped: boolean }> {
  const bounded = db
    .select({ one: sql<number>`1`.as('one') })
    .from(notifications)
    .innerJoin(cards, and(eq(cards.projectId, notifications.projectId), eq(cards.id, notifications.cardId)))
    .where(openInboxWhere(userId, projectId))
    .limit(cap + 1)
    .as('bounded')
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(bounded)
  const n = row?.n ?? 0
  return { count: Math.min(n, cap), capped: n > cap }
}

export type InboxCursor = { at: string /* created_at, ISO with microseconds, UTC */; card: number; entry: number }
export type InboxItem = {
  cause: NotificationCause
  card: { number: number; title: string; stage: { key: string; name: string } }
  entry: { number: number; kind: EntryKind; at: Date; author: ThreadPerson; blocking: boolean }
  via: { key: string; name: string } | null
  at: Date
  cursor: InboxCursor
  /** Only for a `question` item: what this member can do about it now (the data layer's rules). Else null. */
  youCan: { answer: boolean; withdraw: boolean } | null
  /** Who withdrew the entry, for a `withdrawn` item (decision 49); null for the other causes. */
  withdrawnBy: ThreadPerson | null
}

const NOT_FOUND = { ok: false, reason: 'not-found' } as const

/**
 * The member's open items in project `slug`, oldest first ((created_at, card number, entry number)), after `after` when given, at
 * most `limit` (1 to 100), with `hasMore`, and the count of all open items under the same predicate. Read with the member's
 * access: an unknown, archived or invisible project, or a disabled member, is `not-found`. Plain `Db`, no lock, writes nothing.
 * Four statements: access, the member's held roles, the page (limit + 1 rows), the count.
 */
export async function listInbox(
  db: Db,
  actor: Actor,
  slug: string,
  o: { after?: InboxCursor; limit: number },
): Promise<
  { ok: true; value: { items: InboxItem[]; hasMore: boolean; openCount: number; openCountCapped: boolean } } | { ok: false; reason: 'not-found' }
> {
  // Access: the same visibility rule as every read (`visibleTo`), in one statement that also gives the rights the hints need.
  const parsedSlug = parseSlug(slug)
  if (parsedSlug === null || !parseUuid(actor.id)) return NOT_FOUND
  const rule = visibleTo(db, actor.id)
  const [project] = await db
    .select({ id: projects.id, isOwner: users.isOwner, kind: users.kind })
    .from(projects)
    .innerJoin(users, rule.join)
    .where(and(eq(projects.slug, parsedSlug), rule.where))
    .limit(1)
  if (!project) return NOT_FOUND
  const limit = inboxLimit(o.limit)
  const held = await heldRoleIds(db, actor.id, project.id)
  const me = { kind: project.kind }

  const author = alias(users, 'author')
  const via = alias(projectRoles, 'via_role')
  const addressed = alias(projectRoles, 'addressed_role')
  // Who closed the entry: for a `withdrawn` item, the one who withdrew it (`card_entries.closed_by_user_id`, set by the closing).
  // Joined inside the entry lookup below, by primary key, so the lateral `limit 1` and the plan do not change.
  const closer = alias(users, 'closer')
  // The item's card and its entry are looked up by key from each notification (a lateral subquery with `limit 1` cannot be
  // flattened into the join, so the plan always starts from the member's open notifications, in the order of
  // `notifications_user_open_idx`, and stops when the page is full). As plain joins, the planner could start from the project's
  // cards and entries instead and read every one of them: 100,000 entries for a page of 50 (task A8d, `explain` in the PR).
  // An archived card hides its items, so that condition is the lookup's: a notification of an archived card finds no card.
  const card = db
    .select({ number: cards.number, title: cards.title, stageKey: projectStages.key, stageName: projectStages.name })
    .from(cards)
    .innerJoin(projectStages, eq(projectStages.id, cards.stageId))
    .where(and(eq(cards.projectId, notifications.projectId), eq(cards.id, notifications.cardId), isNull(cards.archivedAt)))
    .limit(1)
    .as('card')
  const entry = db
    .select({
      number: cardEntries.number,
      kind: cardEntries.kind,
      createdAt: cardEntries.createdAt,
      blocking: cardEntries.blocking,
      authorUserId: cardEntries.authorUserId,
      addressedUserId: cardEntries.addressedUserId,
      addressedRoleId: cardEntries.addressedRoleId,
      addressedRoleKey: addressed.key,
      authorId: author.id,
      authorHandle: author.handle,
      authorName: author.displayName,
      authorKind: sql<'human' | 'agent'>`${author.kind}`.as('author_kind'),
      closerId: sql<string | null>`${closer.id}`.as('closer_id'),
      closerHandle: sql<string | null>`${closer.handle}`.as('closer_handle'),
      closerName: sql<string | null>`${closer.displayName}`.as('closer_name'),
      closerKind: sql<'human' | 'agent' | null>`${closer.kind}`.as('closer_kind'),
    })
    .from(cardEntries)
    .innerJoin(author, eq(author.id, cardEntries.authorUserId))
    .leftJoin(closer, eq(closer.id, cardEntries.closedByUserId))
    .leftJoin(addressed, and(eq(addressed.projectId, cardEntries.projectId), eq(addressed.id, cardEntries.addressedRoleId)))
    .where(and(eq(cardEntries.cardId, notifications.cardId), eq(cardEntries.id, notifications.entryId)))
    .limit(1)
    .as('entry')
  // The row comparison is the rule; `created_at >= cursor time` is redundant beside it and lets the index range on created_at be used.
  const after = o.after
    ? and(
        sql`${notifications.createdAt} >= ${o.after.at}::timestamptz`,
        sql`(${notifications.createdAt}, ${card.number}, ${entry.number}) > (${o.after.at}::timestamptz, ${o.after.card}::integer, ${o.after.entry}::integer)`,
      )
    : undefined
  const rows = await db
    .select({
      cause: notifications.cause,
      at: notifications.createdAt,
      atText: sql<string>`to_char(${notifications.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      cardNumber: card.number,
      cardTitle: card.title,
      stageKey: card.stageKey,
      stageName: card.stageName,
      entryNumber: entry.number,
      entryKind: entry.kind,
      entryAt: entry.createdAt,
      blocking: entry.blocking,
      authorUserId: entry.authorUserId,
      addressedUserId: entry.addressedUserId,
      addressedRoleId: entry.addressedRoleId,
      addressedRoleKey: entry.addressedRoleKey,
      authorId: entry.authorId,
      authorHandle: entry.authorHandle,
      authorName: entry.authorName,
      authorKind: entry.authorKind,
      closerId: entry.closerId,
      closerHandle: entry.closerHandle,
      closerName: entry.closerName,
      closerKind: entry.closerKind,
      viaKey: via.key,
      viaName: via.name,
    })
    .from(notifications)
    .innerJoinLateral(card, sql`true`)
    .innerJoinLateral(entry, sql`true`)
    .leftJoin(via, and(eq(via.projectId, notifications.projectId), eq(via.id, notifications.viaRoleId)))
    .where(and(openInboxRows(actor.id, project.id), after))
    .orderBy(asc(notifications.createdAt), asc(card.number), asc(entry.number))
    .limit(limit + 1)
  const total = await countInbox(db, actor.id, project.id)

  const items: InboxItem[] = rows.slice(0, limit).map((r) => ({
    cause: r.cause,
    card: { number: r.cardNumber, title: r.cardTitle, stage: { key: r.stageKey, name: r.stageName } },
    entry: {
      number: r.entryNumber,
      kind: r.entryKind,
      at: r.entryAt,
      author: { id: r.authorId, displayName: r.authorName, handle: r.authorHandle, kind: r.authorKind },
      blocking: r.blocking,
    },
    via: r.viaKey !== null && r.viaName !== null ? { key: r.viaKey, name: r.viaName } : null,
    at: r.at,
    cursor: { at: r.atText, card: r.cardNumber, entry: r.entryNumber },
    youCan:
      r.cause === 'question'
        ? {
            answer: canAnswerQuestion(
              { id: actor.id, isOwner: project.isOwner, kind: me.kind },
              { addressedUserId: r.addressedUserId, addressedRoleId: r.addressedRoleId },
              r.addressedRoleId !== null && held.includes(r.addressedRoleId),
              r.addressedRoleKey,
            ),
            withdraw: canWithdrawQuestion({ id: actor.id, isOwner: project.isOwner }, { authorUserId: r.authorUserId }),
          }
        : null,
    withdrawnBy:
      r.cause === 'withdrawn' && r.closerId !== null && r.closerHandle !== null && r.closerName !== null && r.closerKind !== null
        ? { id: r.closerId, displayName: r.closerName, handle: r.closerHandle, kind: r.closerKind }
        : null,
  }))
  return { ok: true, value: { items, hasMore: rows.length > limit, openCount: total.count, openCountCapped: total.capped } }
}

/**
 * Dismisses the member's own item about entry `entryNumber` of card `cardNumber`. One transaction: project lock and access
 * (`openProject` with lock), the card by number in this project, the entry by number in the card, the member's row by (user,
 * entry). No such row (another member's, another project's card, an unknown card or entry, a malformed number): `not-found`.
 * Also `not-found`: an item hidden from the inbox (its card is archived, or it came through a role the member lost or that is
 * archived), so that every miss answers alike. Already closed: `changed: false` with how it closed, nothing written. Open:
 * `closed_how = 'dismissed'`, audit `notification.dismiss`. Any cause may be dismissed; dismissing a question item does not
 * close the question.
 */
export async function dismissNotification(
  db: Db,
  actor: Actor,
  slug: string,
  cardNumber: unknown,
  entryNumber: unknown,
): Promise<
  | { ok: true; value: { card: number; entry: number; changed: boolean; closedHow: NotificationClosedHow } }
  | { ok: false; reason: 'not-found' | 'forbidden' }
> {
  const parsedSlug = parseSlug(slug)
  const card = parseNumber(cardNumber)
  const entry = parseNumber(entryNumber)
  if (parsedSlug === null || card === null || entry === null) return NOT_FOUND
  return db.transaction(async (tx) => {
    const open = await openProject(tx, actor.id, parsedSlug, true)
    if (!open.ok) return open
    const [row] = await tx
      .select({ id: notifications.id, cause: notifications.cause, closedAt: notifications.closedAt, closedHow: notifications.closedHow })
      .from(notifications)
      .innerJoin(cards, and(eq(cards.projectId, notifications.projectId), eq(cards.id, notifications.cardId)))
      .innerJoin(cardEntries, and(eq(cardEntries.cardId, notifications.cardId), eq(cardEntries.id, notifications.entryId)))
      .where(
        and(
          eq(notifications.userId, actor.id),
          eq(notifications.projectId, open.projectId),
          eq(cards.number, card),
          eq(cardEntries.number, entry),
          // An item the member cannot see in the inbox (its card is archived, or it came through a role the member lost or that
          // is archived) is not theirs to dismiss: the same `not-found` as an item that does not exist. Closed items stay
          // reachable (`changed: false`), as long as they would otherwise be visible.
          isNull(cards.archivedAt),
          viaRoleVisible(),
        ),
      )
      .limit(1)
    if (!row) return NOT_FOUND
    if (row.closedAt !== null) return { ok: true as const, value: { card, entry, changed: false, closedHow: row.closedHow! } }
    const closed = await tx
      .update(notifications)
      .set({ closedAt: sql`now()`, closedHow: 'dismissed' })
      .where(and(eq(notifications.id, row.id), isNull(notifications.closedAt)))
      .returning({ id: notifications.id })
    if (closed.length === 0) return NOT_FOUND
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: NOTIFICATION_DISMISS,
      targetType: 'notification',
      targetId: row.id,
      projectId: open.projectId,
      details: { card, entry, cause: row.cause },
    })
    return { ok: true as const, value: { card, entry, changed: true, closedHow: 'dismissed' as const } }
  })
}
