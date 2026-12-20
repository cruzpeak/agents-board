import { eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, blockCard, moveCard } from '@/lib/cards/data'
import { appendEntry } from '@/lib/cards/entries'
import { answerQuestion, askQuestion, postComment, removeEntryText } from '@/lib/threads/data'
import { sql } from './helpers'
import { O, auditRows, cardRow, counts, entriesOf, inRollback, world, type Tx, type World } from './threads-support'

// Removing the text of an entry (owner only), specs/features/threads.md "Removing text". A refusal's own answer is checked before the database.

afterAll(async () => {
  await sql.end()
})

const remove = (tx: Tx, w: World, entry: unknown, who = w.owner, number: unknown = w.card) => removeEntryText(tx, { id: who }, w.slug, number, entry)
const comment = (tx: Tx, w: World, body: string) => postComment(tx, O(w), w.slug, w.card, { body })
const ask = (tx: Tx, w: World, body = 'q?', blocking = false) => askQuestion(tx, O(w), w.slug, w.card, { body, toRoleId: w.roles.qa, blocking })

async function expectNothingWritten(tx: Tx, w: World, run: () => Promise<unknown>, expected: object) {
  const before = await counts(tx, w)
  expect(await run()).toMatchObject(expected)
  expect(await counts(tx, w)).toEqual(before)
}

/** A handoff with all five texts, as the next task's form will write them. Returns its entry number. */
async function handoffWithText(tx: Tx, w: World): Promise<number> {
  const c = await cardRow(tx, w)
  const [change] = await tx
    .insert(schema.cardStageChanges)
    .values({
      cardId: c.id,
      projectId: w.id,
      toStageId: c.stageId,
      actorUserId: w.owner,
      kind: 'create',
      cardVersion: 1,
      note: 'The summary',
      verified: 'Tests pass',
      notVerified: 'Not on Safari',
      changesMade: 'Added the form',
      nextStep: 'Review it',
    })
    .returning({ id: schema.cardStageChanges.id })
  return appendEntry(tx, { projectId: w.id, cardId: c.id, kind: 'handoff', authorUserId: w.owner, stageChangeId: change!.id })
}

const entry = async (tx: Tx, w: World, number: number) => (await entriesOf(tx, w)).find((e) => e.number === number)!

describe('removeEntryText', () => {
  it('removes the text of a comment: the row stays, with who and when, and the body is gone', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'my password is hunter2') // m2
      const before = await counts(tx, w)
      expect(await remove(tx, w, 2)).toEqual({ ok: true, value: { entry: 2, withdrew: false } })
      const e = await entry(tx, w, 2)
      expect(e).toMatchObject({ kind: 'comment', body: null, removedByUserId: w.owner, authorUserId: w.owner, closedAt: null })
      expect(e.removedAt).toBeInstanceOf(Date)
      const after = await counts(tx, w)
      expect(after).toMatchObject({ entries: before.entries, counter: before.counter, version: before.version, removed: 1 })
    })
  })

  it('writes one audit row that names the entry and never holds the text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'my password is hunter2')
      await remove(tx, w, 2)
      const rows = await auditRows(tx, w, 'thread.remove')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ actorUserId: w.owner, targetType: 'card', details: { number: w.card, entry: 2, kind: 'comment', withdrew: false } })
      // The comment's own audit row has no text either: the log never holds it.
      expect(JSON.stringify(await auditRows(tx, w, 'thread.comment'))).not.toContain('hunter2')
      expect(JSON.stringify(rows)).not.toContain('hunter2')
    })
  })

  it('removing the text of an open question withdraws it in the same update; the open blocking index no longer holds it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, 'secret question', true) // m2
      expect(await remove(tx, w, 2)).toEqual({ ok: true, value: { entry: 2, withdrew: true } })
      const q = await entry(tx, w, 2)
      expect(q).toMatchObject({ body: null, removedByUserId: w.owner, closedHow: 'withdrawn', closedByUserId: w.owner, closedAnswerEntryId: null, blocking: true })
      expect(q.closedAt!.getTime()).toBe(q.removedAt!.getTime()) // one update, one time
      expect((await auditRows(tx, w, 'thread.remove'))[0]!.details).toMatchObject({ kind: 'question', withdrew: true })
      const open = await tx.execute<{ n: number }>(
        dsql`select count(*)::int as n from public.card_entries where card_id = ${q.cardId} and blocking and closed_at is null and removed_at is null`,
      )
      expect(open[0]!.n).toBe(0)
    })
  })

  it('a question that was answered or withdrawn already keeps its closing when its text goes', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await ask(tx, w, 'one?') // m2
      await answerQuestion(tx, O(w), w.slug, w.card, { question: 2, body: 'the answer' }) // m3
      const closed = await entry(tx, w, 2)
      expect(await remove(tx, w, 2)).toEqual({ ok: true, value: { entry: 2, withdrew: false } })
      const q = await entry(tx, w, 2)
      expect(q).toMatchObject({ body: null, closedHow: 'answered', closedAnswerEntryId: closed.closedAnswerEntryId })
      expect(q.closedAt).toEqual(closed.closedAt)
      expect(q.closedByUserId).toBe(closed.closedByUserId)
      // And the answer's text can go too: the question stays answered.
      expect(await remove(tx, w, 3)).toMatchObject({ ok: true })
      expect(await entry(tx, w, 3)).toMatchObject({ kind: 'answer', body: null })
      expect(await entry(tx, w, 2)).toMatchObject({ closedHow: 'answered' })
    })
  })

  it('removes the five text fields of a handoff and marks its entry removed; the rest of the stage change stays', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const number = await handoffWithText(tx, w)
      const before = await counts(tx, w)
      expect(await remove(tx, w, number)).toEqual({ ok: true, value: { entry: number, withdrew: false } })
      const e = await entry(tx, w, number)
      expect(e).toMatchObject({ kind: 'handoff', body: null, removedByUserId: w.owner })
      expect(e.removedAt).toBeInstanceOf(Date)
      const [sc] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.id, e.stageChangeId!))
      expect(sc).toMatchObject({ note: null, verified: null, notVerified: null, changesMade: null, nextStep: null, kind: 'create', cardVersion: 1, actorUserId: w.owner })
      expect(sc!.toStageId).toBeTruthy()
      expect(await counts(tx, w)).toMatchObject({ entries: before.entries, version: before.version, removed: 1 })
      expect((await auditRows(tx, w, 'thread.remove'))[0]!.details).toMatchObject({ entry: number, kind: 'handoff', withdrew: false })
    })
  })

  it('a handoff that has only a summary can be removed too; one with no text at all cannot', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNothingWritten(tx, w, () => remove(tx, w, 1), { ok: false, reason: 'nothing-to-remove' }) // the create handoff has none
      const moved = await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining', note: 'pull it in' }) // m2, note only
      expect(moved.ok).toBe(true)
      expect(await remove(tx, w, 2)).toMatchObject({ ok: true })
      const e = await entry(tx, w, 2)
      const [sc] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.id, e.stageChangeId!))
      expect(sc!.note).toBeNull()
    })
  })

  it('removes the reason of a "blocked" event and leaves the card blocked with its own reason', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await blockCard(tx, O(w), w.slug, w.card, { reason: 'waiting for the key AKIA123' }) // m2
      expect((await entry(tx, w, 2)).body).toBe('waiting for the key AKIA123')
      expect(await remove(tx, w, 2)).toEqual({ ok: true, value: { entry: 2, withdrew: false } })
      expect(await entry(tx, w, 2)).toMatchObject({ kind: 'event', eventType: 'blocked', body: null, removedByUserId: w.owner })
      expect((await cardRow(tx, w)).blockedReason).toBe('waiting for the key AKIA123') // cards.blocked_reason is its own text
    })
  })

  it('works on an archived card, where nothing else may be written', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'oops') // m2
      await ask(tx, w, 'still open?') // m3
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true) // m4
      await expectNothingWritten(tx, w, () => comment(tx, w, 'late'), { ok: false, reason: 'archived' })
      expect(await remove(tx, w, 2)).toEqual({ ok: true, value: { entry: 2, withdrew: false } })
      expect(await remove(tx, w, 3)).toEqual({ ok: true, value: { entry: 3, withdrew: true } })
      expect(await entry(tx, w, 2)).toMatchObject({ body: null })
      expect(await entry(tx, w, 3)).toMatchObject({ body: null, closedHow: 'withdrawn' })
    })
  })

  it('refuses an entry whose text was removed already, and entries that hold no text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'text') // m2
      await remove(tx, w, 2)
      await expectNothingWritten(tx, w, () => remove(tx, w, 2), { ok: false, reason: 'already-removed' })
      await blockCard(tx, O(w), w.slug, w.card, { reason: 'r' }) // m3, text
      await archiveCard(tx, O(w), w.slug, w.card) // m4, no text
      await expectNothingWritten(tx, w, () => remove(tx, w, 4), { ok: false, reason: 'nothing-to-remove' })
    })
  })

  it('refuses everyone but the owner, with nothing written', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'text')
      await expectNothingWritten(tx, w, () => remove(tx, w, 2, w.reader), { ok: false, reason: 'forbidden' })
      await expectNothingWritten(tx, w, () => remove(tx, w, 2, w.agent.id), { ok: false, reason: 'forbidden' })
      await expectNothingWritten(tx, w, () => remove(tx, w, 2, w.stranger), { ok: false, reason: 'not-found' })
      expect((await entry(tx, w, 2)).body).toBe('text')
    })
  })

  it('refuses an unknown card, an unknown project, and a bad or unknown entry number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'text')
      await expectNothingWritten(tx, w, () => remove(tx, w, 2, w.owner, 77), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => removeEntryText(tx, O(w), 'no-such', w.card, 2), { ok: false, reason: 'not-found' })
      await expectNothingWritten(tx, w, () => remove(tx, w, 99), { ok: false, reason: 'invalid', fields: { entry: expect.any(String) } })
      for (const bad of [undefined, 0, 'x', -3, 1.2]) {
        await expectNothingWritten(tx, w, () => remove(tx, w, bad), { ok: false, reason: 'invalid', fields: { entry: 'Choose an entry' } })
      }
    })
  })
})
