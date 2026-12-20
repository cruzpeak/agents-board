import { desc, eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

// The rule for an agent's move (decision 17, SPEC section 5): a hand move by an agent carries a summary, what was verified, what
// was not verified and the next step. Since task A5 an agent that is a member of the project writes cards (decision 33), so
// every test here runs against the real code and a real agent member (`world().agent`), with nothing replaced. Without the
// `missingHandoffFields` call in `moveCard` this file fails.

import * as schema from '@/lib/db/schema'
import { approveCard, editCard, sendBackCard } from '@/lib/cards/data'
import { sql } from './helpers'
import { grantApprover } from './decisions-support'
import { auditRows, cardRow, inRollback, world } from './threads-support'
import { COMPLETE, mk, mv, state, stageKeyOf } from './workflow-support'

afterAll(async () => {
  await sql.end()
})

const FIELDS = { note: 'Moved it on', verified: 'Unit tests pass', notVerified: 'Not run on staging', nextStep: 'QA to check the form' }
const ALL = ['note', 'verified', 'notVerified', 'nextStep'] as const

describe('an agent writes cards: its hand moves need a handoff', () => {
  it('a move with none of the fields is refused with all four named, and nothing is written', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const agent = { id: w.agent.id }
      const n = await mk(tx, w, 'backlog')
      const before = await state(tx, w, n)
      expect(await mv(tx, w, n, { to: 'refining' }, agent)).toEqual({ ok: false, reason: 'handoff-incomplete', missing: [...ALL] })
      expect(await state(tx, w, n)).toEqual(before)
      expect(await auditRows(tx, w, 'card.move')).toEqual([])
    })
  })

  for (const field of ALL) {
    it(`a move that leaves out only "${field}" is refused naming it alone`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'backlog')
        const before = await state(tx, w, n)
        const texts = { ...FIELDS, [field]: undefined }
        expect(await mv(tx, w, n, { to: 'refining', ...texts }, { id: w.agent.id })).toEqual({ ok: false, reason: 'handoff-incomplete', missing: [field] })
        expect(await state(tx, w, n)).toEqual(before)
      })
    })
  }

  it('a field of only white space counts as missing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const before = await state(tx, w, n)
      expect(await mv(tx, w, n, { to: 'refining', ...FIELDS, verified: ' \r\n\t ', changesMade: 'x' }, { id: w.agent.id })).toEqual({
        ok: false,
        reason: 'handoff-incomplete',
        missing: ['verified'],
      })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })

  for (const ch of ['\u200B', '\u2060', '\u2800', '\u3164', '\u200E']) {
    it(`a field of only U+${ch.codePointAt(0)!.toString(16).toUpperCase()} counts as missing, in each of the four`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'backlog')
        const before = await state(tx, w, n)
        for (const field of ALL) {
          expect(await mv(tx, w, n, { to: 'refining', ...FIELDS, [field]: `${ch} ${ch}` }, { id: w.agent.id })).toEqual({ ok: false, reason: 'handoff-incomplete', missing: [field] })
        }
        expect(await state(tx, w, n)).toEqual(before)
        // A person's invisible-only text is stored as none, not refused.
        expect(await mv(tx, w, n, { to: 'refining', verified: ch })).toMatchObject({ ok: true })
      })
    })
  }

  it('a move with the four fields succeeds; "changes made" is optional; the texts are stored on the stage change', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'refining', ...FIELDS }, { id: w.agent.id })).toMatchObject({ ok: true })
      const c = await cardRow(tx, w, n)
      const [last] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.cardId, c.id)).orderBy(desc(schema.cardStageChanges.cardVersion)).limit(1)
      expect(last).toMatchObject({ kind: 'move', actorUserId: w.agent.id, note: FIELDS.note, verified: FIELDS.verified, notVerified: FIELDS.notVerified, nextStep: FIELDS.nextStep, changesMade: null })
      // With "changes made" too.
      expect(await mv(tx, w, n, { to: 'backlog', ...FIELDS, changesMade: 'Edited the form' }, { id: w.agent.id })).toMatchObject({ ok: true })
      const [again] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.cardId, c.id)).orderBy(desc(schema.cardStageChanges.cardVersion)).limit(1)
      expect(again).toMatchObject({ changesMade: 'Edited the form' })
      // The texts are not in the audit row.
      const rows = await auditRows(tx, w, 'card.move')
      expect(JSON.stringify(rows.map((r) => r.details))).not.toContain(FIELDS.verified)
    })
  })

  it('the same for a move back: refused without the fields, allowed with them', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const before = await state(tx, w, n)
      expect(await mv(tx, w, n, { to: 'backlog' }, { id: w.agent.id })).toEqual({ ok: false, reason: 'handoff-incomplete', missing: [...ALL] })
      expect(await state(tx, w, n)).toEqual(before)
      expect(await mv(tx, w, n, { to: 'backlog', ...FIELDS }, { id: w.agent.id })).toMatchObject({ ok: true })
      expect(await stageKeyOf(tx, w, n)).toBe('backlog')
    })
  })

  it('a move to the same stage is not asked for fields (nothing is written)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'backlog' }, { id: w.agent.id })).toMatchObject({ ok: true, value: { changed: false } })
    })
  })

  it('a stage that is not allowed is refused as not-allowed before the handoff is asked for', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'done' }, { id: w.agent.id })).toMatchObject({ ok: false, reason: 'not-allowed' })
    })
  })

  it("the agent's return to Refining by an edit is not asked for fields", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'ready')
      const c = await cardRow(tx, w, n)
      expect(await editCard(tx, { id: w.agent.id }, w.slug, n, c.version, { ...COMPLETE, title: 'Edited', confirmReturn: 'on' })).toMatchObject({ ok: true, value: { returned: true } })
      expect(await stageKeyOf(tx, w, n)).toBe('refining')
    })
  })

  it('an agent that holds the Approver role still cannot approve or send back (only the check on people refuses it)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await grantApprover(tx, w, w.agent.id)
      const n = await mk(tx, w, 'awaiting-approval')
      const v = (await cardRow(tx, w, n)).version
      const before = await state(tx, w, n)
      expect(await approveCard(tx, { id: w.agent.id }, w.slug, n, v)).toEqual({ ok: false, reason: 'not-approver' })
      expect(await sendBackCard(tx, { id: w.agent.id }, w.slug, n, v, { reason: 'No' })).toEqual({ ok: false, reason: 'not-approver' })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })

  it("a person's move needs none of the fields", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'refining' })).toMatchObject({ ok: true })
      const c = await cardRow(tx, w, n)
      const [last] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.cardId, c.id)).orderBy(desc(schema.cardStageChanges.cardVersion)).limit(1)
      expect(last).toMatchObject({ note: null, verified: null, notVerified: null, changesMade: null, nextStep: null })
    })
  })

  it('a person who is not the owner is forbidden, with nothing written', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const before = await state(tx, w, n)
      expect(await mv(tx, w, n, { to: 'refining', ...FIELDS }, { id: w.reader })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await state(tx, w, n)).toEqual(before)
    })
  })
})
