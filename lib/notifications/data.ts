import 'server-only'
import { createHash } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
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
import { isInboxPageCursor, type InboxPageCursor } from './inbox-cursor'
import { INBOX_PAGE_DEFAULT, OPEN_COUNT_CAP, inboxLimit } from './limits'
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
  return and(openInboxCore(userId), eq(notifications.projectId, projectId))!
}

/**
 * The part of `openInboxWhere` that is about the notification row alone: the member's, in the project, open, and visible through
 * its role. `listInbox` puts the archived-card condition inside the lateral lookup of the item's card (task A8d), so the page reads
 * the notifications in the order of their index and looks each card and entry up by key. Built on the same core as every other
 * inbox query: there is one text of the rule.
 */
function openInboxRows(userId: string, projectId: string): SQL {
  return and(openInboxCoreRows(userId), eq(notifications.projectId, projectId))!
}

/**
 * The core of the ONE inbox rule, without a project: the member's, open, not on an archived card, and by name or through a role the
 * member still holds (`viaRoleVisible`). The query must join `cards`. The cross-project reads (`listInboxAll`, `countInboxAll`) add
 * the project visibility rule (`visibleTo`, joined on `projects`), which is access, not a second inbox rule. No other file builds an
 * inbox predicate (`tests/notifications-imports.test.ts`).
 */
export function openInboxCore(userId: string): SQL {
  return and(openInboxCoreRows(userId), isNull(cards.archivedAt))!
}

/**
 * The part of `openInboxCore` that is about the notification row alone: the member's, open, and visible through its role. A query
 * that looks the item's card up by key (`listInboxAll`, which puts the archived-card condition inside that lookup) uses this and
 * names the card condition itself; every other query uses `openInboxCore`.
 */
function openInboxCoreRows(userId: string): SQL {
  return and(eq(notifications.userId, userId), isNull(notifications.closedAt), viaRoleVisible())!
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

// ---------------------------------------------------------------- the owner's inbox page (task A9)

export type { InboxPageCursor } from './inbox-cursor'

export type OwnerInboxItem = InboxItem & {
  project: { slug: string; name: string }
  /** The question's addressee, for "Only <addressee> can answer it"; null for every other cause. */
  addressee: { kind: 'user'; user: ThreadPerson } | { kind: 'role'; role: { key: string; name: string } } | null
  /** Where this item sits in the page's order: the `before` of the next page. */
  pageCursor: InboxPageCursor
}

const EMPTY_PAGE = { items: [] as OwnerInboxItem[], hasMore: false, openCount: 0, openCountCapped: false }

/** The roles the member holds now (archived roles left out) in any of the projects, as role ids. One statement. */
async function heldRoleIdsIn(db: Db, userId: string, projectIds: string[]): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set()
  const rows = await db
    .select({ id: projectMemberRoles.roleId })
    .from(projectMemberRoles)
    .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
    .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .where(
      and(
        inArray(projectMemberRoles.projectId, projectIds),
        eq(projectMembers.projectId, projectMemberRoles.projectId),
        eq(projectMembers.userId, userId),
        eq(projectRoles.projectId, projectMemberRoles.projectId),
        isNull(projectRoles.archivedAt),
      ),
    )
  return new Set(rows.map((r) => r.id))
}

/**
 * The actor's open items in every project they can see, newest first ((created_at, id) descending), before `before` when given,
 * at most `limit` (1 to 100), with `hasMore` and the count of all of them up to `OPEN_COUNT_CAP` with `capped`. The rule is
 * `openInboxCore` (the same text as `listInbox` and `countInbox`) plus the project visibility rule (`visibleTo`: not archived, the
 * owner or a member, the actor enabled). Plain `Db`, no lock, writes nothing. Four statements: the page (limit + 1 rows), the held
 * roles in the projects of the page (for `youCan`), the count. A disabled or unknown actor gets an empty page and 0. A `before`
 * that is not exactly a cursor `inbox-cursor.ts` made is ignored (the newest page).
 */
export async function listInboxAll(
  db: Db,
  actor: Actor,
  o: { before?: InboxPageCursor; limit: number },
): Promise<{ items: OwnerInboxItem[]; hasMore: boolean; openCount: number; openCountCapped: boolean }> {
  if (!parseUuid(actor.id)) return EMPTY_PAGE
  const limit = inboxLimit(o.limit)
  const rows = await inboxPageQuery(db, actor, o)
  return shapePage(db, actor, rows, limit)
}

/**
 * The statement of the page: the actor's visible open items, newest first, `limit + 1` rows. **How it is read:** the index
 * `notifications_user_open_recent_idx (user_id, created_at desc, id desc) where closed_at is null` gives the actor's open rows already
 * in the order of the page, so the plan is an index scan (a range after `before`) under a Limit with no Sort over all the rows; each
 * row found is then looked up by key for its card and entry and tested against the visibility rules (project, archived card, role),
 * and the scan stops once 51 rows pass. Rows that are hidden (archived card, lost or archived role) are still walked on the way: the
 * cost is the page plus the hidden rows in front of it. Exported so a test can ask the database for the plan.
 */
export function inboxPageQuery(db: Db, actor: Actor, o: { before?: InboxPageCursor; limit: number }) {
  const rule = visibleTo(db, actor.id)
  const limit = inboxLimit(o.limit)
  const before = o.before && isInboxPageCursor(o.before) ? o.before : undefined
  const author = alias(users, 'author')
  const via = alias(projectRoles, 'via_role')
  const addressed = alias(projectRoles, 'addressed_role')
  const addressedUser = alias(users, 'addressed_user')
  const closer = alias(users, 'closer')
  // The item's card and its entry are looked up by key from each notification (a lateral subquery with `limit 1` cannot be flattened
  // into the join, so the plan walks the actor's open notifications in the order of `notifications_user_open_recent_idx` and stops
  // once the page is full: no Sort over all of them, since that index already has them newest first). As plain joins the
  // planner could start from the entries instead and read every entry of every card an item points at: on the shared local database
  // 5,000 items cost 0.4 s that way, and 12 ms through these lookups (the same shape `listInbox` uses, task A8d). An archived card
  // hides its items (`openInboxCore`'s condition on `cards.archived_at`): here it is the lookup's, so an item of an archived card
  // finds no card and is not listed.
  const card = db
    .select({ number: cards.number, title: cards.title, stageKey: projectStages.key, stageName: projectStages.name, version: cards.version, stageUpdatedAt: projectStages.updatedAt })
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
      addressedRoleName: addressed.name,
      addressedUserName: sql<string | null>`${addressedUser.displayName}`.as('addressed_user_name'),
      addressedUserHandle: sql<string | null>`${addressedUser.handle}`.as('addressed_user_handle'),
      addressedUserKind: sql<'human' | 'agent' | null>`${addressedUser.kind}`.as('addressed_user_kind'),
      authorId: author.id,
      authorHandle: author.handle,
      authorName: author.displayName,
      authorKind: sql<'human' | 'agent'>`${author.kind}`.as('author_kind'),
      closerId: sql<string | null>`${closer.id}`.as('closer_id'),
      closerHandle: sql<string | null>`${closer.handle}`.as('closer_handle'),
      closerName: sql<string | null>`${closer.displayName}`.as('closer_name'),
      closerKind: sql<'human' | 'agent' | null>`${closer.kind}`.as('closer_kind'),
      // For the stamp only (`inboxStamp`): the entry's state and the times the people it names last changed. Never a name.
      stampText: sql<string>`(${cardEntries.closedAt} is not null)::text || ':' || (${cardEntries.removedAt} is not null)::text || ':' || extract(epoch from ${author.updatedAt})::text || ':' || coalesce(extract(epoch from ${closer.updatedAt})::text, '') || ':' || coalesce(extract(epoch from ${addressedUser.updatedAt})::text, '') || ':' || coalesce(extract(epoch from ${addressed.updatedAt})::text, '')`.as('stamp_text'),
    })
    .from(cardEntries)
    .innerJoin(author, eq(author.id, cardEntries.authorUserId))
    .leftJoin(closer, eq(closer.id, cardEntries.closedByUserId))
    .leftJoin(addressed, and(eq(addressed.projectId, cardEntries.projectId), eq(addressed.id, cardEntries.addressedRoleId)))
    .leftJoin(addressedUser, eq(addressedUser.id, cardEntries.addressedUserId))
    .where(and(eq(cardEntries.cardId, notifications.cardId), eq(cardEntries.id, notifications.entryId)))
    .limit(1)
    .as('entry')
  // The row comparison is the rule; `created_at <= cursor time` is redundant beside it and lets an index range on created_at be used.
  const older = before
    ? and(
        sql`${notifications.createdAt} <= ${before.at}::timestamptz`,
        sql`(${notifications.createdAt}, ${notifications.id}) < (${before.at}::timestamptz, ${before.id}::uuid)`,
      )
    : undefined
  return db
    .select({
      notificationId: notifications.id,
      cause: notifications.cause,
      at: notifications.createdAt,
      atText: sql<string>`to_char(${notifications.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      projectId: projects.id,
      projectSlug: projects.slug,
      projectName: projects.name,
      actorIsOwner: users.isOwner,
      actorKind: users.kind,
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
      addressedRoleName: entry.addressedRoleName,
      addressedUserName: entry.addressedUserName,
      addressedUserHandle: entry.addressedUserHandle,
      addressedUserKind: entry.addressedUserKind,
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
      // For the stamp only (`inboxStamp`): ids, the card's version, states and times, and the md5 of the project's name (the page shows
      // it; card creation moves `projects.updated_at`, which the page does not show). Never a name or a text itself.
      stampText: sql<string>`${notifications.id}::text || ':' || ${notifications.cause} || ':' || ${card.version}::text || ':' || extract(epoch from ${card.stageUpdatedAt})::text || ':' || ${entry.stampText} || ':' || md5(${projects.name}) || ':' || coalesce(extract(epoch from ${via.updatedAt})::text, '')`.as('stamp_text'),
    })
    .from(notifications)
    .innerJoin(projects, eq(projects.id, notifications.projectId))
    .innerJoin(users, rule.join)
    .innerJoinLateral(card, sql`true`)
    .innerJoinLateral(entry, sql`true`)
    .leftJoin(via, and(eq(via.projectId, notifications.projectId), eq(via.id, notifications.viaRoleId)))
    .where(and(openInboxCoreRows(actor.id), rule.where, older))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(limit + 1)
}

/**
 * The inbox page's stamp, newest page only (task A9b; no cursor argument: an older page is never stamped): one md5 over the rows of
 * `inboxPageQuery(db, actor, { limit: INBOX_PAGE_DEFAULT })` (the page's own statement as a subquery, so the same plan and the same
 * visibility rules; 51 rows at most): per row the notification id and cause, the card's version (title and stage), the entry's
 * closed and removed state, and the `updated_at` of the author, the closer, the addressee, the addressed role and the
 * role the item came through, the stage's `updated_at` and the md5 of the project's name; plus the ids of the roles the actor holds (what the Answer button depends on). Only ids, states and
 * times enter the hash: no name, no text. The header's count travels beside it in `forYou`. Cost: the page's own: the first 51
 * visible open items plus every hidden item in front of them (`notifications_user_open_recent_idx`).
 *
 * What an item shows moves the stamp: the card's title and stage (the card's `version`), the stage's name (the stage's `updated_at`),
 * the project's name (its md5: card creation moves `projects.updated_at` and must not redraw this page), the role names and people
 * it names (their `updated_at`). The output carries no name: only the md5 of the whole input. The held roles leave out archived
 * roles and archived projects, as the page's own `heldRoleIdsIn` does.
 */
export async function inboxStamp(db: Db, actor: Actor): Promise<{ stamp: string }> {
  if (!parseUuid(actor.id)) return { stamp: EMPTY_INBOX_STAMP }
  const page = inboxPageQuery(db, actor, { limit: INBOX_PAGE_DEFAULT }).as('page')
  const [row] = await db
    .select({
      stamp: sql<string>`md5(concat_ws('|',
        coalesce(string_agg(${page.stampText}, ',' order by ${page.stampText}), ''),
        (select coalesce(string_agg(mr.role_id::text, ',' order by mr.role_id), '')
          from public.project_member_roles mr
          join public.project_members pm on pm.id = mr.member_id
          join public.users me on me.id = pm.user_id and me.disabled_at is null
          join public.project_roles hr on hr.id = mr.role_id and hr.archived_at is null
          join public.projects hp on hp.id = mr.project_id and hp.archived_at is null
          where pm.user_id = ${actor.id}::uuid)
      ))`,
    })
    .from(page)
  return { stamp: row!.stamp }
}

/** The stamp of an empty page and no roles, `md5('|')`: what a malformed actor id gets without a statement. */
const EMPTY_INBOX_STAMP = createHash('md5').update('|').digest('hex')

async function shapePage(db: Db, actor: Actor, rows: Awaited<ReturnType<typeof inboxPageQuery>>, limit: number) {
  const shown = rows.slice(0, limit)
  const held = await heldRoleIdsIn(db, actor.id, [...new Set(shown.map((r) => r.projectId))])
  const total = await countInboxAll(db, actor)

  const items: OwnerInboxItem[] = shown.map((r) => ({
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
    withdrawnBy:
      r.cause === 'withdrawn' && r.closerId !== null && r.closerHandle !== null && r.closerName !== null && r.closerKind !== null
        ? { id: r.closerId, displayName: r.closerName, handle: r.closerHandle, kind: r.closerKind }
        : null,
    youCan:
      r.cause === 'question'
        ? {
            answer: canAnswerQuestion(
              { id: actor.id, isOwner: r.actorIsOwner, kind: r.actorKind },
              { addressedUserId: r.addressedUserId, addressedRoleId: r.addressedRoleId },
              r.addressedRoleId !== null && held.has(r.addressedRoleId),
              r.addressedRoleKey,
            ),
            withdraw: canWithdrawQuestion({ id: actor.id, isOwner: r.actorIsOwner }, { authorUserId: r.authorUserId }),
          }
        : null,
    project: { slug: r.projectSlug, name: r.projectName },
    addressee:
      r.cause !== 'question'
        ? null
        : r.addressedUserId !== null && r.addressedUserName !== null && r.addressedUserHandle !== null && r.addressedUserKind !== null
          ? { kind: 'user', user: { id: r.addressedUserId, displayName: r.addressedUserName, handle: r.addressedUserHandle, kind: r.addressedUserKind } }
          : r.addressedRoleKey !== null && r.addressedRoleName !== null
            ? { kind: 'role', role: { key: r.addressedRoleKey, name: r.addressedRoleName } }
            : null,
    pageCursor: { at: r.atText, id: r.notificationId },
  }))
  return { items, hasMore: rows.length > limit, openCount: total.count, openCountCapped: total.capped }
}

/**
 * The rows `countInboxAll` counts: the actor's visible open items, **at most `cap + 1` of them** (the bound that keeps a read from
 * costing more than that, however many items there are). Exported so a test can ask the database how many rows it really reads.
 */
export function inboxCountQuery(db: Db, actor: Actor, cap: number) {
  const rule = visibleTo(db, actor.id)
  return db
    .select({ one: sql<number>`1`.as('one') })
    .from(notifications)
    .innerJoin(cards, and(eq(cards.projectId, notifications.projectId), eq(cards.id, notifications.cardId)))
    .innerJoin(projects, eq(projects.id, notifications.projectId))
    .innerJoin(users, rule.join)
    .where(and(openInboxCore(actor.id), rule.where))
    .limit(cap + 1)
}

/**
 * The actor's open items in every project they can see, counted up to `cap` (1,000) with `capped` (the header's number). The same
 * rule as `listInboxAll`; one bounded statement: it reads at most `cap + 1` visible open rows, however many the actor has.
 */
export async function countInboxAll(db: Db, actor: Actor, cap: number = OPEN_COUNT_CAP): Promise<{ count: number; capped: boolean }> {
  if (!parseUuid(actor.id)) return { count: 0, capped: false }
  const bounded = inboxCountQuery(db, actor, cap).as('bounded')
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(bounded)
  const n = row?.n ?? 0
  return { count: Math.min(n, cap), capped: n > cap }
}

/**
 * The actor's own item about entry `entry` of card `card` in project `slug`, whatever its state, or null: used only to check what
 * an address claims after a dismiss (`?dismissed=`). Read with the actor's access (`visibleTo`); an item hidden from the inbox
 * (archived card, lost or archived role) is null, as `dismissNotification` treats it. `closedHow` is null while it is open. One
 * statement, no lock.
 */
export async function inboxItemState(
  db: Db,
  actor: Actor,
  slug: string,
  card: unknown,
  entry: unknown,
): Promise<{ project: { slug: string; name: string }; card: number; entry: number; closedHow: NotificationClosedHow | null } | null> {
  const parsedSlug = parseSlug(slug)
  const cardNumber = parseNumber(card)
  const entryNumber = parseNumber(entry)
  if (parsedSlug === null || cardNumber === null || entryNumber === null || !parseUuid(actor.id)) return null
  const rule = visibleTo(db, actor.id)
  const [row] = await db
    .select({ slug: projects.slug, name: projects.name, closedHow: notifications.closedHow })
    .from(notifications)
    .innerJoin(cards, and(eq(cards.projectId, notifications.projectId), eq(cards.id, notifications.cardId)))
    .innerJoin(cardEntries, and(eq(cardEntries.cardId, notifications.cardId), eq(cardEntries.id, notifications.entryId)))
    .innerJoin(projects, eq(projects.id, notifications.projectId))
    .innerJoin(users, rule.join)
    .where(
      and(
        eq(notifications.userId, actor.id),
        eq(projects.slug, parsedSlug),
        eq(cards.number, cardNumber),
        eq(cardEntries.number, entryNumber),
        rule.where,
        isNull(cards.archivedAt),
        viaRoleVisible(),
      ),
    )
    .limit(1)
  return row ? { project: { slug: row.slug, name: row.name }, card: cardNumber, entry: entryNumber, closedHow: row.closedHow } : null
}
