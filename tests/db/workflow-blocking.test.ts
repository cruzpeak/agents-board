import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { approveCard, blockCard, editCard, sendBackCard } from '@/lib/cards/data'
import { openBlockers } from '@/lib/cards/open-items'
import { answerQuestion, withdrawQuestion, removeEntryText } from '@/lib/threads/data'
import { sql } from './helpers'
import { decide } from './decisions-support'
import { O, cardRow, entriesOf, inRollback, world, type Tx, type World } from './threads-support'
import { COMPLETE, ask, blocker, mk, mv, put, stageId, stageKeyOf, state } from './workflow-support'

// Blocking questions refuse forward moves (decision 19). "Forward" is the target stage's `position` strictly above the
// source's, "open blocking" is an entry of the card with `blocking and closed_at is null and removed_at is null`. Every
// refusal is checked FIRST by its exact value, then the database is checked for nothing written (`state`).

afterAll(async () => {
  await sql.end()
})

const open = (...numbers: number[]) => numbers.map((number) => ({ number, kind: 'question' as const }))
const isOpen = async (tx: Tx, w: World, number: number, entry: number) => {
  const e = (await entriesOf(tx, w, number)).find((x) => x.number === entry)!
  return e.closedAt === null && e.removedAt === null
}

/** A card in `from` with a blocking question, and the move refused with the question named; nothing is written. */
async function refusedMove(tx: Tx, w: World, from: string, to: string) {
  const n = await mk(tx, w, from)
  const q = await blocker(tx, w, n)
  const before = await state(tx, w, n)
  expect(await mv(tx, w, n, { to })).toEqual({ ok: false, reason: 'blocking-open', open: open(q) })
  expect(await state(tx, w, n)).toEqual(before)
  expect(await isOpen(tx, w, n, q)).toBe(true)
  return { n, q }
}

describe('a blocking question refuses every forward move', () => {
  const FORWARD: [string, string][] = [
    ['backlog', 'refining'],
    ['refining', 'awaiting-approval'],
    ['ready', 'in-development'],
    ['in-development', 'in-review'],
    ['in-review', 'qa-on-pre'],
    ['qa-on-pre', 'done'],
  ]
  for (const [from, to] of FORWARD) {
    it(`${from} to ${to}`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        await refusedMove(tx, w, from, to)
      })
    })
  }

  it('also a jump over stages, between approved ones (ready to done)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await refusedMove(tx, w, 'ready', 'done')
    })
  })

  it('"Approve" is refused with the action named', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'awaiting-approval')
      const q = await blocker(tx, w, n)
      const before = await state(tx, w, n)
      expect(await approveCard(tx, O(w), w.slug, n, before.version)).toEqual({ ok: false, reason: 'blocking-open', open: open(q), action: 'approve' })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })

  it('names two blockers, in entry order', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const a = await blocker(tx, w, n)
      await ask(tx, w, n, { blocking: false })
      const b = await blocker(tx, w, n)
      const before = await state(tx, w, n)
      expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toEqual({ ok: false, reason: 'blocking-open', open: open(a, b) })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })

  it('a blocking Decision is caught with no change to the rule, and named as a Decision', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const number = await decide(tx, w, n, { blocking: true })
      expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toEqual({ ok: false, reason: 'blocking-open', open: [{ number, kind: 'decision' }] })
    })
  })
})

describe('a move that is not forward leaves the question open', () => {
  /** A card in `from` with a blocking question; `run` moves it back; the move succeeds and the question is still open. */
  async function allowed(from: string, run: (tx: Tx, w: World, n: number) => Promise<{ ok: boolean }>, to: string) {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, from)
      const q = await blocker(tx, w, n)
      const r = await run(tx, w, n)
      expect(r.ok).toBe(true)
      expect(await stageKeyOf(tx, w, n)).toBe(to)
      expect(await isOpen(tx, w, n, q)).toBe(true)
      expect(await openBlockers(tx, (await cardRow(tx, w, n)).id)).toEqual(open(q))
    })
  }

  it('Refining to Backlog', () => allowed('refining', (tx, w, n) => mv(tx, w, n, { to: 'backlog' }), 'backlog'))
  it('Awaiting approval to Refining by hand', () => allowed('awaiting-approval', (tx, w, n) => mv(tx, w, n, { to: 'refining' }), 'refining'))
  it('send back', () =>
    allowed('awaiting-approval', async (tx, w, n) => sendBackCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version, { reason: 'Not clear' }), 'refining'))
  it('Ready to Refining (the approval is cleared)', async () => {
    await allowed('ready', (tx, w, n) => mv(tx, w, n, { to: 'refining' }), 'refining')
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'ready')
      await blocker(tx, w, n)
      await mv(tx, w, n, { to: 'refining' })
      const c = await cardRow(tx, w, n)
      expect([c.approvedByUserId, c.approvedAt, c.approvedVersion]).toEqual([null, null, null])
    })
  })
  it('Done to In review', () => allowed('done', (tx, w, n) => mv(tx, w, n, { to: 'in-review' }), 'in-review'))
  it('In development to Ready, backwards between approved stages', () => allowed('in-development', (tx, w, n) => mv(tx, w, n, { to: 'ready' }), 'ready'))
  it('the return to Refining by an edit of an approved card, confirmed', () =>
    allowed('in-development', async (tx, w, n) => editCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version, { ...COMPLETE, title: 'New', confirmReturn: 'on' }), 'refining'))
  it('an edit in Awaiting approval that empties a checklist field', () =>
    allowed('awaiting-approval', async (tx, w, n) => editCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version, { ...COMPLETE, problem: '' }), 'refining'))

  it('a move to the same stage is changed: false, not a refusal', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      await blocker(tx, w, n)
      const before = await state(tx, w, n)
      expect(await mv(tx, w, n, { to: 'refining' })).toEqual({ ok: true, value: { number: n, version: before.version, changed: false } })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })
})

describe('what does not block', () => {
  it('a question that is not blocking', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const q = await ask(tx, w, n, { blocking: false })
      expect(await mv(tx, w, n, { to: 'refining' })).toMatchObject({ ok: true })
      expect(await isOpen(tx, w, n, q)).toBe(true)
    })
  })

  it('the Blocked flag alone', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await blockCard(tx, O(w), w.slug, n, { reason: 'Waiting' })).toMatchObject({ ok: true })
      expect(await mv(tx, w, n, { to: 'refining' })).toMatchObject({ ok: true })
    })
  })

  it('a blocking question on another card of the same project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const a = await mk(tx, w, 'backlog')
      const b = await mk(tx, w, 'backlog')
      await blocker(tx, w, b)
      expect(await mv(tx, w, a, { to: 'refining' })).toMatchObject({ ok: true })
    })
  })

  for (const how of ['answered', 'withdrawn', 'text removed'] as const) {
    it(`a blocking question that was ${how} stops blocking, and closing it lifts the refusal`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'refining')
        const q = await blocker(tx, w, n)
        const before = await state(tx, w, n)
        expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toEqual({ ok: false, reason: 'blocking-open', open: open(q) })
        expect(await state(tx, w, n)).toEqual(before)
        const closed =
          how === 'answered'
            ? await answerQuestion(tx, O(w), w.slug, n, { question: q, body: 'Yes' })
            : how === 'withdrawn'
              ? await withdrawQuestion(tx, O(w), w.slug, n, q)
              : await removeEntryText(tx, O(w), w.slug, n, q)
        expect(closed.ok).toBe(true)
        expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toMatchObject({ ok: true })
        expect(await stageKeyOf(tx, w, n)).toBe('awaiting-approval')
      })
    })
  }

  it('answering lifts the refusal of an approval too', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'awaiting-approval')
      const q = await blocker(tx, w, n)
      expect((await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).ok).toBe(false)
      expect((await answerQuestion(tx, O(w), w.slug, n, { question: q, body: 'Yes' })).ok).toBe(true)
      expect(await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).toMatchObject({ ok: true })
      expect(await stageKeyOf(tx, w, n)).toBe('ready')
    })
  })
})

describe('forward means a higher position, not the order of the keys', () => {
  it('with two stages swapped, the move that is now backward is allowed and the other direction is refused', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      // backlog 0 and refining 1 become refining 0 and backlog 1.
      await tx.update(schema.projectStages).set({ position: 1 }).where(eq(schema.projectStages.id, await stageId(tx, w, 'backlog')))
      await tx.update(schema.projectStages).set({ position: 0 }).where(eq(schema.projectStages.id, await stageId(tx, w, 'refining')))
      const inRefining = await mk(tx, w, 'refining')
      const q1 = await blocker(tx, w, inRefining)
      const before = await state(tx, w, inRefining)
      expect(await mv(tx, w, inRefining, { to: 'backlog' })).toEqual({ ok: false, reason: 'blocking-open', open: open(q1) })
      expect(await state(tx, w, inRefining)).toEqual(before)
      const inBacklog = await mk(tx, w, 'backlog')
      await blocker(tx, w, inBacklog)
      expect(await mv(tx, w, inBacklog, { to: 'refining' })).toMatchObject({ ok: true })
    })
  })

  it('stages with the same position are not forward', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.update(schema.projectStages).set({ position: 0 }).where(eq(schema.projectStages.id, await stageId(tx, w, 'refining')))
      const n = await mk(tx, w, 'backlog')
      await blocker(tx, w, n)
      expect(await mv(tx, w, n, { to: 'refining' })).toMatchObject({ ok: true })
    })
  })
})

describe('order of checks', () => {
  it('a blocker and a full Refining: blocking-open', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.update(schema.projectStages).set({ wipLimit: 1 }).where(eq(schema.projectStages.id, await stageId(tx, w, 'refining')))
      await mk(tx, w, 'refining')
      const n = await mk(tx, w, 'backlog')
      const q = await blocker(tx, w, n)
      expect(await mv(tx, w, n, { to: 'refining' })).toEqual({ ok: false, reason: 'blocking-open', open: open(q) })
      await answerQuestion(tx, O(w), w.slug, n, { question: q, body: 'Yes' })
      expect(await mv(tx, w, n, { to: 'refining' })).toMatchObject({ ok: false, reason: 'refining-full' })
    })
  })

  it('a blocker and an incomplete checklist: blocking-open', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining', { problem: '' })
      const q = await blocker(tx, w, n)
      expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toEqual({ ok: false, reason: 'blocking-open', open: open(q) })
      await withdrawQuestion(tx, O(w), w.slug, n, q)
      expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toMatchObject({ ok: false, reason: 'not-ready' })
    })
  })

  it('a blocker and an incomplete checklist on approval: blocking-open before not-ready', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'awaiting-approval', { problem: '' })
      const q = await blocker(tx, w, n)
      expect(await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).toEqual({ ok: false, reason: 'blocking-open', open: open(q), action: 'approve' })
    })
  })

  it('a stale approval with a blocker is stale', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'awaiting-approval')
      await blocker(tx, w, n)
      const version = (await cardRow(tx, w, n)).version
      expect(await approveCard(tx, O(w), w.slug, n, version - 1)).toEqual({ ok: false, reason: 'stale', currentVersion: version })
    })
  })

  it('stage-changed and not-allowed come before blocking-open', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      await blocker(tx, w, n)
      const { moveCard } = await import('@/lib/cards/data')
      expect(await moveCard(tx, O(w), w.slug, n, { from: 'refining', to: 'done' })).toMatchObject({ ok: false, reason: 'stage-changed', current: 'backlog' })
      expect(await mv(tx, w, n, { to: 'done' })).toMatchObject({ ok: false, reason: 'not-allowed' })
      expect(await mv(tx, w, n, { to: 'ready' })).toMatchObject({ ok: false, reason: 'not-allowed' })
    })
  })

  it('approval of a card that is not awaiting approval is not-allowed even with a blocker', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      await blocker(tx, w, n)
      expect(await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).toMatchObject({ ok: false, reason: 'not-allowed', action: 'approve' })
    })
  })
})

describe('the blocking question of a card read from the board and the card page', () => {
  it('both show the same blockers as the rule', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      await put(tx, w, n, 'refining')
      const q = await blocker(tx, w, n)
      const { listBoard, getCard } = await import('@/lib/cards/data')
      const board = await listBoard(tx, O(w), w.slug)
      const card = await getCard(tx, O(w), w.slug, n)
      if (!board.ok || !card.ok) throw new Error('read failed')
      const onBoard = board.value.flatMap((s) => s.cards).find((c) => c.number === n)!
      expect(onBoard.blockingOpen).toEqual([q])
      expect(card.value.openBlocking).toEqual(open(q))
      expect(card.value.openBlocking).toEqual(await openBlockers(tx, (await cardRow(tx, w, n)).id))
    })
  })
})
