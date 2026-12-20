import { afterAll, describe, expect, it } from 'vitest'
import { approveCard } from '@/lib/cards/data'
import { openBlockers } from '@/lib/cards/open-items'
import { refusalMessage } from '@/lib/cards/messages'
import { pickOption, removeEntryText, withdrawDecision } from '@/lib/threads/data'
import { sql } from './helpers'
import { decide } from './decisions-support'
import { O, cardRow, inRollback, world, type Tx, type World } from './threads-support'
import { ask, mk, mv, stageKeyOf, state } from './workflow-support'

// A blocking Decision refuses every forward move and the approval, like a blocking question, with its own words. A move back is
// allowed. A pick, a withdrawal or the removal of its text lets the card go on (specs/features/threads.md, "Decisions").

afterAll(async () => {
  await sql.end()
})

type Resolve = (tx: Tx, w: World, n: number, d: number) => Promise<{ ok: boolean }>
const open = (...numbers: number[]) => numbers.map((number) => ({ number, kind: 'decision' as const }))

describe('a blocking Decision', () => {
  it('refuses Send for approval, names the Decision, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const d = await decide(tx, w, n, { blocking: true })
      const before = await state(tx, w, n)
      const r = await mv(tx, w, n, { to: 'awaiting-approval' })
      expect(r).toEqual({ ok: false, reason: 'blocking-open', open: open(d) })
      expect(refusalMessage({ ok: false, reason: 'blocking-open', open: open(d) })).toContain('Decision')
      expect(await state(tx, w, n)).toEqual(before)
    })
  })

  it('refuses Approve with the action named', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'awaiting-approval')
      const d = await decide(tx, w, n, { blocking: true })
      const before = await state(tx, w, n)
      expect(await approveCard(tx, O(w), w.slug, n, before.version)).toEqual({ ok: false, reason: 'blocking-open', open: open(d), action: 'approve' })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })

  it('names a question and a Decision together, in entry order', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const q = await ask(tx, w, n, { blocking: true })
      const d = await decide(tx, w, n, { blocking: true })
      expect(await mv(tx, w, n, { to: 'awaiting-approval' })).toEqual({
        ok: false,
        reason: 'blocking-open',
        open: [{ number: q, kind: 'question' }, { number: d, kind: 'decision' }],
      })
    })
  })

  it('a Decision that does not block lets the card move', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      await decide(tx, w, n, { blocking: false })
      expect((await mv(tx, w, n, { to: 'awaiting-approval' })).ok).toBe(true)
    })
  })

  it('a move back is allowed and the Decision stays open', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const d = await decide(tx, w, n, { blocking: true })
      expect((await mv(tx, w, n, { to: 'backlog' })).ok).toBe(true)
      expect(await stageKeyOf(tx, w, n)).toBe('backlog')
      expect(await openBlockers(tx, (await cardRow(tx, w, n)).id)).toEqual(open(d))
    })
  })

  const RESOLVERS: [string, Resolve][] = [
    ['a pick', (tx, w, n, d) => pickOption(tx, O(w), w.slug, n, { decision: d, option: 1 })],
    ['a withdrawal', (tx, w, n, d) => withdrawDecision(tx, O(w), w.slug, n, d)],
    ['the removal of its text', (tx, w, n, d) => removeEntryText(tx, O(w), w.slug, n, d)],
  ]
  for (const [name, resolve] of RESOLVERS) {
    it(`${name} lets the card move forward, and Send for approval and Approve work`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'refining')
        const d = await decide(tx, w, n, { blocking: true })
        expect((await mv(tx, w, n, { to: 'awaiting-approval' })).ok).toBe(false)
        expect((await resolve(tx, w, n, d)).ok).toBe(true)
        expect(await openBlockers(tx, (await cardRow(tx, w, n)).id)).toEqual([])
        expect((await mv(tx, w, n, { to: 'awaiting-approval' })).ok).toBe(true)
        expect(await stageKeyOf(tx, w, n)).toBe('awaiting-approval')
        const again = await decide(tx, w, n, { blocking: true })
        expect(await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).toMatchObject({ ok: false, reason: 'blocking-open' })
        await resolve(tx, w, n, again)
        expect(await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).toMatchObject({ ok: true })
      })
    })
  }
})
