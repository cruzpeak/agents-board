import { desc, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { approveCard, editCard, sendBackCard } from '@/lib/cards/data'
import { dbFailure } from '@/lib/projects/data'
import { loadThread } from '@/lib/threads/data'
import { sql } from './helpers'
import { O, auditRows, cardRow, inRollback, world, type Tx, type World } from './threads-support'
import { COMPLETE, mk, mv, state } from './workflow-support'

// The four handoff texts of a move (verified, not verified, changes made, next step) beside its summary (`note`).

afterAll(async () => {
  await sql.end()
})

const FIELDS = ['verified', 'notVerified', 'changesMade', 'nextStep'] as const
const COLUMN = { verified: 'verified', notVerified: 'not_verified', changesMade: 'changes_made', nextStep: 'next_step' } as const

async function lastChange(tx: Tx, w: World, n: number) {
  const c = await cardRow(tx, w, n)
  const [row] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.cardId, c.id)).orderBy(desc(schema.cardStageChanges.cardVersion)).limit(1)
  return row!
}

describe('a move with handoff texts', () => {
  it('stores all five on the stage change, and the thread returns them on the handoff', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const texts = { note: 'Summary', verified: 'Ran the tests', notVerified: 'Staging', changesMade: 'Edited a form', nextStep: 'Review it' }
      const moved = await mv(tx, w, n, { to: 'refining', ...texts })
      expect(moved).toMatchObject({ ok: true })
      expect(await lastChange(tx, w, n)).toMatchObject(texts)
      const page = await loadThread(tx, O(w), w.slug, n)
      if (!page.ok) throw new Error('could not read the thread')
      expect(page.value.entries.at(-1)!.handoff).toMatchObject({ kind: 'move', ...texts })
    })
  })

  it('stores nulls when there are none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'refining' })).toMatchObject({ ok: true })
      expect(await lastChange(tx, w, n)).toMatchObject({ note: null, verified: null, notVerified: null, changesMade: null, nextStep: null })
    })
  })

  it('treats empty and whitespace-only texts as none, normalises line breaks and trims the ends', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'refining', verified: '  \r\n ', notVerified: '', changesMade: ' one\r\ntwo\rthree ', nextStep: '\t' })).toMatchObject({ ok: true })
      expect(await lastChange(tx, w, n)).toMatchObject({ verified: null, notVerified: null, changesMade: 'one\ntwo\nthree', nextStep: null })
    })
  })

  for (const field of FIELDS) {
    it(`${field}: 5000 characters are accepted and 5001 are refused as invalid on that field, with nothing written`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'backlog')
        const before = await state(tx, w, n)
        expect(await mv(tx, w, n, { to: 'refining', [field]: 'x'.repeat(5001) })).toEqual({ ok: false, reason: 'invalid', fields: { [field]: 'Use 5000 characters or fewer' } })
        expect(await state(tx, w, n)).toEqual(before)
        expect(await mv(tx, w, n, { to: 'refining', [field]: 'x'.repeat(5000) })).toMatchObject({ ok: true })
        expect((await lastChange(tx, w, n))[field]).toHaveLength(5000)
      })
    })

    it(`${field}: control characters are refused as invalid on that field`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'backlog')
        const before = await state(tx, w, n)
        expect(await mv(tx, w, n, { to: 'refining', [field]: 'a\u0007b' })).toEqual({ ok: false, reason: 'invalid', fields: { [field]: 'Remove the control characters' } })
        expect(await state(tx, w, n)).toEqual(before)
      })
    })

    it(`${field}: the database refuses 5001 characters too (card_stage_changes_${COLUMN[field]}_check)`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'backlog')
        const c = await cardRow(tx, w, n)
        const attempt = tx.transaction(async (inner) => {
          await inner.execute(dsql`
            insert into public.card_stage_changes (card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, card_version, ${dsql.raw(COLUMN[field])})
            values (${c.id}, ${w.id}, ${c.stageId}, ${c.stageId}, ${w.owner}, 'move', 99, ${'x'.repeat(5001)})`)
        })
        await expect(attempt).rejects.toSatisfy((e: unknown) => dbFailure(e).constraint === `card_stage_changes_${COLUMN[field]}_check`)
      })
    })
  }

  it('the summary keeps its own limit of 2000', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'refining', note: 'x'.repeat(2001) })).toEqual({ ok: false, reason: 'invalid', fields: { note: 'Use 2000 characters or fewer' } })
      expect(await mv(tx, w, n, { to: 'refining', note: 'x'.repeat(2000) })).toMatchObject({ ok: true })
    })
  })

  it('none of the texts is in the audit row, and the details are the same as before', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      expect(await mv(tx, w, n, { to: 'refining', note: 'SUMMARY-X', verified: 'VERIFIED-X', notVerified: 'NOTVERIFIED-X', changesMade: 'CHANGES-X', nextStep: 'NEXT-X' })).toMatchObject({ ok: true })
      const [row] = await auditRows(tx, w, 'card.move')
      expect(Object.keys(row!.details as object).sort()).toEqual(['entry', 'from', 'number', 'to', 'version'])
      expect(JSON.stringify(row)).not.toMatch(/-X/)
    })
  })

  it('approve, send back, create and the return by an edit store none of them', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const a = await mk(tx, w, 'awaiting-approval')
      const b = await mk(tx, w, 'awaiting-approval')
      const c = await mk(tx, w, 'ready')
      expect(await approveCard(tx, O(w), w.slug, a, (await cardRow(tx, w, a)).version)).toMatchObject({ ok: true })
      expect(await sendBackCard(tx, O(w), w.slug, b, (await cardRow(tx, w, b)).version, { reason: 'No' })).toMatchObject({ ok: true })
      expect(await editCard(tx, O(w), w.slug, c, (await cardRow(tx, w, c)).version, { ...COMPLETE, title: 'Edited', confirmReturn: 'on' })).toMatchObject({ ok: true, value: { returned: true } })
      const rows = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.projectId, w.id))
      expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(['create', 'approve', 'send_back', 'edit_return']))
      expect(rows.every((r) => r.verified === null && r.notVerified === null && r.changesMade === null && r.nextStep === null)).toBe(true)
    })
  })
})
