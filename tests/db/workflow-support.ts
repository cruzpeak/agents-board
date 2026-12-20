import { and, eq, sql as dsql } from 'drizzle-orm'
import * as schema from '@/lib/db/schema'
import { addCriterion, createCard, moveCard as moveCardRaw } from '@/lib/cards/data'
import { APPROVED_STAGES } from '@/lib/cards/workflow'
import { askQuestion } from '@/lib/threads/data'
import { O, cardRow, counts, type Tx, type World } from './threads-support'

// Fixtures shared by the tests of the move rules that read the thread (workflow-blocking, workflow-agent, workflow-waiting).

export const COMPLETE = {
  title: 'A card',
  type: 'feature',
  priority: 'medium',
  problem: 'The problem',
  technicalApproach: 'The approach',
  testPlan: 'The tests',
  qaPlan: 'The QA',
  releaseNotes: 'The release',
}

/** `moveCard` as a screen calls it: it says which stage it saw the card in (read here, just before). */
export async function mv(tx: Tx, w: World, number: number, raw: Record<string, unknown>, actor: { id: string } = O(w)) {
  const [current] = await tx.execute<{ key: string }>(dsql`
    select s.key from public.cards c
    join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
    where c.project_id = ${w.id} and c.number = ${number}`)
  return moveCardRaw(tx, actor, w.slug, number, { from: current?.key ?? 'backlog', ...raw })
}

export async function stageId(tx: Tx, w: World, key: string): Promise<string> {
  const [s] = await tx
    .select({ id: schema.projectStages.id })
    .from(schema.projectStages)
    .where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, key)))
  return s!.id
}

export async function stageKeyOf(tx: Tx, w: World, number: number): Promise<string> {
  const c = await cardRow(tx, w, number)
  const [s] = await tx.select({ key: schema.projectStages.key }).from(schema.projectStages).where(eq(schema.projectStages.id, c.stageId))
  return s!.key
}

/** Puts a card in a stage directly (not through the code under test), at the end, with the approval when the stage is an approved one. */
export async function put(tx: Tx, w: World, number: number, key: string) {
  const c = await cardRow(tx, w, number)
  const id = await stageId(tx, w, key)
  const approved = (APPROVED_STAGES as readonly string[]).includes(key)
  const [last] = await tx
    .select({ next: dsql<number>`coalesce(max(${schema.cards.position}) + 1, 0)` })
    .from(schema.cards)
    .where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.stageId, id)))
  await tx
    .update(schema.cards)
    .set({
      stageId: id,
      position: last!.next,
      ...(approved ? { approvedByUserId: w.owner, approvedAt: new Date(), approvedVersion: c.version } : {}),
    })
    .where(eq(schema.cards.id, c.id))
}

/** A card that passes the checklist (all fields and one criterion), placed in `key`. Returns its number. */
export async function mk(tx: Tx, w: World, key: string, over: Record<string, unknown> = {}): Promise<number> {
  const made = await createCard(tx, O(w), w.slug, { ...COMPLETE, ...over })
  if (!made.ok) throw new Error(`could not create: ${JSON.stringify(made)}`)
  const ac = await addCriterion(tx, O(w), w.slug, made.value.number, 1, { text: 'AC one' })
  if (!ac.ok) throw new Error('could not add criterion')
  if (key !== 'backlog') await put(tx, w, made.value.number, key)
  return made.value.number
}

/** Asks a question of the QA role (or of `to`) and returns its entry number. */
export async function ask(tx: Tx, w: World, number: number, o: { blocking?: boolean; toUserId?: string; toRoleId?: string; body?: string } = {}): Promise<number> {
  const r = await askQuestion(tx, O(w), w.slug, number, {
    body: o.body ?? 'Is this ready?',
    ...(o.toUserId ? { toUserId: o.toUserId } : { toRoleId: o.toRoleId ?? w.roles.qa }),
    ...(o.blocking === false ? {} : o.blocking ? { blocking: 'on' } : {}),
  })
  if (!r.ok) throw new Error(`could not ask: ${JSON.stringify(r)}`)
  return r.value.entry
}

export const blocker = (tx: Tx, w: World, number: number) => ask(tx, w, number, { blocking: true })

/** What a refused move must leave alone, beyond the thread's own counts: the card's stage, position and approval, and its stage changes. */
export async function state(tx: Tx, w: World, number: number) {
  const c = await cardRow(tx, w, number)
  const [changes] = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.card_stage_changes where card_id = ${c.id}`)
  return {
    counts: await counts(tx, w, number),
    stageId: c.stageId,
    position: c.position,
    version: c.version,
    approval: [c.approvedByUserId, c.approvedAt, c.approvedVersion],
    changes: changes!.n,
  }
}
