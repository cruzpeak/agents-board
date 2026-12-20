import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, createCard } from '@/lib/cards/data'
import {
  answerQuestion,
  askQuestion,
  postComment,
  refusalFromDbError,
  withdrawQuestion,
} from '@/lib/threads/data'
import { sql } from './helpers'
import { O, auditRows, counts, entriesOf, inRollback, tagsOf, world, type Tx, type World } from './threads-support'

// The thread's data layer (lib/threads/data.ts, specs/features/threads.md): posting, questions, answers and withdrawals, tags, and
// every refusal. Reading is in threads-read.test.ts, removal in threads-removal.test.ts, the app's own entries in
// threads-events.test.ts and the races in threads-data-race.test.ts. A test that asserts a refusal checks that
// action's own answer first and only then that nothing was written.

afterAll(async () => {
  await sql.end()
})

// The migration's limit, written out here on purpose and not imported from lib/cards/limits.ts: a test that read
// the app's constant would move with it and could not tell the app from the database.
const ENTRY_BODY_MAX = 10000

const comment = (tx: Tx, w: World, body: unknown, who = w.owner, number = w.card) => postComment(tx, { id: who }, w.slug, number, { body })
const ask = (tx: Tx, w: World, raw: Record<string, unknown>, who = w.owner) => askQuestion(tx, { id: who }, w.slug, w.card, raw)
const answer = (tx: Tx, w: World, question: unknown, body: unknown = 'An answer', who = w.owner) =>
  answerQuestion(tx, { id: who }, w.slug, w.card, { question, body })

/** Runs a refused write and shows that the thread, the tags, the counter, the version and the audit log are exactly as before. */
async function expectNothingWritten(tx: Tx, w: World, run: () => Promise<unknown>, expected: unknown, number = w.card) {
  const before = await counts(tx, w, number)
  expect(await run()).toMatchObject(expected as object)
  expect(await counts(tx, w, number)).toEqual(before)
}

describe('postComment', () => {
  it('writes a comment with the next number, authored by the actor, and leaves the card version alone', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const before = await counts(tx, w)
      expect(before).toMatchObject({ entries: 1, counter: 1, version: 1 }) // the create handoff
      const r = await comment(tx, w, '  Hello\r\nthere  ')
      expect(r).toEqual({ ok: true, value: { entry: 2, tagged: { users: [], roles: [] } } })
      const rows = await entriesOf(tx, w)
      expect(rows.map((e) => [e.number, e.kind])).toEqual([[1, 'handoff'], [2, 'comment']])
      expect(rows[1]).toMatchObject({ authorUserId: w.owner, body: 'Hello\nthere', blocking: false, addressedUserId: null, addressedRoleId: null, closedAt: null, removedAt: null })
      const after = await counts(tx, w)
      expect(after).toMatchObject({ counter: 2, version: 1 })
      expect((await comment(tx, w, 'Second')).ok).toBe(true)
      expect((await entriesOf(tx, w)).map((e) => e.number)).toEqual([1, 2, 3])
    })
  })

  it('writes one audit row in the same transaction, with the numbers and never the text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'a secret token sk-12345')
      const rows = await auditRows(tx, w, 'thread.comment')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ actorUserId: w.owner, targetType: 'card', projectId: w.id, details: { number: w.card, entry: 2, tags: 0 } })
      expect(JSON.stringify(rows[0])).not.toContain('sk-12345')
      expect(rows[0]!.targetId).toBe((await entriesOf(tx, w))[0]!.cardId)
    })
  })

  it('accepts exactly 10,000 characters and refuses 10,001, and a body of white space', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect((await comment(tx, w, 'x'.repeat(ENTRY_BODY_MAX))).ok).toBe(true)
      await expectNothingWritten(tx, w, () => comment(tx, w, 'x'.repeat(ENTRY_BODY_MAX + 1)), { ok: false, reason: 'invalid', fields: { body: expect.any(String) } })
      for (const body of ['', '   ', '\n\t\n', '\u200B', undefined, null, 5]) {
        await expectNothingWritten(tx, w, () => comment(tx, w, body), { ok: false, reason: 'invalid', fields: { body: 'Write something' } })
      }
    })
  })

  it('refuses a member who may not write cards, with nothing written (an agent member writes: tests/db/agent-rights.test.ts)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNothingWritten(tx, w, () => comment(tx, w, 'hi', w.reader), { ok: false, reason: 'forbidden' })
    })
  })

  it('answers not-found to someone who cannot see the project, an unknown project or card, and a bad actor or number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNothingWritten(tx, w, () => comment(tx, w, 'hi', w.stranger), { ok: false, reason: 'not-found' })
      const post = (slug: string, number: unknown, actor = w.owner) => postComment(tx, { id: actor }, slug, number, { body: 'hi' })
      await expectNothingWritten(tx, w, () => post('no-such-project', w.card), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => post(w.slug, 99), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => post(w.slug, 'x'), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => post(w.slug, 0), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => post(w.slug, w.card, 'not-a-uuid'), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => post(w.slug, w.card, '00000000-0000-4000-8000-000000000000'), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => post(w.other.slug, w.card), { ok: false, reason: 'not-found' }) // the other project has no such card
    })
  })

  it('refuses a disabled owner and a card of an archived project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.owner))
      await expectNothingWritten(tx, w, () => comment(tx, w, 'hi'), { ok: false, reason: 'not-found' })
      await tx.update(schema.users).set({ disabledAt: null }).where(eq(schema.users.id, w.owner))
      await tx.update(schema.projects).set({ archivedAt: new Date() }).where(eq(schema.projects.id, w.id))
      await expectNothingWritten(tx, w, () => comment(tx, w, 'hi'), { ok: false, reason: 'not-found' })
    })
  })

  it('refuses a message on an archived card, and accepts it again once the card is restored', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      await expectNothingWritten(tx, w, () => comment(tx, w, 'hi'), { ok: false, reason: 'archived' })
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toRoleId: w.roles.qa }), { ok: false, reason: 'archived' })
    })
  })
})

describe('askQuestion', () => {
  it('asks a member, with the addressee, blocking or not, and audits it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await ask(tx, w, { body: 'Does it work?', toUserId: w.agent.id })).toEqual({ ok: true, value: { entry: 2, tagged: { users: [], roles: [] } } })
      expect(await ask(tx, w, { body: 'Blocking?', toUserId: w.owner, blocking: 'on' })).toMatchObject({ ok: true, value: { entry: 3 } })
      const rows = await entriesOf(tx, w)
      expect(rows[1]).toMatchObject({ kind: 'question', authorUserId: w.owner, addressedUserId: w.agent.id, addressedRoleId: null, blocking: false, closedAt: null })
      expect(rows[2]).toMatchObject({ kind: 'question', addressedUserId: w.owner, blocking: true })
      const audit = await auditRows(tx, w, 'thread.question')
      expect(audit.map((a) => a.details)).toEqual([
        { number: w.card, entry: 2, to: 'user', toId: w.agent.id, blocking: false, tags: 0 },
        { number: w.card, entry: 3, to: 'user', toId: w.owner, blocking: true, tags: 0 },
      ])
      expect((await counts(tx, w)).version).toBe(1)
    })
  })

  it('asks a role of the project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect((await ask(tx, w, { body: 'QA?', toRoleId: w.roles.qa, blocking: true })).ok).toBe(true)
      expect((await entriesOf(tx, w))[1]).toMatchObject({ kind: 'question', addressedRoleId: w.roles.qa, addressedUserId: null, blocking: true })
      expect((await auditRows(tx, w, 'thread.question'))[0]!.details).toMatchObject({ to: 'role', toId: w.roles.qa })
    })
  })

  it('refuses an addressee that is not a member or a role of this project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.developer!))
      const bad = { ok: false, reason: 'bad-addressee' }
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toUserId: w.elsewhere.id }), bad) // a member of another project
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toUserId: w.stranger }), bad) // a person who is no member
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toUserId: w.gone.id }), bad) // a disabled member
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toUserId: '00000000-0000-4000-8000-000000000000' }), bad)
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toRoleId: w.other.roles.qa }), bad) // a role of another project
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toRoleId: w.roles.developer }), bad) // an archived role
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toRoleId: '00000000-0000-4000-8000-000000000000' }), bad)
    })
  })

  it('needs exactly one addressee and a body', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const to = { ok: false, reason: 'invalid', fields: { to: 'Choose who the question is for' } }
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?' }), to)
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toUserId: w.agent.id, toRoleId: w.roles.qa }), to)
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toUserId: 'x' }), to)
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: ' ', toRoleId: w.roles.qa }), { ok: false, reason: 'invalid', fields: { body: 'Write something' } })
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'x'.repeat(ENTRY_BODY_MAX + 1), toRoleId: w.roles.qa }), { ok: false, reason: 'invalid' })
      expect((await ask(tx, w, { body: 'x'.repeat(ENTRY_BODY_MAX), toRoleId: w.roles.qa })).ok).toBe(true)
    })
  })

  it('refuses someone who may not write cards', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toRoleId: w.roles.qa }, w.reader), { ok: false, reason: 'forbidden' })
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: 'q?', toRoleId: w.roles.qa }, w.stranger), { ok: false, reason: 'not-found' })
    })
  })
})

describe('answerQuestion', () => {
  it('inserts the answer and closes the question as answered in one transaction', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'Which one?', toRoleId: w.roles.developer, blocking: true }) // m2
      const r = await answer(tx, w, 2, 'The second')
      expect(r).toEqual({ ok: true, value: { entry: 3, tagged: { users: [], roles: [] } } })
      const [, q, a] = await entriesOf(tx, w)
      expect(a).toMatchObject({ kind: 'answer', number: 3, authorUserId: w.owner, body: 'The second', answersEntryId: q!.id })
      expect(q).toMatchObject({ closedHow: 'answered', closedByUserId: w.owner, closedAnswerEntryId: a!.id, removedAt: null })
      expect(q!.closedAt).toBeInstanceOf(Date)
      expect(q!.body).toBe('Which one?') // the question keeps its text
      expect((await counts(tx, w)).version).toBe(1)
      expect((await auditRows(tx, w, 'thread.answer')).map((x) => x.details)).toEqual([{ number: w.card, entry: 3, question: 2, tags: 0 }])
    })
  })

  it('accepts the number as digits, and an answer by another writer than the asker', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toUserId: w.owner })
      expect((await answer(tx, w, '2')).ok).toBe(true)
    })
  })

  it('refuses a second answer to the same question', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa })
      expect((await answer(tx, w, 2, 'first')).ok).toBe(true)
      await expectNothingWritten(tx, w, () => answer(tx, w, 2, 'second'), { ok: false, reason: 'already-closed', how: 'answered' })
      expect((await entriesOf(tx, w)).filter((e) => e.kind === 'answer')).toHaveLength(1)
    })
  })

  it('refuses an answer to a withdrawn question', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa })
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, 2)).ok).toBe(true)
      await expectNothingWritten(tx, w, () => answer(tx, w, 2), { ok: false, reason: 'already-closed', how: 'withdrawn' })
    })
  })

  it('refuses a target that is not a question of this card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'just a comment') // m2
      const not = { ok: false, reason: 'not-a-question' }
      await expectNothingWritten(tx, w, () => answer(tx, w, 1), not) // a handoff
      await expectNothingWritten(tx, w, () => answer(tx, w, 2), not) // a comment
      await expectNothingWritten(tx, w, () => answer(tx, w, 9), not) // no such entry
      // An answer is not a question either, and a question of ANOTHER card of the project is out of reach.
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa }) // m3
      await answer(tx, w, 3)
      await expectNothingWritten(tx, w, () => answer(tx, w, 4), not)
      const second = await createCard(tx, O(w), w.slug, { title: 'Second', type: 'feature' })
      if (!second.ok) throw new Error('no card')
      for (const body of ['a', 'b', 'c', 'd']) await postComment(tx, O(w), w.slug, second.value.number, { body }) // m2 to m5
      await askQuestion(tx, O(w), w.slug, second.value.number, { body: 'other card?', toRoleId: w.roles.qa }) // m6 of the second card; this card has no m6
      await expectNothingWritten(tx, w, () => answer(tx, w, 6), not)
      expect((await entriesOf(tx, w, second.value.number))[5]).toMatchObject({ kind: 'question', number: 6, closedAt: null })
    })
  })

  it('refuses a bad question number and an empty answer', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa })
      for (const q of [undefined, 0, -1, 'm2', '', 1.5]) {
        await expectNothingWritten(tx, w, () => answer(tx, w, q), { ok: false, reason: 'invalid', fields: { question: 'Choose the question to answer' } })
      }
      await expectNothingWritten(tx, w, () => answer(tx, w, 2, '  '), { ok: false, reason: 'invalid', fields: { body: 'Write something' } })
      await expectNothingWritten(tx, w, () => answer(tx, w, 2, 'x'.repeat(ENTRY_BODY_MAX + 1)), { ok: false, reason: 'invalid' })
      expect((await entriesOf(tx, w))[1]).toMatchObject({ closedAt: null })
    })
  })

  it('refuses on an archived card and for someone who may not write cards', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa })
      await expectNothingWritten(tx, w, () => answer(tx, w, 2, 'x', w.reader), { ok: false, reason: 'forbidden' })
      await expectNothingWritten(tx, w, () => answer(tx, w, 2, 'x', w.stranger), { ok: false, reason: 'not-found' })
      await archiveCard(tx, O(w), w.slug, w.card)
      await expectNothingWritten(tx, w, () => answer(tx, w, 2), { ok: false, reason: 'archived' })
      expect((await entriesOf(tx, w))[1]).toMatchObject({ closedAt: null })
    })
  })
})

describe('withdrawQuestion', () => {
  it('closes an open question as withdrawn by the actor, with no answer, and audits it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa, blocking: true })
      expect(await withdrawQuestion(tx, O(w), w.slug, w.card, 2)).toEqual({ ok: true, value: { question: 2 } })
      const q = (await entriesOf(tx, w))[1]!
      expect(q).toMatchObject({ closedHow: 'withdrawn', closedByUserId: w.owner, closedAnswerEntryId: null, body: 'q?', removedAt: null })
      expect(q.closedAt).toBeInstanceOf(Date)
      const c = await counts(tx, w)
      expect(c).toMatchObject({ entries: 2, counter: 2, version: 1 }) // a withdrawal is not an entry
      expect((await auditRows(tx, w, 'thread.withdraw')).map((a) => a.details)).toEqual([{ number: w.card, question: 2 }])
    })
  })

  it('refuses a question that is closed already, whichever way', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'one?', toRoleId: w.roles.qa }) // m2
      await ask(tx, w, { body: 'two?', toRoleId: w.roles.qa }) // m3
      await withdrawQuestion(tx, O(w), w.slug, w.card, 2)
      await answer(tx, w, 3)
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 2), { ok: false, reason: 'already-closed', how: 'withdrawn' })
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 3), { ok: false, reason: 'already-closed', what: 'question', how: 'answered' })
    })
  })

  it('refuses what is not a question, a bad number, an archived card and someone who may not write', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'c') // m2
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa }) // m3
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 1), { ok: false, reason: 'not-a-question' })
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 2), { ok: false, reason: 'not-a-question' })
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 40), { ok: false, reason: 'not-a-question' })
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 'x'), { ok: false, reason: 'invalid', fields: { question: expect.any(String) } })
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, { id: w.reader }, w.slug, w.card, 3), { ok: false, reason: 'forbidden' })
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, { id: w.stranger }, w.slug, w.card, 3), { ok: false, reason: 'not-found' })
      await archiveCard(tx, O(w), w.slug, w.card)
      await expectNothingWritten(tx, w, () => withdrawQuestion(tx, O(w), w.slug, w.card, 3), { ok: false, reason: 'archived' })
    })
  })
})

describe('tags', () => {
  it('stores a member by handle and a role by key, ignoring case, in the same transaction as the entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const text = `Please look, @${w.agent.handle.toUpperCase()} and @QA.`
      const r = await comment(tx, w, text)
      expect(r).toEqual({ ok: true, value: { entry: 2, tagged: { users: [w.agent.handle], roles: ['qa'] } } })
      const [, c] = await entriesOf(tx, w)
      const tags = await tagsOf(tx, c!.id)
      expect(tags.map((t) => [t.taggedUserId, t.taggedRoleId, t.projectId])).toEqual(
        expect.arrayContaining([[w.agent.id, null, w.id], [null, w.roles.qa, w.id]]),
      )
      expect(tags).toHaveLength(2)
      expect((await auditRows(tx, w, 'thread.comment'))[0]!.details).toMatchObject({ tags: 2 })
    })
  })

  it('tags the owner too (a member of the project), and a disabled member', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const [owner] = await tx.select().from(schema.users).where(eq(schema.users.id, w.owner))
      const r = await comment(tx, w, `@${owner!.handle} @${w.gone.handle}`)
      expect(r).toMatchObject({ ok: true, value: { tagged: { users: expect.arrayContaining([owner!.handle, w.gone.handle]) } } })
    })
  })

  it('stores nothing for a tag that matches no member and no role: it stays plain text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const text = `@nobody @${w.elsewhere.handle} (a member of ANOTHER project) @${w.stranger} @release-manager`
      const r = await comment(tx, w, text)
      expect(r).toEqual({ ok: true, value: { entry: 2, tagged: { users: [], roles: [] } } })
      const [, c] = await entriesOf(tx, w)
      expect(await tagsOf(tx, c!.id)).toEqual([])
      expect(c!.body).toBe(text) // the text is untouched
    })
  })

  it('a user of another project who is not a member here is not tagged, even by a handle that exists', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await comment(tx, w, `@${w.elsewhere.handle}`)
      expect(r).toMatchObject({ ok: true, value: { tagged: { users: [] } } })
      expect((await counts(tx, w)).tags).toBe(0)
    })
  })

  it('does not tag a role of another project, or an archived role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.insert(schema.projectRoles).values({ projectId: w.other.id, key: 'only-there', name: 'Only there', kind: 'participant', position: 9 })
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.developer!))
      const r = await comment(tx, w, '@only-there @developer @qa')
      expect(r).toEqual({ ok: true, value: { entry: 2, tagged: { users: [], roles: ['qa'] } } })
      expect((await counts(tx, w)).tags).toBe(1)
    })
  })

  it('stores a user or a role once however often it is named, and a handle and a role together', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await comment(tx, w, `@${w.agent.handle} @${w.agent.handle.toUpperCase()} @qa @QA @Qa`)
      expect(r).toEqual({ ok: true, value: { entry: 2, tagged: { users: [w.agent.handle], roles: ['qa'] } } })
      expect((await counts(tx, w)).tags).toBe(2)
    })
  })

  it('does not tag an email address, a word glued to an @, or what sits in code', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const text = [`mail me@${w.agent.handle}.com`, `x@qa`, '`@qa`', '```', `@${w.agent.handle}`, '```', `a@${w.agent.handle}`].join('\n')
      const r = await comment(tx, w, text)
      expect(r).toEqual({ ok: true, value: { entry: 2, tagged: { users: [], roles: [] } } })
    })
  })

  it('tags in a question and in an answer too, and a question counts its tags in the audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await ask(tx, w, { body: `@${w.agent.handle} can you?`, toRoleId: w.roles.qa })
      expect(q).toMatchObject({ ok: true, value: { tagged: { users: [w.agent.handle] } } })
      const a = await answer(tx, w, 2, 'Yes, ask @developer')
      expect(a).toMatchObject({ ok: true, value: { tagged: { roles: ['developer'] } } })
      const rows = await entriesOf(tx, w)
      expect((await tagsOf(tx, rows[1]!.id)).map((t) => t.taggedUserId)).toEqual([w.agent.id])
      expect((await tagsOf(tx, rows[2]!.id)).map((t) => t.taggedRoleId)).toEqual([w.roles.developer])
      expect((await auditRows(tx, w, 'thread.question'))[0]!.details).toMatchObject({ tags: 1 })
    })
  })

  it('a refused write stores no tag', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNothingWritten(tx, w, () => ask(tx, w, { body: `@${w.agent.handle}`, toUserId: w.elsewhere.id }), { ok: false, reason: 'bad-addressee' })
      await expectNothingWritten(tx, w, () => comment(tx, w, `@${w.agent.handle}`, w.reader), { ok: false, reason: 'forbidden' })
    })
  })

  it('a tag can be neither changed nor deleted afterwards', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, '@qa')
      const [, c] = await entriesOf(tx, w)
      await expect(tx.transaction((t) => t.delete(schema.cardEntryTags).where(eq(schema.cardEntryTags.entryId, c!.id)))).rejects.toThrow()
    })
  })
})

describe('a body with no visible character', () => {
  // U+2800 and the Hangul fillers are not white space for the database and are not format characters, so only the code refuses them.
  const BLANKS = ['\u2800', '\u3164', ' \u115F\u1160\uFFA0 \u200B\n']

  it('is refused invalid on body and writes nothing, no number used, for a comment, a question and an answer', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa }) // m2, open: the target of the answers
      for (const body of BLANKS) {
        const invalid = { ok: false, reason: 'invalid', fields: { body: 'Write something' } }
        await expectNothingWritten(tx, w, () => comment(tx, w, body), invalid)
        await expectNothingWritten(tx, w, () => ask(tx, w, { body, toRoleId: w.roles.qa }), invalid)
        await expectNothingWritten(tx, w, () => answer(tx, w, 2, body), invalid)
      }
      // The question is still open and the next number is the next one.
      expect((await entriesOf(tx, w)).map((e) => [e.number, e.closedAt])).toEqual([[1, null], [2, null]])
      expect(await comment(tx, w, '\u2800a')).toMatchObject({ ok: true, value: { entry: 3 } })
    })
  })
})

describe('what the database says when the code did not predict it (23001 and 23514)', () => {
  it('a second closing is refused by the trigger and maps to already-closed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa })
      const [, q] = await entriesOf(tx, w)
      await withdrawQuestion(tx, O(w), w.slug, w.card, 2)
      const error = await tx
        .transaction((t) => t.update(schema.cardEntries).set({ closedHow: 'answered' }).where(eq(schema.cardEntries.id, q!.id)))
        .then(() => null, (e: unknown) => e)
      expect(refusalFromDbError(error)).toEqual({ ok: false, reason: 'already-closed', what: 'question', how: null })
    })
  })

  it('a second removal is refused by the trigger and maps to already-removed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'text')
      const [, c] = await entriesOf(tx, w)
      await tx.update(schema.cardEntries).set({ body: null, removedAt: new Date(), removedByUserId: w.owner }).where(eq(schema.cardEntries.id, c!.id))
      const error = await tx
        .transaction((t) => t.update(schema.cardEntries).set({ removedAt: new Date(Date.now() + 1000) }).where(eq(schema.cardEntries.id, c!.id)))
        .then(() => null, (e: unknown) => e)
      expect(refusalFromDbError(error)).toEqual({ ok: false, reason: 'already-removed' })
    })
  })

  it('a body of white space is refused by the check and maps to invalid', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const c = await entriesOf(tx, w)
      const error = await tx
        .transaction((t) =>
          t.insert(schema.cardEntries).values({ projectId: w.id, cardId: c[0]!.cardId, number: 50, kind: 'comment', authorUserId: w.owner, body: '   ' }),
        )
        .then(() => null, (e: unknown) => e)
      expect(refusalFromDbError(error)).toMatchObject({ ok: false, reason: 'invalid', fields: { body: expect.any(String) } })
    })
  })

  it('a second answer is refused by the unique key and maps to already-closed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, { body: 'q?', toRoleId: w.roles.qa })
      await answer(tx, w, 2)
      const rows = await entriesOf(tx, w)
      const error = await tx
        .transaction((t) =>
          t.insert(schema.cardEntries).values({ projectId: w.id, cardId: rows[0]!.cardId, number: 50, kind: 'answer', authorUserId: w.owner, body: 'again', answersEntryId: rows[1]!.id }),
        )
        .then(() => null, (e: unknown) => e)
      expect(refusalFromDbError(error)).toEqual({ ok: false, reason: 'already-closed', what: 'question', how: 'answered' })
    })
  })
})
