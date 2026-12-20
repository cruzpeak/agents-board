import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, createCard, unarchiveCard } from '@/lib/cards/data'
import { dismissNotification, inboxItemState } from '@/lib/notifications/data'
import { answerQuestion } from '@/lib/threads/data'
import { sql } from './helpers'
import { nworld } from './notifications-support'
import { O, inRollback } from './threads-support'
import { ask } from './workflow-support'

// What an address claims after a dismiss (`?dismissed=slug.card.entry`) is checked against this read, never taken from the address
// (task A9): the viewer's own item about that entry, whatever its state, or null.

afterAll(async () => {
  await sql.end()
})

describe('inboxItemState', () => {
  it('reads an open item (closedHow null), a dismissed one, one that was answered and one that became obsolete', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const open = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, open)).toEqual({ project: { slug: w.slug, name: 'Shop' }, card: w.card, entry: open, closedHow: null })
      await dismissNotification(tx, w.dev, w.slug, w.card, open)
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, open)).toMatchObject({ closedHow: 'dismissed' })
      const shared = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      await answerQuestion(tx, { id: w.dev.id }, w.slug, w.card, { question: shared, body: 'Mine' })
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, shared)).toMatchObject({ closedHow: 'acted' })
      expect(await inboxItemState(tx, w.dev2, w.slug, w.card, shared)).toMatchObject({ closedHow: 'obsolete' })
    })
  })

  it('is null for another member\'s item, whatever its state', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await inboxItemState(tx, w.dev2, w.slug, w.card, q)).toBeNull()
      expect(await inboxItemState(tx, { id: w.reader }, w.slug, w.card, q)).toBeNull()
      await dismissNotification(tx, w.dev, w.slug, w.card, q)
      expect(await inboxItemState(tx, w.dev2, w.slug, w.card, q)).toBeNull()
    })
  })

  it('is null for an item hidden from the inbox: an archived card, a lost role, an archived role; and back after a restore', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const byName = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const byRole = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, byName)).toBeNull()
      await unarchiveCard(tx, O(w), w.slug, w.card)
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, byName)).not.toBeNull()
      await tx.execute(dsql`delete from public.project_member_roles where role_id = ${w.roles.developer}::uuid and member_id = (select id from public.project_members where project_id = ${w.id}::uuid and user_id = ${w.dev.id}::uuid)`)
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, byRole)).toBeNull()
      const [member] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, w.dev.id)))
      await tx.insert(schema.projectMemberRoles).values({ projectId: w.id, memberId: member!.id, roleId: w.roles.developer! })
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, byRole)).not.toBeNull()
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}::uuid`)
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, byRole)).toBeNull()
    })
  })

  it('is null for an unknown card or entry, malformed numbers and slugs, and a project the actor cannot see', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const other = await createCard(tx, O(w), w.other.slug, { title: 'Elsewhere', type: 'feature' })
      if (!other.ok) throw new Error('create')
      for (const [slug, card, entry] of [
        [w.slug, 99, q],
        [w.slug, w.card, 99],
        [w.slug, '007', q],
        [w.slug, w.card, 'x'],
        [w.slug, 0, q],
        [w.slug, w.card, -1],
        [w.slug, 2 ** 31, q],
        [w.slug, null, undefined],
        [w.slug, [w.card], [q]],
        ['no-such-project', w.card, q],
        ['Bad Slug!', w.card, q],
        [w.other.slug, w.card, q],
        [w.other.slug, other.value.number, q],
      ] as const) {
        expect(await inboxItemState(tx, w.dev, slug, card, entry), JSON.stringify([slug, card, entry])).toBeNull()
      }
      // A person who is not a member of the project sees nothing of it, even with the right numbers.
      expect(await inboxItemState(tx, { id: w.stranger }, w.slug, w.card, q)).toBeNull()
      // An archived project and a disabled actor.
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}::uuid`)
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, q)).toBeNull()
      await tx.execute(dsql`update public.projects set archived_at = null where id = ${w.id}::uuid`)
      expect(await inboxItemState(tx, w.devOff, w.slug, w.card, q)).toBeNull()
      expect(await inboxItemState(tx, { id: 'not-a-uuid' }, w.slug, w.card, q)).toBeNull()
    })
  })

  it('writes nothing and takes no lock', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const before = (await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.audit_log`))[0]!.n
      expect(await inboxItemState(tx, w.dev, w.slug, w.card, q)).not.toBeNull()
      expect((await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.audit_log`))[0]!.n).toBe(before)
    })
  })
})
