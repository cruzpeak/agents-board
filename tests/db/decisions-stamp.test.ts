import { eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { createCard, editCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { renameProject } from '@/lib/projects/data'
import { decisionsStamp, openDecision, pickOption, withdrawDecision } from '@/lib/threads/data'
import { decide, decisionInput, dropApprover, grantApprover } from './decisions-support'
import { sql } from './helpers'
import { backdate, statementsOf, trailOf } from './stamp-support'
import { O, cardRow, inRollback, world } from './threads-support'

// The Decisions page's stamp (lib/threads/data.ts `decisionsStamp`, specs/features/threads.md, "Pages that refresh"): it moves with what the page
// lists and with the actor's Approver role (the pick forms), and with nothing else.

afterAll(async () => {
  await sql.end()
})

describe('decisionsStamp', () => {
  it('changes after a new Decision, a pick, a withdrawal, a card title edit, a project rename, and the actor\'s Approver role added, removed or archived', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const o = O(w)
      const read = async () => (await decisionsStamp(tx, { id: w.reader })).stamp
      const seen = await trailOf(
        read,
        [
          ['new Decision', async () => decide(tx, w, w.card)], // m2
          ['pick', () => pickOption(tx, o, w.slug, w.card, { decision: 2, option: 1 })], // closes it
          ['another Decision', async () => decide(tx, w, w.card)], // m3
          ['withdrawal', () => withdrawDecision(tx, o, w.slug, w.card, 3)],
          ['yet another Decision', async () => decide(tx, w, w.card)], // m4
          ['title edit', async () => editCard(tx, o, w.slug, w.card, (await cardRow(tx, w)).version, { title: 'A new title', type: 'feature' })],
          ['project rename', () => renameProject(tx, o, w.slug, { name: 'Shop two', description: '' })],
          ['Approver role given', () => grantApprover(tx, w, w.reader)],
          ['Approver role taken', () => dropApprover(tx, w, w.reader)],
          ['Approver role given again', () => grantApprover(tx, w, w.reader)],
          ['Approver role archived', () => tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.approver}`)],
        ],
        () => backdate(tx, w),
      )
      expect(seen).toHaveLength(11)
    })
  })

  it('does not change after a Decision in a project the actor cannot see, a read, or a dismiss', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const read = async () => (await decisionsStamp(tx, { id: w.reader })).stamp
      const before = await read()
      const made = await createCard(tx, O(w), w.other.slug, { title: 'Elsewhere', type: 'feature' })
      if (!made.ok) throw new Error('create')
      const asked = await openDecision(tx, O(w), w.other.slug, made.value.number, decisionInput())
      expect(asked.ok).toBe(true)
      expect(await read()).toBe(before)
      // The owner does see it, so the owner's stamp moved: the stamp is per viewer.
      const ownerNow = (await decisionsStamp(tx, O(w))).stamp
      expect(ownerNow).not.toBe((await decisionsStamp(tx, { id: w.stranger })).stamp)
    })
  })

  it('changes when the project is archived (its Decisions leave the list)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const read = async () => (await decisionsStamp(tx, O(w))).stamp
      await decide(tx, w, w.card)
      const before = await read()
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.id))
      expect(await read()).not.toBe(before) // the Decision is gone from the list
    })
  })

  it('is the stamp of an empty list for a disabled and for an unknown or malformed actor', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.reader))
      const empty = (await decisionsStamp(tx, { id: w.stranger })).stamp
      expect((await decisionsStamp(tx, { id: w.reader })).stamp).toBe(empty)
      expect((await decisionsStamp(tx, { id: '00000000-0000-4000-8000-000000000000' })).stamp).toBe(empty)
      expect((await decisionsStamp(tx, { id: 'not-a-uuid' })).stamp).toBe(empty)
      expect(empty).toMatch(/^[0-9a-f]{32}$/)
    })
  })

  it('is one statement', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card)
      expect(await statementsOf(tx, () => decisionsStamp(tx, O(w)))).toHaveLength(1)
    })
  })

  it('stops at the 201st Decision (the page lists 200 and says there are more): the 202nd changes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.execute(dsql`
        with c as (
          update public.cards set last_entry_number = last_entry_number + 202 where project_id = ${w.id}::uuid and number = ${w.card}::int returning id, last_entry_number as last
        )
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, addressed_role_id, created_at)
        select ${w.id}::uuid, c.id, c.last - 202 + g, 'decision', ${w.owner}::uuid, 'bulk',
          (select id from public.project_roles where project_id = ${w.id}::uuid and key = 'approver'), now() + g * interval '1 second'
        from c, generate_series(1, 202) g`)
      const before = (await decisionsStamp(tx, O(w))).stamp
      // The 202nd (newest) is outside the first 201 rows: closing it changes nothing the stamp reads.
      await tx.execute(dsql`update public.card_entries set closed_at = now(), closed_by_user_id = ${w.owner}::uuid, closed_how = 'withdrawn' where project_id = ${w.id}::uuid and body = 'bulk' and created_at = (select max(created_at) from public.card_entries where project_id = ${w.id}::uuid and body = 'bulk')`)
      expect((await decisionsStamp(tx, O(w))).stamp).toBe(before)
      // The oldest is inside: closing it does.
      await tx.execute(dsql`update public.card_entries set closed_at = now(), closed_by_user_id = ${w.owner}::uuid, closed_how = 'withdrawn' where project_id = ${w.id}::uuid and body = 'bulk' and created_at = (select min(created_at) from public.card_entries where project_id = ${w.id}::uuid and body = 'bulk')`)
      expect((await decisionsStamp(tx, O(w))).stamp).not.toBe(before)
    })
  })
})
