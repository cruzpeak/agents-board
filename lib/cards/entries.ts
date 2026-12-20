import 'server-only'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { cardEntries, cards, cardStageChanges, projectStages } from '@/lib/db/schema'
import type { Tx } from '@/lib/db/types'
import { closeHandoffItems, notify, NOTIFY_ON_CREATE } from '@/lib/notifications/notify'

// The writers of a card's thread (specs/features/threads.md). Every entry of every kind is numbered by
// `nextEntryNumber` and nothing else, and every function here takes a transaction handle: an entry
// is always written in the transaction of the change that caused it. The caller already holds the
// project row lock (`for no key update`, taken by openProject or by the card counter update), which
// serialises all writes to the cards of one project; `nextEntryNumber` also locks the card row it
// updates, so the numbers of one card are given one at a time even without it.

/**
 * Private on purpose: a number given without an entry written leaves a gap, so `appendEntry` is the only
 * way to get one. Gives the card its next entry number: `cards.last_entry_number + 1`, in one UPDATE that takes the
 * card's row lock and returns the new value. A transaction that rolls back gives the number back
 * (the counter goes with it), so numbers have no gaps. Call it only in the transaction that inserts
 * the entry with that number.
 */
async function nextEntryNumber(tx: Tx, cardId: string): Promise<number> {
  const [row] = await tx
    .update(cards)
    .set({ lastEntryNumber: sql`${cards.lastEntryNumber} + 1` })
    .where(eq(cards.id, cardId))
    .returning({ number: cards.lastEntryNumber })
  if (!row) throw new Error('nextEntryNumber: no such card')
  return row.number
}

type EntryInsert = typeof cardEntries.$inferInsert

/**
 * Inserts one entry with the next number of its card. Returns its id and that number. `number` is never the caller's to
 * give. For a writer that needs the id (an answer closes its question by it); the others use `appendEntry`.
 */
export async function insertEntry(tx: Tx, values: Omit<EntryInsert, 'number'>): Promise<{ id: string; number: number }> {
  const number = await nextEntryNumber(tx, values.cardId)
  const [row] = await tx.insert(cardEntries).values({ ...values, number }).returning({ id: cardEntries.id })
  return { id: row!.id, number }
}

/** Inserts one entry with the next number of its card. Returns that number. `number` is never the caller's to give. */
export async function appendEntry(tx: Tx, values: Omit<EntryInsert, 'number'>): Promise<number> {
  return (await insertEntry(tx, values)).number
}

export type EventType = 'blocked' | 'unblocked' | 'archived' | 'restored' | 'card_changed'

/**
 * Writes one of the app's own entries (an `event`) in the transaction of the change that caused it, authored by
 * the member who acted. `blocked` carries the reason as its body; `card_changed` carries the card's version after the
 * change. Returns the entry's number, for the audit row of the change.
 */
export async function recordEvent(
  tx: Tx,
  e: { projectId: string; cardId: string; actorId: string; type: EventType; body?: string; cardVersion?: number },
): Promise<number> {
  return appendEntry(tx, {
    projectId: e.projectId,
    cardId: e.cardId,
    kind: 'event',
    authorUserId: e.actorId,
    eventType: e.type,
    body: e.body ?? null,
    cardVersion: e.cardVersion ?? null,
  })
}

export type StageChangeKind = 'create' | 'move' | 'approve' | 'send_back' | 'edit_return'

/** The handoff's four texts besides the summary (`note`). Each is plain text or null; an agent's move needs three of them (workflow.ts). */
export type HandoffTexts = { verified?: string | null; notVerified?: string | null; changesMade?: string | null; nextStep?: string | null }

export type StageChange = HandoffTexts & {
  projectId: string
  cardId: string
  /** The member whose action caused the change: the stage change's actor and the entry's author. */
  actorId: string
  /** Null only for `create`. */
  fromStageId: string | null
  toStageId: string
  kind: StageChangeKind
  /** The handoff's summary. */
  note?: string | null
  /** The card's version after the change. */
  cardVersion: number
}

/**
 * Records a stage change: the `card_stage_changes` row (its "from" and "to" role copied now from the
 * acting role of each stage, null where a stage has none) and the handoff entry that shows it, with
 * the card's next number. Returns that number, for the audit row.
 */
export async function recordStageChange(tx: Tx, c: StageChange): Promise<number> {
  const ids = c.fromStageId ? [c.fromStageId, c.toStageId] : [c.toStageId]
  const stages = await tx
    .select({ id: projectStages.id, roleId: projectStages.actingRoleId })
    .from(projectStages)
    .where(and(eq(projectStages.projectId, c.projectId), inArray(projectStages.id, ids)))
  const roleOf = (id: string | null) => stages.find((s) => s.id === id)?.roleId ?? null
  const [change] = await tx
    .insert(cardStageChanges)
    .values({
      cardId: c.cardId,
      projectId: c.projectId,
      fromStageId: c.fromStageId,
      toStageId: c.toStageId,
      fromRoleId: roleOf(c.fromStageId),
      toRoleId: roleOf(c.toStageId),
      actorUserId: c.actorId,
      kind: c.kind,
      note: c.note ?? null,
      verified: c.verified ?? null,
      notVerified: c.notVerified ?? null,
      changesMade: c.changesMade ?? null,
      nextStep: c.nextStep ?? null,
      cardVersion: c.cardVersion,
    })
    .returning({ id: cardStageChanges.id })
  const { id, number } = await insertEntry(tx, {
    projectId: c.projectId,
    cardId: c.cardId,
    kind: 'handoff',
    authorUserId: c.actorId,
    stageChangeId: change!.id,
  })
  // The card left its stage: every open handoff item of the card is over, whoever it was for (specs/features/threads.md, "Notifications").
  // Then the stage it entered tells the holders of its acting role (none for a stage without one; people only for Approver).
  await closeHandoffItems(tx, { projectId: c.projectId, cardId: c.cardId, actingUserId: c.actorId })
  const toRoleId = roleOf(c.toStageId)
  if (toRoleId !== null && (c.kind !== 'create' || NOTIFY_ON_CREATE)) {
    await notify(tx, {
      projectId: c.projectId,
      cardId: c.cardId,
      entryId: id,
      actorId: c.actorId,
      targets: [{ cause: 'handoff', roleId: toRoleId }],
    })
  }
  return number
}
