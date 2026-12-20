import { and, eq, sql as dsql } from 'drizzle-orm'
import * as schema from '@/lib/db/schema'
import { openDecision } from '@/lib/threads/data'
import { O, cardRow, type Tx, type World } from './threads-support'

// Fixtures shared by the Decision tests.

export const OPTIONS = [
  { label: 'Ship it now', tradeOff: 'Fast, but untested on staging' },
  { label: 'Wait a day', tradeOff: 'Safer, delays the release' },
]

export const decisionInput = (over: Record<string, unknown> = {}) => ({ context: 'Which way do we go?', blocking: false, options: OPTIONS, recommended: 2, ...over })

/** Asks a Decision as the owner (or `actor`) and returns its entry number. The deferred shape check is run at once. */
export async function decide(tx: Tx, w: World, number: number, over: Record<string, unknown> = {}, actor: { id: string } = O(w)): Promise<number> {
  const r = await openDecision(tx, actor, w.slug, number, decisionInput(over))
  if (!r.ok) throw new Error(`could not open a Decision: ${JSON.stringify(r)}`)
  // Check the shape now (it is deferred to commit, which a rolled-back test never reaches), then defer again for the next Decision.
  await tx.execute(dsql`set constraints all immediate`)
  await tx.execute(dsql`set constraints all deferred`)
  return r.value.entry
}

export async function entryRow(tx: Tx, w: World, entry: number, card = w.card) {
  const c = await cardRow(tx, w, card)
  const [e] = await tx
    .select()
    .from(schema.cardEntries)
    .where(and(eq(schema.cardEntries.cardId, c.id), eq(schema.cardEntries.number, entry)))
  return e!
}

export async function optionsOf(tx: Tx, entryId: string) {
  return tx.select().from(schema.cardDecisionOptions).where(eq(schema.cardDecisionOptions.entryId, entryId)).orderBy(schema.cardDecisionOptions.position)
}

/** Takes the Approver role away from a member (the project's owner by default); the member row stays. */
export async function dropApprover(tx: Tx, w: World, userId = w.owner) {
  await tx.execute(dsql`
    delete from public.project_member_roles where role_id = ${w.roles.approver}
      and member_id = (select id from public.project_members where project_id = ${w.id} and user_id = ${userId})`)
}

/** Gives a member of the main project the Approver role. */
export async function grantApprover(tx: Tx, w: World, userId: string) {
  const [m] = await tx
    .select({ id: schema.projectMembers.id })
    .from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, userId)))
  await tx.insert(schema.projectMemberRoles).values({ projectId: w.id, memberId: m!.id, roleId: w.roles.approver! })
}

/** Gives a member of the main project the role with this key (SQL, not the code under test). */
export async function grantRole(tx: Tx, w: World, userId: string, key: string) {
  const [m] = await tx
    .select({ id: schema.projectMembers.id })
    .from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, userId)))
  await tx.insert(schema.projectMemberRoles).values({ projectId: w.id, memberId: m!.id, roleId: w.roles[key]! })
}
