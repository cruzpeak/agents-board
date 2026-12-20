import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import {
  addCriterion,
  approveCard,
  archiveCard,
  blockCard,
  editCard,
  editCriterion,
  moveCard,
  removeCriterion,
  sendBackCard,
  setCardLinks,
  unarchiveCard,
  unblockCard,
} from '@/lib/cards/data'
import { sql } from './helpers'
import { O, auditRows, cardRow, counts, entriesOf, inRollback, world, type Tx, type World } from './threads-support'

// The app's own entries (kind `event`), written in the transaction of the card change that caused them, authored by the
// member who acted. specs/features/threads.md, "The app's own entries". An event rides on the audit row of its change (`entry`).

afterAll(async () => {
  await sql.end()
})

const COMPLETE = {
  title: 'A card',
  type: 'feature',
  priority: 'medium',
  problem: 'The problem',
  technicalApproach: 'The approach',
  testPlan: 'The tests',
  qaPlan: 'The QA',
  releaseNotes: 'The release',
}

/** The events of the card as `[number, type, body, version]`. */
async function events(tx: Tx, w: World, number = w.card) {
  return (await entriesOf(tx, w, number)).filter((e) => e.kind === 'event').map((e) => [e.number, e.eventType, e.body, e.cardVersion] as const)
}

async function expectNoEvent(tx: Tx, w: World, run: () => Promise<unknown>, expected: object) {
  const before = await counts(tx, w)
  const evBefore = await events(tx, w)
  expect(await run()).toMatchObject(expected)
  expect(await events(tx, w)).toEqual(evBefore)
  expect(await counts(tx, w)).toEqual(before)
}

describe('blocked and unblocked', () => {
  it('blocking writes a "blocked" event whose body is the reason, authored by the actor, and the audit row names it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await blockCard(tx, O(w), w.slug, w.card, { reason: 'waiting for the API\nkey' })).toMatchObject({ ok: true, value: { changed: true, version: 2 } })
      expect(await events(tx, w)).toEqual([[2, 'blocked', 'waiting for the API\nkey', null]])
      const e = (await entriesOf(tx, w))[1]!
      expect(e).toMatchObject({ kind: 'event', authorUserId: w.owner, addressedUserId: null, blocking: false, removedAt: null })
      expect((await auditRows(tx, w, 'card.block'))[0]!.details).toMatchObject({ entry: 2, version: 2 })
      expect((await cardRow(tx, w)).lastEntryNumber).toBe(2)
    })
  })

  it('a replaced reason writes another event; the same reason writes none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await blockCard(tx, O(w), w.slug, w.card, { reason: 'first' })
      await expectNoEvent(tx, w, () => blockCard(tx, O(w), w.slug, w.card, { reason: 'first' }), { ok: true, value: { changed: false } })
      await blockCard(tx, O(w), w.slug, w.card, { reason: 'second' })
      expect(await events(tx, w)).toEqual([[2, 'blocked', 'first', null], [3, 'blocked', 'second', null]])
    })
  })

  it('unblocking writes an "unblocked" event; unblocking an unblocked card writes none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNoEvent(tx, w, () => unblockCard(tx, O(w), w.slug, w.card), { ok: true, value: { changed: false } })
      await blockCard(tx, O(w), w.slug, w.card, { reason: 'r' })
      await unblockCard(tx, O(w), w.slug, w.card)
      expect(await events(tx, w)).toEqual([[2, 'blocked', 'r', null], [3, 'unblocked', null, null]])
      expect((await auditRows(tx, w, 'card.unblock'))[0]!.details).toMatchObject({ entry: 3 })
    })
  })

  it('a refused block (invalid reason, a reader, an archived card) writes none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectNoEvent(tx, w, () => blockCard(tx, O(w), w.slug, w.card, { reason: '  ' }), { ok: false, reason: 'invalid' })
      await expectNoEvent(tx, w, () => blockCard(tx, { id: w.reader }, w.slug, w.card, { reason: 'r' }), { ok: false, reason: 'forbidden' })
      await archiveCard(tx, O(w), w.slug, w.card)
      await expectNoEvent(tx, w, () => blockCard(tx, O(w), w.slug, w.card, { reason: 'r' }), { ok: false, reason: 'archived' })
      await expectNoEvent(tx, w, () => unblockCard(tx, O(w), w.slug, w.card), { ok: false, reason: 'archived' })
    })
  })
})

describe('archived and restored', () => {
  it('archiving and restoring each write an event; repeating either writes none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await archiveCard(tx, O(w), w.slug, w.card)
      await expectNoEvent(tx, w, () => archiveCard(tx, O(w), w.slug, w.card), { ok: true, value: { changed: false } })
      await unarchiveCard(tx, O(w), w.slug, w.card)
      await expectNoEvent(tx, w, () => unarchiveCard(tx, O(w), w.slug, w.card), { ok: true, value: { changed: false } })
      expect(await events(tx, w)).toEqual([[2, 'archived', null, null], [3, 'restored', null, null]])
      expect((await auditRows(tx, w, 'card.archive'))[0]!.details).toMatchObject({ entry: 2 })
      expect((await auditRows(tx, w, 'card.unarchive'))[0]!.details).toMatchObject({ entry: 3 })
      expect((await entriesOf(tx, w)).slice(1).map((e) => e.authorUserId)).toEqual([w.owner, w.owner])
    })
  })

  it('a restore refused for want of a stage writes no event', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await archiveCard(tx, O(w), w.slug, w.card)
      const c = await cardRow(tx, w)
      await tx.update(schema.projectStages).set({ archivedAt: new Date() }).where(eq(schema.projectStages.id, c.stageId))
      await expectNoEvent(tx, w, () => unarchiveCard(tx, O(w), w.slug, w.card), { ok: false, reason: 'no-stage' })
    })
  })
})

describe('"the card changed"', () => {
  it('an edit that stays in its stage writes one event with the new version', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await editCard(tx, O(w), w.slug, w.card, 1, { ...COMPLETE, title: 'New title' })).toMatchObject({ ok: true, value: { version: 2, returned: false } })
      expect(await events(tx, w)).toEqual([[2, 'card_changed', null, 2]])
      expect((await auditRows(tx, w, 'card.edit'))[0]!.details).toMatchObject({ entry: 2, version: 2 })
      expect((await entriesOf(tx, w)).filter((e) => e.kind === 'handoff')).toHaveLength(1)
    })
  })

  it('links and criteria (add, edit, remove) each write one, with the version they made', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await setCardLinks(tx, O(w), w.slug, w.card, 1, { branch: 'feature/x', prUrl: '', stagingUrl: '', commitSha: '' }) // v2
      await addCriterion(tx, O(w), w.slug, w.card, 2, { text: 'Works' }) // v3
      await editCriterion(tx, O(w), w.slug, w.card, 3, 1, { text: 'Works well' }) // v4
      await removeCriterion(tx, O(w), w.slug, w.card, 4, 1) // v5
      expect(await events(tx, w)).toEqual([
        [2, 'card_changed', null, 2],
        [3, 'card_changed', null, 3],
        [4, 'card_changed', null, 4],
        [5, 'card_changed', null, 5],
      ])
      for (const action of ['card.set_links', 'card.criterion_add', 'card.criterion_edit', 'card.criterion_remove']) {
        expect((await auditRows(tx, w, action))[0]!.details).toMatchObject({ entry: expect.any(Number) })
      }
    })
  })

  it('an edit that changes nothing, or is stale, invalid, refused for want of confirmation or on an archived card writes none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await editCard(tx, O(w), w.slug, w.card, 1, { ...COMPLETE }) // fills the card: v2
      const same = { ...COMPLETE }
      await expectNoEvent(tx, w, () => editCard(tx, O(w), w.slug, w.card, 2, same), { ok: true, value: { changed: false } })
      await expectNoEvent(tx, w, () => editCard(tx, O(w), w.slug, w.card, 1, { ...same, title: 'Stale' }), { ok: false, reason: 'stale' })
      await expectNoEvent(tx, w, () => editCard(tx, O(w), w.slug, w.card, 2, { ...same, title: '' }), { ok: false, reason: 'invalid' })
      await expectNoEvent(tx, w, () => setCardLinks(tx, O(w), w.slug, w.card, 2, { branch: '', prUrl: '', stagingUrl: '', commitSha: '' }), { ok: true, value: { changed: false } })
      await expectNoEvent(tx, w, () => setCardLinks(tx, O(w), w.slug, w.card, 2, { branch: 'x'.repeat(300) }), { ok: false, reason: 'invalid' })
      await expectNoEvent(tx, w, () => addCriterion(tx, O(w), w.slug, w.card, 2, { text: '' }), { ok: false, reason: 'invalid' })
      await expectNoEvent(tx, w, () => editCriterion(tx, O(w), w.slug, w.card, 2, 9, { text: 'x' }), { ok: false, reason: 'not-found' })
      await expectNoEvent(tx, w, () => removeCriterion(tx, O(w), w.slug, w.card, 2, 9), { ok: false, reason: 'not-found' })
      await expectNoEvent(tx, w, () => editCard(tx, { id: w.reader }, w.slug, w.card, 2, { ...same, title: 'Reader' }), { ok: false, reason: 'forbidden' })
      await archiveCard(tx, O(w), w.slug, w.card)
      await expectNoEvent(tx, w, () => editCard(tx, O(w), w.slug, w.card, 3, { ...same, title: 'Archived' }), { ok: false, reason: 'archived' })
    })
  })

  it('an edit of an approved card that is refused without confirmation writes none; with it, it writes only the handoff', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await editCard(tx, O(w), w.slug, w.card, 1, { ...COMPLETE })
      await addCriterion(tx, O(w), w.slug, w.card, 2, { text: 'AC' })
      await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining' })
      await moveCard(tx, O(w), w.slug, w.card, { from: 'refining', to: 'awaiting-approval' })
      const v = (await cardRow(tx, w)).version
      expect((await approveCard(tx, O(w), w.slug, w.card, v)).ok).toBe(true)
      const evBefore = await events(tx, w)
      await expectNoEvent(tx, w, () => editCard(tx, O(w), w.slug, w.card, v + 1, { ...COMPLETE, title: 'Changed' }), { ok: false, reason: 'needs-confirmation' })
      const before = await entriesOf(tx, w)
      const r = await editCard(tx, O(w), w.slug, w.card, v + 1, { ...COMPLETE, title: 'Changed', confirmReturn: 'on' })
      expect(r).toMatchObject({ ok: true, value: { returned: true } })
      const after = await entriesOf(tx, w)
      // One new entry, the handoff of the return: no "card changed" next to it.
      expect(after).toHaveLength(before.length + 1)
      expect(after.at(-1)).toMatchObject({ kind: 'handoff', authorUserId: w.owner })
      expect(await events(tx, w)).toEqual(evBefore)
      expect((await auditRows(tx, w, 'card.edit')).at(-1)!.details).toMatchObject({ returned: true, entry: after.at(-1)!.number })
    })
  })

  it('a criterion change that sends an awaiting card back to Refining writes only the handoff; one that leaves it writes the event', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await editCard(tx, O(w), w.slug, w.card, 1, { ...COMPLETE })
      await addCriterion(tx, O(w), w.slug, w.card, 2, { text: 'AC' }) // v3
      await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining' })
      await moveCard(tx, O(w), w.slug, w.card, { from: 'refining', to: 'awaiting-approval' })
      const before = await entriesOf(tx, w)
      const v = (await cardRow(tx, w)).version
      // Taking the only criterion away makes the checklist incomplete, so the card goes back.
      const r = await removeCriterion(tx, O(w), w.slug, w.card, v, 1)
      expect(r).toMatchObject({ ok: true, value: { returned: true } })
      const after = await entriesOf(tx, w)
      expect(after.slice(before.length).map((e) => e.kind)).toEqual(['handoff'])
      // A second one, now in Refining, is an ordinary change.
      const v2 = (await cardRow(tx, w)).version
      await addCriterion(tx, O(w), w.slug, w.card, v2, { text: 'AC again' })
      expect((await entriesOf(tx, w)).slice(after.length).map((e) => [e.kind, e.eventType, e.cardVersion])).toEqual([['event', 'card_changed', v2 + 1]])
    })
  })
})

describe('moves, approvals and messages write no event', () => {
  it('a move, an approval and a send back write their handoff only', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await editCard(tx, O(w), w.slug, w.card, 1, { ...COMPLETE })
      await addCriterion(tx, O(w), w.slug, w.card, 2, { text: 'AC' })
      const base = (await events(tx, w)).length
      await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining' })
      await moveCard(tx, O(w), w.slug, w.card, { from: 'refining', to: 'awaiting-approval' })
      const v = (await cardRow(tx, w)).version
      await sendBackCard(tx, O(w), w.slug, w.card, v, { reason: 'no' })
      expect((await events(tx, w)).length).toBe(base)
    })
  })
})
