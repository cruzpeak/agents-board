import 'server-only'
import { and, eq, inArray, isNull, not, sql } from 'drizzle-orm'
import {
  notifications,
  projectMemberRoles,
  projectMembers,
  projectRoles,
  users,
  type NotificationCause,
} from '@/lib/db/schema'
import type { Tx } from '@/lib/db/types'
import { APPROVER_KEY } from '@/lib/members/data'
import { viaRoleVisible } from './visibility'

// The writers of notifications (specs/features/threads.md, "Notifications"). Every function takes a transaction handle: a notification is
// written, and closed, in the transaction of the change that caused it, after that transaction took the project lock
// (`openProject`, `inCard`, `lockForWrite`). A `notifications` row of project P is inserted, updated or deleted only by a
// transaction that already holds P's row `for no key update`; none of these functions locks anything itself.
//
// No audit row for any of them: the cause's own audit row (`card.move`, `thread.question`, `thread.answer`, `thread.withdraw`,
// `thread.pick`, `thread.remove`, ...) records the change, as it does for entries and tags, which have none of their own.
// Only `dismissNotification` (./data.ts) writes one, because a dismiss is the member's own act.
//
// This file imports nothing of lib/cards/data, lib/threads/data or ./data (a test checks): the card and thread writers import it.

/**
 * Policy switches, each in one place (the owner's settled answers, `docs/product/decisions.md`, decisions 46 to 49; specs/features/threads.md "Notifications").
 * Decision 48: creating a card is a handoff into the first stage, so the holders of that stage's acting role get an item. Set to false
 * and a creation notifies nobody; later moves still do. The creation is still told apart from a move by its `kind`.
 */
export const NOTIFY_ON_CREATE = true
/**
 * Decision 49, the owner's open question Q1 (pending): removing the text of an open question or Decision withdraws it in the same
 * update. False: the asker gets no `withdrawn` item for that (the entry's text is gone, and the rule is that no item points at an
 * entry whose text was removed). True: it does, and the item survives (it is written after the entry's items are closed), showing
 * only that the entry was withdrawn and by whom, never the text. A withdrawal by `withdrawQuestion` or `withdrawDecision` always tells.
 */
export const NOTIFY_WITHDRAWN_ON_TEXT_REMOVAL = false

export type NotifyTarget =
  | { cause: NotificationCause; userId: string } // addressed, tagged by handle, or the asker
  | { cause: NotificationCause; roleId: string } // every enabled holder of the role (people only for the Approver role)

/** One way a member was reached, resolved against the project: the input of `mergeTargets`. */
export type Reach = {
  cause: NotificationCause
  userId: string
  kind: 'human' | 'agent'
  /** The role it came through; null when the member was addressed, tagged or asked by name. */
  via: { id: string; key: string; position: number } | null
}

export type Row = { userId: string; cause: NotificationCause; viaRoleId: string | null }

/** Higher wins when one member is reached for one entry in several ways (specs/features/threads.md). */
const RANK: Record<NotificationCause, number> = { withdrawn: 6, question: 5, handoff: 4, answer: 3, decision_picked: 2, tag: 1 }

/** True when `a` should be kept over `b`: the higher cause; then a path by name over a path through a role; then the lower position, then key. */
function better(a: Reach, b: Reach): boolean {
  if (RANK[a.cause] !== RANK[b.cause]) return RANK[a.cause] > RANK[b.cause]
  if ((a.via === null) !== (b.via === null)) return a.via === null
  if (a.via && b.via) {
    if (a.via.position !== b.via.position) return a.via.position < b.via.position
    return a.via.key < b.via.key
  }
  return false
}

/**
 * Pure. Turns the reaches of one entry into the rows to write: drops the actor (the author of the cause never hears of it), drops
 * an agent reached through the Approver role (an agent never approves, picks or answers for it: the rule recognises the role by its
 * key, never its name; an agent reached by handle or through another role is kept), and keeps ONE row per member, the best reach.
 * The order of the result follows the first appearance of each member in `reaches`.
 */
export function mergeTargets(reaches: readonly Reach[], actorId: string): Row[] {
  const best = new Map<string, Reach>()
  const named = new Set<string>()
  for (const r of reaches) {
    if (r.userId === actorId) continue
    if (r.kind === 'agent' && r.via?.key === APPROVER_KEY) continue
    if (r.via === null) named.add(r.userId)
    const kept = best.get(r.userId)
    if (!kept || better(r, kept)) best.set(r.userId, r)
  }
  // A member reached by name AND through a role for the same entry is stored by name: the row then never hides when the role is
  // lost. A handoff always has a role (`notifications_handoff_via_check`), and is never reached by name, so it keeps its role.
  return [...best.values()].map((r) => ({
    userId: r.userId,
    cause: r.cause,
    viaRoleId: r.cause !== 'handoff' && named.has(r.userId) ? null : (r.via?.id ?? null),
  }))
}

/**
 * Writes the notifications of one entry, in the transaction that wrote it. The caller holds the project lock. Resolves the targets
 * to enabled members of the project (two statements at most: one for users, one for role holders), drops the actor, drops agents
 * reached only through the Approver role, merges several reasons per user into one row, and inserts them in ONE statement with
 * `on conflict do nothing` (a row that would break the open-tag or open-handoff index is skipped, nothing else fails). Returns the
 * user ids of the rows actually inserted. Takes no lock of its own (the insert takes key-share locks on the referenced rows through
 * the foreign keys, never on a `users` row).
 */
export async function notify(
  tx: Tx,
  n: { projectId: string; cardId: string; entryId: string; actorId: string; targets: NotifyTarget[] },
): Promise<{ userIds: string[] }> {
  const userTargets = n.targets.filter((t): t is { cause: NotificationCause; userId: string } => 'userId' in t)
  const roleTargets = n.targets.filter((t): t is { cause: NotificationCause; roleId: string } => 'roleId' in t)
  const reaches: Reach[] = []

  if (userTargets.length > 0) {
    const found = await tx
      .select({ id: users.id, kind: users.kind })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(
        and(
          eq(projectMembers.projectId, n.projectId),
          inArray(users.id, [...new Set(userTargets.map((t) => t.userId))]),
          isNull(users.disabledAt),
        ),
      )
    for (const t of userTargets) {
      const u = found.find((f) => f.id === t.userId)
      if (u) reaches.push({ cause: t.cause, userId: u.id, kind: u.kind, via: null })
    }
  }

  if (roleTargets.length > 0) {
    const holders = await tx
      .select({
        roleId: projectMemberRoles.roleId,
        key: projectRoles.key,
        position: projectRoles.position,
        userId: users.id,
        kind: users.kind,
      })
      .from(projectMemberRoles)
      .innerJoin(
        projectMembers,
        and(eq(projectMembers.id, projectMemberRoles.memberId), eq(projectMembers.projectId, n.projectId)),
      )
      .innerJoin(users, and(eq(users.id, projectMembers.userId), isNull(users.disabledAt)))
      .innerJoin(
        projectRoles,
        and(eq(projectRoles.id, projectMemberRoles.roleId), eq(projectRoles.projectId, n.projectId), isNull(projectRoles.archivedAt)),
      )
      .where(
        and(
          eq(projectMemberRoles.projectId, n.projectId),
          inArray(projectMemberRoles.roleId, [...new Set(roleTargets.map((t) => t.roleId))]),
        ),
      )
    for (const t of roleTargets) {
      for (const h of holders) {
        if (h.roleId === t.roleId) {
          reaches.push({ cause: t.cause, userId: h.userId, kind: h.kind, via: { id: h.roleId, key: h.key, position: h.position } })
        }
      }
    }
  }

  const rows = mergeTargets(reaches, n.actorId)
  if (rows.length === 0) return { userIds: [] }
  // An open tag item that reached its member through a role the member lost, or an archived one, is hidden but still holds the
  // member's one tag slot of the card (`notifications_open_tag_key`): a new tag, even by handle, would be skipped. Close it as
  // obsolete first (the inverse of the inbox's visibility rule, shared). A hidden item whose role is still held is not touched.
  // A handoff cannot be swallowed the same way: `recordStageChange` closes every open handoff item of the card before it notifies.
  const taggedIds = rows.filter((r) => r.cause === 'tag').map((r) => r.userId)
  if (taggedIds.length > 0) {
    await tx
      .update(notifications)
      .set({ closedAt: sql`now()`, closedHow: 'obsolete' })
      .where(
        and(
          eq(notifications.projectId, n.projectId),
          eq(notifications.cardId, n.cardId),
          eq(notifications.cause, 'tag'),
          isNull(notifications.closedAt),
          inArray(notifications.userId, taggedIds),
          not(viaRoleVisible()),
        ),
      )
  }
  const inserted = await tx
    .insert(notifications)
    .values(rows.map((r) => ({ projectId: n.projectId, cardId: n.cardId, entryId: n.entryId, userId: r.userId, cause: r.cause, viaRoleId: r.viaRoleId })))
    .onConflictDoNothing()
    .returning({ userId: notifications.userId })
  return { userIds: inserted.map((r) => r.userId) }
}

/**
 * Closes the open `question` items of a question entry. Answered: `acted` for `actingUserId` (who answered), `obsolete` for the
 * rest. Withdrawn (or its text removed): `obsolete` for everyone. Other causes on the same entry (a tag) stay open.
 */
export async function closeQuestionItems(
  tx: Tx,
  q: { cardId: string; entryId: string; how: 'answered' | 'withdrawn'; actingUserId: string },
): Promise<void> {
  const closedHow =
    q.how === 'answered'
      ? sql`case when ${notifications.userId} = ${q.actingUserId} then 'acted' else 'obsolete' end`
      : sql`'obsolete'`
  await tx
    .update(notifications)
    .set({ closedAt: sql`now()`, closedHow })
    .where(
      and(
        eq(notifications.cardId, q.cardId),
        eq(notifications.entryId, q.entryId),
        eq(notifications.cause, 'question'),
        isNull(notifications.closedAt),
      ),
    )
}

/** Closes every open `handoff` item of the card: `acted` for the member who changed the stage, `obsolete` for the others. */
export async function closeHandoffItems(tx: Tx, c: { projectId: string; cardId: string; actingUserId: string }): Promise<void> {
  await tx
    .update(notifications)
    .set({
      closedAt: sql`now()`,
      closedHow: sql`case when ${notifications.userId} = ${c.actingUserId} then 'acted' else 'obsolete' end`,
    })
    .where(
      and(
        eq(notifications.projectId, c.projectId),
        eq(notifications.cardId, c.cardId),
        eq(notifications.cause, 'handoff'),
        isNull(notifications.closedAt),
      ),
    )
}

/** Closes every open item of an entry whose text was removed: `obsolete`. */
export async function closeEntryItems(tx: Tx, e: { cardId: string; entryId: string }): Promise<void> {
  await tx
    .update(notifications)
    .set({ closedAt: sql`now()`, closedHow: 'obsolete' })
    .where(and(eq(notifications.cardId, e.cardId), eq(notifications.entryId, e.entryId), isNull(notifications.closedAt)))
}
