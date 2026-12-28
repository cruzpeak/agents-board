import { eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { addAgent, disableUser, enableUser, setMemberRoles } from '@/lib/members/data'
import { backdate, trailOf } from './stamp-support'
import { archiveCard, blockCard, moveCard, setCardLinks, unarchiveCard, unblockCard } from '@/lib/cards/data'
import { answerQuestion, askQuestion, cardStamp, postComment, removeEntryText, withdrawQuestion } from '@/lib/threads/data'
import { sql } from './helpers'
import { O, cardRow, inRollback, world, type Tx, type World } from './threads-support'

// The stamp of a card (lib/threads/data.ts `cardStamp`, specs/features/threads.md "Live updates"): what the open card page compares to know
// whether it is out of date. It must change with every write that changes what the page shows, and with nothing else.

afterAll(async () => {
  await sql.end()
})

const stampOf = async (tx: Tx, w: World, who = w.owner, number: unknown = w.card, slug = w.slug) => {
  const r = await cardStamp(tx, { id: who }, slug, number)
  if (!r.ok) throw new Error('no stamp')
  return r.value
}

/** Runs each step in turn and says what the stamp did after it: the parts that moved. */
async function trail(tx: Tx, w: World, steps: [string, () => Promise<unknown>][]) {
  const seen: string[] = []
  let last = (await stampOf(tx, w)).stamp
  for (const [name, run] of steps) {
    const r = await run()
    expect(r, name).toMatchObject({ ok: true })
    const now = (await stampOf(tx, w)).stamp
    expect(now, `${name} must change the stamp`).not.toBe(last)
    seen.push(name)
    last = now
  }
  return seen
}

/** Moves the card to Refining (or to Backlog when it is there already). */
async function move(tx: Tx, w: World, extra: Record<string, unknown> = {}) {
  const [stage] = await tx.select({ key: schema.projectStages.key }).from(schema.projectStages).where(eq(schema.projectStages.id, (await cardRow(tx, w)).stageId))
  const to = stage!.key === 'refining' ? 'backlog' : 'refining'
  return moveCard(tx, O(w), w.slug, w.card, { from: stage!.key, to, ...extra })
}

describe('cardStamp', () => {
  it('changes after a comment, a question, an answer, a withdrawal, a removal (message and handoff), a move, a block, an unblock, a links edit, an archive and a restore', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const o = O(w)
      const seen = await trail(tx, w, [
        ['comment', () => postComment(tx, o, w.slug, w.card, { body: 'Hello' })], // m2
        ['question', () => askQuestion(tx, o, w.slug, w.card, { body: 'Which one?', toUserId: w.owner, blocking: true })], // m3
        ['answer', () => answerQuestion(tx, o, w.slug, w.card, { question: 3, body: 'This one' })], // m4, closes m3
        ['question again', () => askQuestion(tx, o, w.slug, w.card, { body: 'And this?', toUserId: w.owner })], // m5
        ['withdrawal', () => withdrawQuestion(tx, o, w.slug, w.card, 5)], // closes m5, no new entry
        ['removal of a message', () => removeEntryText(tx, o, w.slug, w.card, 2)], // no new entry, nothing closed
        ['move', () => move(tx, w, { note: 'Pulled in' })], // m6, a handoff with a note
        ['removal of a handoff', () => removeEntryText(tx, o, w.slug, w.card, 6)],
        ['block', () => blockCard(tx, o, w.slug, w.card, { reason: 'Waiting' })],
        ['unblock', () => unblockCard(tx, o, w.slug, w.card)],
        ['links edit', async () => setCardLinks(tx, o, w.slug, w.card, (await cardRow(tx, w)).version, { branch: 'feature/x' })],
        ['archive', () => archiveCard(tx, o, w.slug, w.card)],
        ['restore', () => unarchiveCard(tx, o, w.slug, w.card)],
      ])
      expect(seen).toHaveLength(13)
    })
  })

  it('moves its parts as documented: the version, the last entry and the settled count', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const o = O(w)
      // The stamp is `version.lastEntry.settled.people` (task A9b): the first three parts are the card's own, the last is the people part.
      const own = async () => {
        const r = await stampOf(tx, w)
        return { stamp: r.stamp.split('.').slice(0, 3).join('.'), lastEntry: r.lastEntry }
      }
      expect((await own()).stamp).toBe('1.1.0') // created: version 1, the create handoff m1, nothing closed
      await postComment(tx, o, w.slug, w.card, { body: 'Hi' })
      expect(await own()).toEqual({ stamp: '1.2.0', lastEntry: 2 })
      await askQuestion(tx, o, w.slug, w.card, { body: 'Which?', toUserId: w.owner })
      await answerQuestion(tx, o, w.slug, w.card, { question: 3, body: 'This' })
      expect(await own()).toEqual({ stamp: '1.4.1', lastEntry: 4 }) // m3 closed
      await removeEntryText(tx, o, w.slug, w.card, 2)
      expect((await own()).stamp).toBe('1.4.2')
      await blockCard(tx, o, w.slug, w.card, { reason: 'Waiting' })
      expect((await stampOf(tx, w)).stamp.split('.')[0]).toBe('2')
      expect((await stampOf(tx, w)).stamp.split('.')[3]).toMatch(/^[0-9a-f]{32}$/)
    })
  })

  it('also changes after a member is disabled and enabled, roles are given and taken, an agent is added, and a role or a stage is renamed or archived (decision 54)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const o = O(w)
      const [member] = await tx.select({ id: schema.projectMembers.id }).from(schema.projectMembers).where(eq(schema.projectMembers.userId, w.agent.id))
      const seen = await trailOf(
        async () => (await stampOf(tx, w)).stamp,
        [
          ['disable', () => disableUser(tx, o, w.agent.id)],
          ['enable', () => enableUser(tx, o, w.agent.id)],
          ['role given', () => setMemberRoles(tx, o, w.slug, member!.id, [w.roles.qa!, w.roles.product!])],
          ['role taken', () => setMemberRoles(tx, o, w.slug, member!.id, [w.roles.qa!])],
          ['agent added', () => addAgent(tx, o, w.slug, { displayName: 'Newcomer', handle: `new-${Math.random().toString(36).slice(2, 8)}`, agentKind: 'grok', roleIds: [w.roles.developer!] })],
          ['role renamed', () => tx.execute(dsql`update public.project_roles set name = 'Builder' where id = ${w.roles.developer}`)],
          ['role archived', () => tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.qa}`)],
          ['stage renamed', () => tx.execute(dsql`update public.project_stages set name = 'Ideas' where project_id = ${w.id} and key = 'backlog'`)],
          ['stage archived', () => tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'refining'`)],
        ],
        () => backdate(tx, w),
      )
      expect(seen).toHaveLength(9)
    })
  })

  it('does not change after the same writes in another project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await backdate(tx, w)
      const before = await stampOf(tx, w)
      await disableUser(tx, O(w), w.elsewhere.id)
      await tx.execute(dsql`update public.project_roles set name = 'Other builder' where id = ${w.other.roles.developer}`)
      await tx.execute(dsql`update public.project_stages set name = 'Elsewhere' where project_id = ${w.other.id} and key = 'backlog'`)
      expect(await stampOf(tx, w)).toEqual(before)
    })
  })

  it('carries no name: the people part is 32 hex characters', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect((await stampOf(tx, w)).stamp).toMatch(/^\d+\.\d+\.\d+\.[0-9a-f]{32}$/)
    })
  })

  it('does not change after a refused write', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const o = O(w)
      await postComment(tx, o, w.slug, w.card, { body: 'Hi' })
      const before = await stampOf(tx, w)
      expect(await postComment(tx, o, w.slug, w.card, { body: '   ' })).toMatchObject({ ok: false })
      expect(await postComment(tx, { id: w.stranger }, w.slug, w.card, { body: 'No' })).toMatchObject({ ok: false })
      expect(await answerQuestion(tx, o, w.slug, w.card, { question: 2, body: 'x' })).toMatchObject({ ok: false }) // m2 is a comment
      expect(await withdrawQuestion(tx, o, w.slug, w.card, 99)).toMatchObject({ ok: false })
      expect(await removeEntryText(tx, { id: w.reader }, w.slug, w.card, 2)).toMatchObject({ ok: false })
      expect(await blockCard(tx, o, w.slug, w.card, { reason: '' })).toMatchObject({ ok: false })
      expect(await stampOf(tx, w)).toEqual(before)
    })
  })

  it('is not-found for an unknown card, a malformed slug or number, an invisible project, an archived project and a stranger', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const notFound = { ok: false, reason: 'not-found' }
      expect(await cardStamp(tx, O(w), w.slug, 999)).toEqual(notFound)
      expect(await cardStamp(tx, O(w), w.slug, 'x')).toEqual(notFound)
      expect(await cardStamp(tx, O(w), w.slug, 0)).toEqual(notFound)
      expect(await cardStamp(tx, O(w), 'Not A Slug!', w.card)).toEqual(notFound)
      expect(await cardStamp(tx, O(w), 'nope-' + w.slug, w.card)).toEqual(notFound)
      expect(await cardStamp(tx, { id: 'not-a-uuid' }, w.slug, w.card)).toEqual(notFound)
      expect(await cardStamp(tx, { id: w.stranger }, w.slug, w.card)).toEqual(notFound)
      // A card of another project is not found under this project's slug.
      expect((await cardStamp(tx, O(w), w.other.slug, w.card)).ok).toBe(false)
      // A member sees it; a disabled one does not.
      expect((await cardStamp(tx, { id: w.reader }, w.slug, w.card)).ok).toBe(true)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.reader))
      expect(await cardStamp(tx, { id: w.reader }, w.slug, w.card)).toEqual(notFound)
      // An archived project is gone.
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.id))
      expect(await cardStamp(tx, O(w), w.slug, w.card)).toEqual(notFound)
    })
  })

  it('is readable for an archived card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect((await cardStamp(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect((await cardStamp(tx, { id: w.reader }, w.slug, w.card)).ok).toBe(true)
    })
  })

  it('is one query', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await postComment(tx, O(w), w.slug, w.card, { body: 'Hi' })
      const queries: string[] = []
      const session = (tx as unknown as { session: { logger: unknown } }).session
      const original = session.logger
      session.logger = { logQuery: (query: string) => queries.push(query) }
      try {
        await cardStamp(tx, O(w), w.slug, w.card)
      } finally {
        session.logger = original
      }
      expect(queries).toHaveLength(1)
    })
  })
})
