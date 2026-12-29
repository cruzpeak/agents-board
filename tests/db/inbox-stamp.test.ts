import { and, desc, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { archiveCard, createCard, editCard, moveCard, unarchiveCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { dismissNotification, inboxStamp } from '@/lib/notifications/data'
import { answerQuestion, askQuestion } from '@/lib/threads/data'
import { dropApprover, grantApprover } from './decisions-support'
import { sql } from './helpers'
import { bulkItems, nworld } from './notifications-support'
import { backdate, statementsOf, trailOf } from './stamp-support'
import { O, cardRow, inRollback } from './threads-support'

// The inbox page's stamp (lib/notifications/data.ts `inboxStamp`, specs/features/threads.md, "Pages that refresh"): the newest page only. It
// moves with what that page shows and with nothing else.

afterAll(async () => {
  await sql.end()
})

describe('inboxStamp', () => {
  it('changes after a new item, a dismissal, a question answered, an archive hiding items and the restore, and the role lost and given back', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const owner = O(w)
      const read = async () => (await inboxStamp(tx, owner)).stamp
      const [one] = await bulkItems(tx, w, w.card, w.owner, 1)
      await bulkItems(tx, w, w.card, w.owner, 1, { viaRoleId: w.roles.approver, cause: 'tag' })
      const seen = await trailOf(read, [
        ['new item', () => bulkItems(tx, w, w.card, w.owner, 1)],
        ['dismissal', () => dismissNotification(tx, owner, w.slug, w.card, one!)],
        ['question asked to me', () => askQuestion(tx, { id: w.agent.id }, w.slug, w.card, { body: 'Which one?', toUserId: w.owner, blocking: true })],
        ['archive hides the items', () => archiveCard(tx, owner, w.slug, w.card)],
        ['restore brings them back', () => unarchiveCard(tx, owner, w.slug, w.card)],
        ['role lost (items through it are hidden)', () => dropApprover(tx, w)],
        ['role given back', () => grantApprover(tx, w, w.owner)],
      ])
      expect(seen).toHaveLength(7)
    })
  })

  it('changes after the question is answered (the item closes)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const asked = await askQuestion(tx, { id: w.agent.id }, w.slug, w.card, { body: 'Which one?', toUserId: w.owner, blocking: true })
      if (!asked.ok) throw new Error('ask')
      const before = await read()
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: asked.value.entry, body: 'This one' })).ok).toBe(true)
      expect(await read()).not.toBe(before)
    })
  })

  it('changes when the project is renamed or an author is disabled (what the page names moves its `updated_at`)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await backdate(tx, w)
      await askQuestion(tx, { id: w.agent.id }, w.slug, w.card, { body: 'Which one?', toUserId: w.owner, blocking: true })
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const seen = await trailOf(
        read,
        [
          ['project renamed', () => tx.execute(dsql`update public.projects set name = 'Shop two' where id = ${w.id}`)],
          ['asker disabled', () => tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)],
        ],
        () => backdate(tx, w),
      )
      expect(seen).toHaveLength(2)
    })
  })

  it('changes with everything an item shows of its card: a title edit, a move of stage, and the stage\'s rename (B1: the page shows the stage\'s name)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await backdate(tx, w)
      await bulkItems(tx, w, w.card, w.owner, 2)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const v = async () => (await cardRow(tx, w)).version
      const seen = await trailOf(
        read,
        [
          ['card title edit', async () => editCard(tx, O(w), w.slug, w.card, await v(), { title: 'A new title', type: 'feature' })],
          ['stage rename (the card is in backlog)', () => tx.execute(dsql`update public.project_stages set name = 'Ideas' where project_id = ${w.id} and key = 'backlog'`)],
          ['move to another stage', () => moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining', note: 'Pulled in' })],
          ['stage rename (now in refining)', () => tx.execute(dsql`update public.project_stages set name = 'Shaping' where project_id = ${w.id} and key = 'refining'`)],
        ],
        () => backdate(tx, w),
      )
      expect(seen).toHaveLength(4)
    })
  })

  it('a stage rename moves the stamp even when the card\'s version does not (the stage is read, not the version)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await backdate(tx, w)
      await bulkItems(tx, w, w.card, w.owner, 1)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const version = (await cardRow(tx, w)).version
      const before = await read()
      await tx.execute(dsql`update public.project_stages set name = 'Ideas' where project_id = ${w.id} and key = 'backlog'`)
      expect((await cardRow(tx, w)).version).toBe(version)
      expect(await read()).not.toBe(before)
    })
  })

  it('changes after a move that closes a handoff item', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await backdate(tx, w)
      await bulkItems(tx, w, w.card, w.owner, 1, { cause: 'handoff', viaRoleId: w.roles.approver })
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const before = await read()
      expect((await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining', note: 'Pulled in' })).ok).toBe(true)
      const [open] = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.notifications where user_id = ${w.owner}::uuid and cause = 'handoff' and closed_at is null`)
      expect(open!.n, 'the handoff item is closed by the move').toBe(0)
      expect(await read()).not.toBe(before)
    })
  })

  it('does not change after a card is created in the project (it moves `projects.updated_at`, which the page does not show); a rename does (B2)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 2)
      await backdate(tx, w)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const before = await read()
      const made = await createCard(tx, O(w), w.slug, { title: 'Another card', type: 'bug' })
      expect(made.ok).toBe(true)
      const [moved] = await tx.execute<{ moved: boolean }>(dsql`select updated_at > now() - interval '30 minutes' as moved from public.projects where id = ${w.id}`)
      expect(moved!.moved, 'the card creation did move projects.updated_at').toBe(true)
      expect(await read()).toBe(before)
      await tx.execute(dsql`update public.projects set name = 'Shop two' where id = ${w.id}`)
      expect(await read()).not.toBe(before)
    })
  })

  it('leaves the roles the actor holds in an archived project out (B9): a role given or taken there changes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 1)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const held = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.project_member_roles mr join public.project_members pm on pm.id = mr.member_id where pm.user_id = ${w.owner}::uuid and mr.project_id = ${w.other.id}::uuid`)
      expect(held[0]!.n, 'the owner holds roles in the other project').toBeGreaterThan(0)
      // The project is archived: the roles held there are out of the stamp, so taking them all changes nothing.
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.other.id))
      const archived = await read()
      await tx.execute(dsql`delete from public.project_member_roles where project_id = ${w.other.id}::uuid`)
      expect(await read()).toBe(archived)
    })
  })

  it('does count the roles held in a live project (the same change moves the stamp: the test above is not vacuous)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 1)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      const before = await read()
      await tx.execute(dsql`delete from public.project_member_roles where project_id = ${w.other.id}::uuid`)
      expect(await read()).not.toBe(before)
    })
  })

  it('does not change after another member\'s item, or an item in a project the actor cannot see', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 3)
      const read = async () => (await inboxStamp(tx, { id: w.reader })).stamp
      const readOwner = async () => (await inboxStamp(tx, O(w))).stamp
      const before = await read()
      const beforeOwner = await readOwner()
      await bulkItems(tx, w, w.card, w.owner, 2) // the owner's items: not the reader's
      expect(await read()).toBe(before)
      expect(await readOwner()).not.toBe(beforeOwner)
      // The reader holds no item; an item for another member of the project changes nothing for the reader either.
      await bulkItems(tx, w, w.card, w.dev.id, 2)
      expect(await read()).toBe(before)
    })
  })

  it('stamps the newest page only: the 52nd newest item changing changes nothing, the 51st does', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const read = async () => (await inboxStamp(tx, O(w))).stamp
      await bulkItems(tx, w, w.card, w.owner, 60)
      const ordered = await tx
        .select({ id: schema.notifications.id, entry: schema.cardEntries.number })
        .from(schema.notifications)
        .innerJoin(schema.cardEntries, eq(schema.cardEntries.id, schema.notifications.entryId))
        .where(and(eq(schema.notifications.userId, w.owner), dsql`${schema.notifications.closedAt} is null`))
        .orderBy(desc(schema.notifications.createdAt), desc(schema.notifications.id))
      expect(ordered).toHaveLength(60)
      const before = await read()
      // Position 52 (index 51) is outside the 51 rows of the page; a dismissal of it leaves the page as it was.
      expect((await dismissNotification(tx, O(w), w.slug, w.card, ordered[51]!.entry)).ok).toBe(true)
      expect(await read()).toBe(before)
      // Position 51 (index 50) is the extra row the page reads to know there is more: it is in the stamp.
      expect((await dismissNotification(tx, O(w), w.slug, w.card, ordered[50]!.entry)).ok).toBe(true)
      expect(await read()).not.toBe(before)
    })
  })

  it('is the same for an unknown, a malformed and a disabled actor (an empty page)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 2)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.reader))
      const empty = (await inboxStamp(tx, { id: w.stranger })).stamp
      expect((await inboxStamp(tx, { id: w.reader })).stamp).toBe(empty)
      expect((await inboxStamp(tx, { id: '00000000-0000-4000-8000-000000000000' })).stamp).toBe(empty)
      expect((await inboxStamp(tx, { id: 'not-a-uuid' })).stamp).toBe(empty)
      expect(empty).toMatch(/^[0-9a-f]{32}$/)
    })
  })

  it('has no cursor argument: an older page is never stamped', () => {
    expect(inboxStamp.length).toBe(2)
  })

  it('is one statement', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 3)
      expect(await statementsOf(tx, () => inboxStamp(tx, O(w)))).toHaveLength(1)
    })
  })
})
