import { eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, createCard } from '@/lib/cards/data'
import { INBOX_LIMIT, countDecisionsToPick, listOpenDecisions, openDecision, pickOption, removeEntryText, withdrawDecision } from '@/lib/threads/data'
import { sql } from './helpers'
import { decide, decisionInput, dropApprover, grantApprover } from './decisions-support'
import { O, cardRow, inRollback, world, type Tx, type World } from './threads-support'

// The inbox of open Decisions and the count for the header (lib/threads/data.ts): visibility, archived cards and projects, order,
// who can pick, the number of queries, and that the count agrees with the list.

// The owner sees every project, and the shared local database may hold other open Decisions (the browser tests' projects, seeded
// projects): every assertion about the list looks at the test world's own projects, and every one about the count is a difference.
const ofWorld = <T extends { project: { slug: string } }>(w: World, items: T[]) => items.filter((i) => i.project.slug === w.slug || i.project.slug === w.other.slug)

afterAll(async () => {
  await sql.end()
})

/** A card in the other project of the world. */
async function otherCard(tx: Tx, w: World): Promise<number> {
  const r = await createCard(tx, O(w), w.other.slug, { title: 'Elsewhere', type: 'feature' })
  if (!r.ok) throw new Error('no card')
  return r.value.number
}

/** A Decision asked in the other project of the world, by the owner. */
async function decideOther(tx: Tx, w: World, number: number, over: Record<string, unknown> = {}): Promise<number> {
  const r = await openDecision(tx, O(w), w.other.slug, number, decisionInput(over))
  if (!r.ok) throw new Error(`could not open a Decision: ${JSON.stringify(r)}`)
  await tx.execute(dsql`set constraints all immediate`)
  await tx.execute(dsql`set constraints all deferred`)
  return r.value.entry
}

/** An open Decision written with raw SQL at a chosen time, so the order can be told (`now()` is one value in a transaction). */
async function decisionAt(tx: Tx, w: World, projectId: string, cardId: string, at: string, text: string) {
  const [c] = await tx.execute<{ n: number }>(dsql`update public.cards set last_entry_number = last_entry_number + 1 where id = ${cardId} returning last_entry_number as n`)
  const [role] = await tx.execute<{ id: string }>(dsql`select id from public.project_roles where project_id = ${projectId} and key = 'approver'`)
  const [e] = await tx.execute<{ id: string }>(dsql`
    insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, addressed_role_id, created_at)
    values (${projectId}, ${cardId}, ${c!.n}, 'decision', ${w.owner}, ${text}, ${role!.id}, ${at}::timestamptz) returning id`)
  await tx.execute(dsql`
    insert into public.card_decision_options (project_id, card_id, entry_id, position, label, trade_off, recommended)
    values (${projectId}, ${cardId}, ${e!.id}, 1, 'one', 'a', true), (${projectId}, ${cardId}, ${e!.id}, 2, 'two', 'b', false)`)
  return c!.n
}

describe('listOpenDecisions', () => {
  it('lists the open Decisions of every visible project, oldest first, with what the page needs', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const other = await otherCard(tx, w)
      const mainCard = await cardRow(tx, w)
      // These Decisions are dated in the past, as if an earlier transaction wrote them: the option check of the second migration is off while they are built.
      await tx.execute(dsql`alter table public.card_decision_options disable trigger card_decision_options_shape`)
      const otherRow = await tx.select().from(schema.cards).where(eq(schema.cards.projectId, w.other.id))
      await decisionAt(tx, w, w.id, mainCard.id, '2026-12-03T10:00:00Z', 'second')
      await decisionAt(tx, w, w.other.id, otherRow[0]!.id, '2026-12-01T10:00:00Z', 'first')
      await decisionAt(tx, w, w.id, mainCard.id, '2026-12-05T10:00:00Z', 'third')
      await tx.execute(dsql`alter table public.card_decision_options enable trigger card_decision_options_shape`)
      await tx.execute(dsql`set constraints all immediate`)
      await tx.execute(dsql`set constraints all deferred`)
      const r = await listOpenDecisions(tx, O(w))
      const mine = ofWorld(w, r.items)
      expect(mine.map((i) => i.context)).toEqual(['first', 'second', 'third'])
      expect(mine[0]).toMatchObject({
        project: { slug: w.other.slug, name: 'Other' },
        card: { number: other, title: 'Elsewhere' },
        blocking: false,
        askedBy: { id: w.owner, kind: 'human' },
        canPick: true,
      })
      expect(mine[0]!.at.toISOString()).toBe('2026-12-01T10:00:00.000Z')
      expect(mine[0]!.options).toEqual([
        { position: 1, label: 'one', tradeOff: 'a', recommended: true },
        { position: 2, label: 'two', tradeOff: 'b', recommended: false },
      ])
    })
  })

  it('breaks a tie of time by id, so the order is stable', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (let i = 0; i < 4; i++) await decide(tx, w, w.card, { context: `d${i}` })
      const ids = (await tx.execute<{ id: string }>(dsql`select id from public.card_entries where kind = 'decision' and project_id = ${w.id} order by created_at, id`)).map((r) => r.id)
      expect(ids).toHaveLength(4)
      const r = await listOpenDecisions(tx, O(w))
      const byId = new Map((await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.projectId, w.id))).map((e) => [e.id, e.body]))
      expect(ofWorld(w, r.items).map((i) => i.context)).toEqual(ids.map((id) => byId.get(id)))
    })
  })

  it('leaves out picked, withdrawn and removed Decisions, archived cards and archived projects', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const open = await decide(tx, w, w.card, { context: 'stays' })
      const picked = await decide(tx, w, w.card, { context: 'picked' })
      const withdrawn = await decide(tx, w, w.card, { context: 'withdrawn' })
      const removed = await decide(tx, w, w.card, { context: 'removed' })
      await pickOption(tx, O(w), w.slug, w.card, { decision: picked, option: 1 })
      await withdrawDecision(tx, O(w), w.slug, w.card, withdrawn)
      await removeEntryText(tx, O(w), w.slug, w.card, removed)
      const archivedCard = await createCard(tx, O(w), w.slug, { title: 'Gone', type: 'feature' })
      if (!archivedCard.ok) throw new Error('no card')
      await decide(tx, w, archivedCard.value.number, { context: 'on an archived card' })
      await archiveCard(tx, O(w), w.slug, archivedCard.value.number)
      const elsewhere = await otherCard(tx, w)
      await decideOther(tx, w, elsewhere, { context: 'in an archived project' })
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.other.id))
      expect(open).toBeGreaterThan(0)
      const r = await listOpenDecisions(tx, O(w))
      expect(ofWorld(w, r.items).map((i) => i.context)).toEqual(['stays'])
    })
  })

  it('shows a reader what they may see, without the right to pick, and a stranger nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card, { context: 'visible' })
      await otherCard(tx, w).then((n) => decideOther(tx, w, n, { context: 'not theirs' }))
      const reader = await listOpenDecisions(tx, { id: w.reader })
      expect(reader.items.map((i) => [i.context, i.canPick])).toEqual([['visible', false]])
      // Even holding the Approver role: only who may write cards can pick, and today that is the owner.
      await grantApprover(tx, w, w.reader)
      expect((await listOpenDecisions(tx, { id: w.reader })).items.map((i) => i.canPick)).toEqual([false])
      expect(await listOpenDecisions(tx, { id: w.stranger })).toEqual({ items: [], hasMore: false })
      expect(await listOpenDecisions(tx, { id: 'not-a-uuid' })).toEqual({ items: [], hasMore: false })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.reader))
      expect(await listOpenDecisions(tx, { id: w.reader })).toEqual({ items: [], hasMore: false })
    })
  })

  it('says who can pick per project: the owner holds the Approver role in one and not in the other', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card, { context: 'main' })
      const n = await otherCard(tx, w)
      await decideOther(tx, w, n, { context: 'other' })
      await tx.execute(dsql`
        delete from public.project_member_roles where role_id = ${w.other.roles.approver}
          and member_id = (select id from public.project_members where project_id = ${w.other.id} and user_id = ${w.owner})`)
      const r = await listOpenDecisions(tx, O(w))
      expect(Object.fromEntries(ofWorld(w, r.items).map((i) => [i.context, i.canPick]))).toEqual({ main: true, other: false })
      // And a project whose Approver role is archived.
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      expect(Object.fromEntries(ofWorld(w, (await listOpenDecisions(tx, O(w))).items).map((i) => [i.context, i.canPick]))).toEqual({ main: false, other: false })
    })
  })

  it('an agent is never offered a pick, even holding the role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card)
      await grantApprover(tx, w, w.agent.id)
      const r = await listOpenDecisions(tx, { id: w.agent.id })
      expect(r.items.map((i) => i.canPick)).toEqual([false])
      expect(await countDecisionsToPick(tx, { id: w.agent.id })).toBe(0)
    })
  })

  it('stops at 200 and says there are more', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const card = await cardRow(tx, w)
      const [role] = await tx.execute<{ id: string }>(dsql`select id from public.project_roles where project_id = ${w.id} and key = 'approver'`)
      await tx.execute(dsql`
        with k as (update public.cards set last_entry_number = last_entry_number + ${INBOX_LIMIT + 1} where id = ${card.id} returning last_entry_number as top),
        e as (
          insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, addressed_role_id, created_at)
          select ${w.id}, ${card.id}, k.top - g, 'decision', ${w.owner}, 'bulk ' || g, ${role!.id}, '2026-12-01T00:00:00Z'::timestamptz + (g || ' minutes')::interval
          from k, generate_series(0, ${INBOX_LIMIT}) as g returning id)
        insert into public.card_decision_options (project_id, card_id, entry_id, position, label, trade_off, recommended)
        select ${w.id}, ${card.id}, e.id, p, 'l', 't', p = 1 from e, generate_series(1, 2) as p`)
      const r = await listOpenDecisions(tx, O(w))
      expect(r.items).toHaveLength(INBOX_LIMIT)
      expect(r.hasMore).toBe(true)
      expect(r.items[0]!.context).toBe('bulk 0')
      expect(r.items[INBOX_LIMIT - 1]!.context).toBe(`bulk ${INBOX_LIMIT - 1}`)
    })
  })

  it('takes three queries however many Decisions there are', async () => {
    const queries: string[] = []
    const counted = drizzle(sql, { schema, logger: { logQuery: (q) => void queries.push(q) } })
    class Rollback extends Error {}
    try {
      await counted.transaction(async (tx) => {
        const w = await world(tx as unknown as Tx)
        await decide(tx as unknown as Tx, w, w.card)
        queries.length = 0
        await listOpenDecisions(tx, O(w))
        const one = queries.length
        for (let i = 0; i < 6; i++) await decide(tx as unknown as Tx, w, w.card)
        const n = await otherCard(tx as unknown as Tx, w)
        for (let i = 0; i < 3; i++) await decideOther(tx as unknown as Tx, w, n)
        queries.length = 0
        await listOpenDecisions(tx, O(w))
        expect(queries.length).toBe(one)
        expect(one).toBe(3)
        queries.length = 0
        await countDecisionsToPick(tx, O(w))
        expect(queries.length).toBe(1)
        throw new Rollback()
      })
    } catch (e) {
      if (!(e instanceof Rollback)) throw e
    }
  })
})

describe('countDecisionsToPick', () => {
  it('agrees with the number of items the actor can pick, as the Decisions change', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      // What the owner can already pick in other projects of the shared database; nobody else sees them.
      const elsewhere = await countDecisionsToPick(tx, O(w))
      const agree = async (actor: { id: string }) => {
        const mine = ofWorld(w, (await listOpenDecisions(tx, actor)).items).filter((i) => i.canPick).length
        expect(await countDecisionsToPick(tx, actor)).toBe(mine + (actor.id === w.owner ? elsewhere : 0))
        return mine
      }
      expect(await agree(O(w))).toBe(0)
      const a = await decide(tx, w, w.card)
      const n = await otherCard(tx, w)
      await decideOther(tx, w, n)
      expect(await agree(O(w))).toBe(2)
      await pickOption(tx, O(w), w.slug, w.card, { decision: a, option: 1 })
      expect(await agree(O(w))).toBe(1)
      await dropApprover(tx, w)
      // The other project's Decision can still be picked: the role is held per project.
      expect(await agree(O(w))).toBe(1)
      await tx.execute(dsql`
        delete from public.project_member_roles where role_id = ${w.other.roles.approver}
          and member_id = (select id from public.project_members where project_id = ${w.other.id} and user_id = ${w.owner})`)
      expect(await agree(O(w))).toBe(0)
      expect(await agree({ id: w.reader })).toBe(0)
      expect(await agree({ id: w.stranger })).toBe(0)
    })
  })

  it('leaves out archived cards and archived projects, counts again after a restore, and is 0 for a disabled user', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const before = await countDecisionsToPick(tx, O(w))
      const added = async () => (await countDecisionsToPick(tx, O(w))) - before
      await decide(tx, w, w.card)
      expect(await added()).toBe(1)
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await added()).toBe(0)
      const { unarchiveCard } = await import('@/lib/cards/data')
      await unarchiveCard(tx, O(w), w.slug, w.card)
      expect(await added()).toBe(1)
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.id))
      expect(await added()).toBe(0)
      await tx.update(schema.projects).set({ archivedAt: null }).where(eq(schema.projects.id, w.id))
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.owner))
      expect(await countDecisionsToPick(tx, O(w))).toBe(0)
      expect(await countDecisionsToPick(tx, { id: 'nope' })).toBe(0)
    })
  })

  it('counts only the projects where the actor holds the role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const before = await countDecisionsToPick(tx, O(w))
      await decide(tx, w, w.card)
      const n = await otherCard(tx, w)
      await decideOther(tx, w, n)
      await tx.execute(dsql`
        delete from public.project_member_roles where role_id = ${w.other.roles.approver}
          and member_id = (select id from public.project_members where project_id = ${w.other.id} and user_id = ${w.owner})`)
      expect((await countDecisionsToPick(tx, O(w))) - before).toBe(1)
    })
  })
})
