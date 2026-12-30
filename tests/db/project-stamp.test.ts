import { eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { addCriterion, archiveCard, blockCard, createCard, editCard, moveCard, setCardLinks, unarchiveCard, unblockCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { addAgent, disableUser, enableUser, setMemberRoles } from '@/lib/members/data'
import { renameProject } from '@/lib/projects/data'
import { answerQuestion, askQuestion, pickOption, postComment, projectStamp, removeEntryText, withdrawDecision, withdrawQuestion } from '@/lib/threads/data'
import { dismissNotification } from '@/lib/notifications/data'
import { decide } from './decisions-support'
import { sql } from './helpers'
import { bulkItems, nworld } from './notifications-support'
import { backdate, statementsOf, trailOf } from './stamp-support'
import { O, cardRow, inRollback, world, type Tx, type World } from './threads-support'

// The board's stamp (lib/threads/data.ts `projectStamp`, specs/features/threads.md, "Pages that refresh"): what the open board compares to know
// whether it is out of date. It must change with every write that changes what the board shows, and with nothing else.

afterAll(async () => {
  await sql.end()
})

const read = (tx: Tx, w: World, who = w.owner, slug = w.slug) => async () => {
  const r = await projectStamp(tx, { id: who }, slug)
  if (!r.ok) throw new Error('no stamp')
  return r.value.stamp
}

describe('projectStamp', () => {
  it('changes after a card create, an edit, a criterion, a move, a block, an unblock, an archive and a restore', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const o = O(w)
      const v = async () => (await cardRow(tx, w)).version
      const seen = await trailOf(read(tx, w), [
        ['card create', () => createCard(tx, o, w.slug, { title: 'Second', type: 'bug' })],
        ['edit', async () => editCard(tx, o, w.slug, w.card, await v(), { title: 'Renamed card', type: 'feature' })],
        ['criterion', async () => addCriterion(tx, o, w.slug, w.card, await v(), { text: 'It works' })],
        ['move', async () => moveCard(tx, o, w.slug, w.card, { from: 'backlog', to: 'refining', note: 'Pulled in' })],
        ['block', () => blockCard(tx, o, w.slug, w.card, { reason: 'Waiting' })],
        ['unblock', () => unblockCard(tx, o, w.slug, w.card)],
        ['links edit', async () => setCardLinks(tx, o, w.slug, w.card, await v(), { branch: 'feature/x' })],
        ['archive', () => archiveCard(tx, o, w.slug, w.card)],
        ['restore', () => unarchiveCard(tx, o, w.slug, w.card)],
      ])
      expect(seen).toHaveLength(9)
    })
  })

  it('changes after a comment, a question, an answer, a withdrawal, a Decision, a pick and a Decision withdrawn', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const o = O(w)
      const seen = await trailOf(read(tx, w), [
        ['comment', () => postComment(tx, o, w.slug, w.card, { body: 'Hello' })], // m2
        ['question', () => askQuestion(tx, o, w.slug, w.card, { body: 'Which one?', toUserId: w.owner })], // m3: an open item
        ['answer', () => answerQuestion(tx, o, w.slug, w.card, { question: 3, body: 'This one' })], // m4 and m3 closed
        ['question again', () => askQuestion(tx, o, w.slug, w.card, { body: 'And this?', toUserId: w.owner })], // m5
        ['withdrawal', () => withdrawQuestion(tx, o, w.slug, w.card, 5)], // closes m5: no entry written, the open count drops
        ['decision', async () => decide(tx, w, w.card)], // m6
        ['pick', () => pickOption(tx, o, w.slug, w.card, { decision: 6, option: 1 })], // closes m6: no entry written
        ['decision again', async () => decide(tx, w, w.card)], // m7
        ['decision withdrawn', () => withdrawDecision(tx, o, w.slug, w.card, 7)], // closes m7: no entry written
      ])
      expect(seen).toHaveLength(9)
    })
  })

  it('a removal of an open question\'s text moves it (the item closes); a removal of a comment\'s text does not (the board shows nothing of it)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const o = O(w)
      await postComment(tx, o, w.slug, w.card, { body: 'Hello' }) // m2
      await askQuestion(tx, o, w.slug, w.card, { body: 'Which one?', toUserId: w.owner }) // m3
      const before = await read(tx, w)()
      await removeEntryText(tx, o, w.slug, w.card, 2)
      expect(await read(tx, w)(), 'a comment\'s text is not on the board').toBe(before)
      await removeEntryText(tx, o, w.slug, w.card, 3)
      expect(await read(tx, w)(), 'an open question closed by the removal').not.toBe(before)
    })
  })

  it('changes after a member is disabled and enabled, roles are given and taken, an agent is added, and a role or a stage is renamed or archived', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const o = O(w)
      const [member] = await tx
        .select({ id: schema.projectMembers.id })
        .from(schema.projectMembers)
        .where(eq(schema.projectMembers.userId, w.agent.id))
      const seen = await trailOf(read(tx, w), [
        ['disable', () => disableUser(tx, o, w.agent.id)],
        ['enable', () => enableUser(tx, o, w.agent.id)],
        ['role given', () => setMemberRoles(tx, o, w.slug, member!.id, [w.roles.qa!, w.roles.product!])],
        ['role taken', () => setMemberRoles(tx, o, w.slug, member!.id, [w.roles.qa!])],
        ['agent added', () => addAgent(tx, o, w.slug, { displayName: 'Newcomer', handle: `new-${Math.random().toString(36).slice(2, 8)}`, agentKind: 'grok', roleIds: [w.roles.developer!] })],
        ['role renamed', () => tx.execute(dsql`update public.project_roles set name = 'Builder' where id = ${w.roles.developer}`)],
        ['role archived', () => tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.qa}`)],
        ['stage renamed', () => tx.execute(dsql`update public.project_stages set name = 'Ideas' where project_id = ${w.id} and key = 'backlog'`)],
        ['stage archived', () => tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'refining'`)],
        ['project renamed', () => renameProject(tx, o, w.slug, { name: 'Shop two', description: '' })],
      ], () => backdate(tx, w))
      expect(seen).toHaveLength(10)
    })
  })

  it('does not change after a refused write, a read, or any of those writes in another project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const o = O(w)
      const before = await read(tx, w)()
      expect(await postComment(tx, o, w.slug, w.card, { body: '   ' })).toMatchObject({ ok: false })
      expect(await postComment(tx, { id: w.stranger }, w.slug, w.card, { body: 'No' })).toMatchObject({ ok: false })
      expect(await blockCard(tx, o, w.slug, w.card, { reason: '' })).toMatchObject({ ok: false })
      expect(await read(tx, w)()).toBe(before)
      // The same kinds of writes in the other project: not this board's business.
      const [cardOfOther] = [await createCard(tx, o, w.other.slug, { title: 'Elsewhere', type: 'feature' })]
      expect(cardOfOther.ok).toBe(true)
      await postComment(tx, o, w.other.slug, 1, { body: 'Elsewhere' })
      await tx.execute(dsql`update public.project_roles set name = 'Other builder' where id = ${w.other.roles.developer}`)
      await tx.execute(dsql`update public.project_stages set name = 'Elsewhere' where project_id = ${w.other.id} and key = 'backlog'`)
      await renameProject(tx, o, w.other.slug, { name: 'Other two', description: '' })
      await disableUser(tx, o, w.elsewhere.id)
      expect(await read(tx, w)()).toBe(before)
    })
  })

  it('does not change after a dismiss (an inbox item closes; the board shows nothing of it)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await backdate(tx, w)
      const [entry] = await bulkItems(tx, w, w.card, w.owner, 1)
      const before = await read(tx, w)()
      expect((await dismissNotification(tx, O(w), w.slug, w.card, entry!)).ok).toBe(true)
      const [still] = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.notifications where user_id = ${w.owner}::uuid and closed_at is null`)
      expect(still!.n, 'the item is dismissed').toBe(0)
      expect(await read(tx, w)()).toBe(before)
    })
  })

  it('is the same for every viewer who can see the project (a stamp carries no viewer)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await read(tx, w, w.reader)()).toBe(await read(tx, w)())
    })
  })

  it('is not-found for an unknown or malformed slug, an invisible or archived project, an unknown, malformed or disabled actor', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const notFound = { ok: false, reason: 'not-found' }
      expect(await projectStamp(tx, O(w), 'nope-' + w.slug)).toEqual(notFound)
      expect(await projectStamp(tx, O(w), 'Not A Slug!')).toEqual(notFound)
      expect(await projectStamp(tx, { id: 'not-a-uuid' }, w.slug)).toEqual(notFound)
      expect(await projectStamp(tx, { id: '00000000-0000-4000-8000-000000000000' }, w.slug)).toEqual(notFound)
      expect(await projectStamp(tx, { id: w.stranger }, w.slug)).toEqual(notFound)
      expect((await projectStamp(tx, { id: w.reader }, w.slug)).ok).toBe(true)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.reader))
      expect(await projectStamp(tx, { id: w.reader }, w.slug)).toEqual(notFound)
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.id))
      expect(await projectStamp(tx, O(w), w.slug)).toEqual(notFound)
    })
  })

  it('is a stamp of hex only: no name, handle, title or slug of the world is in it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await postComment(tx, O(w), w.slug, w.card, { body: 'Secret text' })
      const stamp = await read(tx, w)()
      expect(stamp).toMatch(/^[0-9a-f]{32}$/)
      for (const text of ['Shop', 'A card', 'Secret text', w.slug, w.agent.handle, 'Test person']) expect(stamp).not.toContain(text)
    })
  })

  it('is one statement', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await postComment(tx, O(w), w.slug, w.card, { body: 'Hi' })
      const queries = await statementsOf(tx, () => projectStamp(tx, O(w), w.slug))
      expect(queries).toHaveLength(1)
    })
  })

  it('uses the names of tables and columns only: nothing but ids, integers, booleans and times goes into md5', async () => {
    // The SQL of the stamp, read as text (guard run 15: a hash hides a name, so the text is what is checked).
    const { readFileSync } = await import('node:fs')
    const text = readFileSync('lib/threads/data.ts', 'utf8')
    const at = text.indexOf('function peoplePart')
    const part = text.slice(at, text.indexOf('/**', at))
    const stampAt = text.indexOf('export async function projectStamp')
    const stamp = text.slice(stampAt, text.indexOf('/**', stampAt))
    // Only the SQL text of each template is read: from its opening to its closing backtick, `${...}` parts cut out.
    const sqlOf = (s: string, from: string, to: string) => s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from))).replace(/\$\{[^}]*\}/g, '')
    for (const source of [sqlOf(part, 'return sql`', '`\n}'), sqlOf(stamp, 'stamp: sql<string>`', '`,\n    })')]) {
      expect(source.length).toBeGreaterThan(200)
      expect(source).not.toMatch(/\b(display_name|handle|name|key|slug|title|body|description|blocked_reason)\b/)
    }
  })
})
