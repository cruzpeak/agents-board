import { eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard } from '@/lib/cards/data'
import {
  answerQuestion,
  cardStamp,
  loadThread,
  openDecision,
  pickOption,
  postComment,
  removeEntryText,
  withdrawDecision,
  withdrawQuestion,
} from '@/lib/threads/data'
import { sql } from './helpers'
import { OPTIONS, decide, decisionInput, dropApprover, entryRow, optionsOf } from './decisions-support'
import { O, auditRows, cardRow, counts, entriesOf, inRollback, tagsOf, world, type Tx } from './threads-support'
import { ask } from './workflow-support'

// Decisions in the data layer (lib/threads/data.ts, specs/features/threads.md "Decisions"): asking, picking, withdrawing, removing the text,
// reading, and the refusals in the order the data layer checks them: input, access, the card, archived, then the rule.

afterAll(async () => {
  await sql.end()
})

describe('openDecision', () => {
  it('writes the entry, its options, the tags of the context and one audit row, in one transaction', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const before = await counts(tx, w)
      const r = await openDecision(tx, O(w), w.slug, w.card, decisionInput({ context: 'Ask @approver and @qa-nobody', blocking: true, options: [{ label: 'A @qa', tradeOff: 'x @approver' }, { label: 'B', tradeOff: 'y' }, { label: 'C', tradeOff: 'z' }], recommended: 3 }))
      expect(r).toEqual({ ok: true, value: { entry: before.counter + 1, tagged: { users: [], roles: ['approver'] } } })
      await tx.execute(dsql`set constraints all immediate`)
      const e = await entryRow(tx, w, before.counter + 1)
      expect(e).toMatchObject({
        kind: 'decision',
        authorUserId: w.owner,
        body: 'Ask @approver and @qa-nobody',
        blocking: true,
        addressedRoleId: w.roles.approver,
        addressedUserId: null,
        closedAt: null,
        closedOptionId: null,
        removedAt: null,
      })
      const options = await optionsOf(tx, e.id)
      expect(options.map((o) => [o.position, o.label, o.tradeOff, o.recommended, o.cardId, o.projectId])).toEqual([
        [1, 'A @qa', 'x @approver', false, e.cardId, w.id],
        [2, 'B', 'y', false, e.cardId, w.id],
        [3, 'C', 'z', true, e.cardId, w.id],
      ])
      // Tags come from the context only: @qa in an option stored nothing.
      expect((await tagsOf(tx, e.id)).map((t) => t.taggedRoleId)).toEqual([w.roles.approver])
      const after = await counts(tx, w)
      expect({ entries: after.entries - before.entries, tags: after.tags - before.tags, audits: after.audits - before.audits, counter: after.counter - before.counter, version: after.version }).toEqual({ entries: 1, tags: 1, audits: 1, counter: 1, version: before.version })
    })
  })

  it('audit rows carry the numbers and no text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card, { context: 'SECRET-CONTEXT', options: [{ label: 'SECRET-LABEL', tradeOff: 'SECRET-TRADEOFF' }, { label: 'b', tradeOff: 'c' }] })
      const rows = await auditRows(tx, w, 'thread.decision')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ actorUserId: w.owner, targetType: 'card', details: { number: w.card, entry: n, blocking: false, options: 2, recommended: 2, tags: 0 } })
      expect(JSON.stringify(rows[0]!.details)).not.toContain('SECRET')
    })
  })

  it('does not change the card version, and shows no sign of a failure when the context repeats a tag', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const v = (await cardRow(tx, w)).version
      await decide(tx, w, w.card, { context: '@approver @approver' })
      expect((await cardRow(tx, w)).version).toBe(v)
    })
  })

  it('refuses by input first, whoever asks, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const before = await counts(tx, w)
      for (const actor of [{ id: w.stranger }, { id: w.reader }, O(w)]) {
        const r = await openDecision(tx, actor, w.slug, w.card, decisionInput({ options: [OPTIONS[0]!] }))
        expect(r).toMatchObject({ ok: false, reason: 'invalid', fields: { options: 'Give 2 to 4 options' } })
      }
      expect(await counts(tx, w)).toEqual(before)
    })
  })

  it('refuses, in order: not found, forbidden, no card, archived, no Approver role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const input = decisionInput()
      expect(await openDecision(tx, { id: w.stranger }, w.slug, w.card, input)).toEqual({ ok: false, reason: 'not-found' })
      expect(await openDecision(tx, O(w), 'no-such-project', w.card, input)).toEqual({ ok: false, reason: 'not-found' })
      expect(await openDecision(tx, { id: w.reader }, w.slug, w.card, input)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await openDecision(tx, O(w), w.slug, 9999, input)).toEqual({ ok: false, reason: 'not-found' })
      expect(await openDecision(tx, O(w), w.slug, 'x', input)).toEqual({ ok: false, reason: 'not-found' })
      // An archived Approver role and an archived card: the card is checked first.
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      expect(await openDecision(tx, O(w), w.slug, w.card, input)).toEqual({ ok: false, reason: 'no-approver-role' })
      await tx.update(schema.projectRoles).set({ archivedAt: null }).where(eq(schema.projectRoles.id, w.roles.approver!))
      const arch = await archiveCard(tx, O(w), w.slug, w.card)
      expect(arch.ok).toBe(true)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      expect(await openDecision(tx, O(w), w.slug, w.card, input)).toEqual({ ok: false, reason: 'archived' })
    })
  })

  it('a project whose Approver role is archived cannot ask a Decision, and nothing is written', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      const before = await counts(tx, w)
      expect(await openDecision(tx, O(w), w.slug, w.card, decisionInput())).toEqual({ ok: false, reason: 'no-approver-role' })
      expect(await counts(tx, w)).toEqual(before)
    })
  })
})

describe('openDecision inside an outer transaction', () => {
  it('works under a savepoint (Drizzle nests a transaction as one) and its options pass the shape check', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await tx.transaction((inner) => openDecision(inner, O(w), w.slug, w.card, decisionInput()))
      expect(r.ok).toBe(true)
      await tx.execute(dsql`set constraints all immediate`)
      await tx.execute(dsql`set constraints all deferred`)
      const again = await tx.transaction(async (a) => a.transaction((b) => openDecision(b, O(w), w.slug, w.card, decisionInput())))
      expect(again.ok).toBe(true)
      await tx.execute(dsql`set constraints all immediate`)
    })
  })
})

describe('pickOption', () => {
  it('closes the Decision as picked with the option, writes no entry and one audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card, { blocking: true })
      const before = await counts(tx, w)
      expect(await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })).toEqual({ ok: true, value: { decision: n, option: 1 } })
      const e = await entryRow(tx, w, n)
      const [first] = await optionsOf(tx, e.id)
      expect(e).toMatchObject({ closedHow: 'picked', closedByUserId: w.owner, closedOptionId: first!.id, closedAnswerEntryId: null, removedAt: null, body: 'Which way do we go?' })
      expect(e.closedAt).not.toBeNull()
      const after = await counts(tx, w)
      expect({ ...after, closed: after.closed - before.closed, audits: after.audits - before.audits }).toEqual({ ...before, closed: 1, audits: 1 })
      const rows = await auditRows(tx, w, 'thread.pick')
      expect(rows).toHaveLength(1)
      // Option 1 is not the recommended one (2 is).
      expect(rows[0]!.details).toEqual({ number: w.card, decision: n, option: 1, recommended: false })
    })
  })

  it('records whether the picked option was the recommended one', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: String(n), option: '2' })).ok).toBe(true)
      expect((await auditRows(tx, w, 'thread.pick'))[0]!.details).toMatchObject({ recommended: true })
    })
  })

  it('refuses a second pick, naming how it was closed, and leaves the first intact', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })
      const before = await counts(tx, w)
      const closedOption = (await entryRow(tx, w, n)).closedOptionId
      expect(await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 2 })).toEqual({ ok: false, reason: 'already-closed', what: 'decision', how: 'picked' })
      expect(await counts(tx, w)).toEqual(before)
      expect((await entryRow(tx, w, n)).closedOptionId).toBe(closedOption)
    })
  })

  it('refuses a withdrawn Decision as already closed (withdrawn)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await withdrawDecision(tx, O(w), w.slug, w.card, n)
      expect(await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'already-closed', what: 'decision', how: 'withdrawn' })
    })
  })

  it('refuses, in order: input, not found, forbidden, archived, not an approver, not a Decision, closed, no such option', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      const q = await ask(tx, w, w.card)
      const pick = (actor: { id: string }, raw: Record<string, unknown>, slug = w.slug, card: unknown = w.card) => pickOption(tx, actor, slug, card, raw)
      expect(await pick({ id: w.stranger }, { decision: 'x', option: 1 })).toEqual({ ok: false, reason: 'invalid', fields: { decision: 'Choose the Decision' } })
      expect(await pick(O(w), { decision: n, option: 9 })).toEqual({ ok: false, reason: 'invalid', fields: { option: 'Choose an option' } })
      expect(await pick({ id: w.stranger }, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'not-found' })
      expect(await pick({ id: w.reader }, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await pick(O(w), { decision: n, option: 1 }, w.slug, 999)).toEqual({ ok: false, reason: 'not-found' })
      expect(await pick(O(w), { decision: q, option: 1 })).toEqual({ ok: false, reason: 'not-a-decision' })
      expect(await pick(O(w), { decision: 1, option: 1 })).toEqual({ ok: false, reason: 'not-a-decision' })
      expect(await pick(O(w), { decision: 999, option: 1 })).toEqual({ ok: false, reason: 'not-a-decision' })
      expect(await pick(O(w), { decision: n, option: 3 })).toEqual({ ok: false, reason: 'invalid', fields: { option: 'Choose an option' } })
      expect((await entryRow(tx, w, n)).closedAt).toBeNull()
    })
  })

  it('refuses a pick by an owner who does not hold the Approver role, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await dropApprover(tx, w)
      const before = await counts(tx, w)
      expect(await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'not-approver' })
      expect(await counts(tx, w)).toEqual(before)
      expect((await entryRow(tx, w, n)).closedAt).toBeNull()
    })
  })

  it('refuses a pick when the Approver role is archived, or the owner is a member without it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      expect(await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'not-approver' })
    })
  })

  it('refuses a pick on an archived card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'archived' })
      expect((await entryRow(tx, w, n)).closedAt).toBeNull()
    })
  })

  it('a Decision of another card is not found by number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      const { createCard } = await import('@/lib/cards/data')
      const other = await createCard(tx, O(w), w.slug, { title: 'Second', type: 'feature' })
      if (!other.ok) throw new Error('no card')
      // The same number in another card is not that Decision.
      expect(await pickOption(tx, O(w), w.slug, other.value.number, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'not-a-decision' })
    })
  })
})

describe('withdrawDecision', () => {
  it('closes the Decision as withdrawn with no option, and writes one audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card, { blocking: true })
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, n)).toEqual({ ok: true, value: { decision: n } })
      expect(await entryRow(tx, w, n)).toMatchObject({ closedHow: 'withdrawn', closedByUserId: w.owner, closedOptionId: null, removedAt: null })
      expect((await auditRows(tx, w, 'thread.decision_withdraw'))[0]!.details).toEqual({ number: w.card, decision: n })
    })
  })

  it('refuses, in order: input, not found, forbidden, archived, not a Decision, already closed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      const q = await ask(tx, w, w.card)
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, 'x')).toEqual({ ok: false, reason: 'invalid', fields: { decision: 'Choose the Decision' } })
      expect(await withdrawDecision(tx, { id: w.stranger }, w.slug, w.card, n)).toEqual({ ok: false, reason: 'not-found' })
      expect(await withdrawDecision(tx, { id: w.reader }, w.slug, w.card, n)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, q)).toEqual({ ok: false, reason: 'not-a-decision' })
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, 999)).toEqual({ ok: false, reason: 'not-a-decision' })
      await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, n)).toEqual({ ok: false, reason: 'already-closed', what: 'decision', how: 'picked' })
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, n)).toMatchObject({ reason: 'already-closed' })
      const m = await decide(tx, w, w.card)
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await withdrawDecision(tx, O(w), w.slug, w.card, m)).toEqual({ ok: false, reason: 'archived' })
    })
  })

  it('a Decision cannot be answered or withdrawn as a question, and a question cannot be picked', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      const before = await counts(tx, w)
      expect(await answerQuestion(tx, O(w), w.slug, w.card, { question: n, body: 'ok' })).toEqual({ ok: false, reason: 'not-a-question' })
      expect(await withdrawQuestion(tx, O(w), w.slug, w.card, n)).toEqual({ ok: false, reason: 'not-a-question' })
      expect(await counts(tx, w)).toEqual(before)
    })
  })
})

describe('removing the text of a Decision', () => {
  it('clears the options, withdraws an open Decision and records the removal', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card, { blocking: true })
      expect(await removeEntryText(tx, O(w), w.slug, w.card, n)).toEqual({ ok: true, value: { entry: n, withdrew: true } })
      const e = await entryRow(tx, w, n)
      expect(e).toMatchObject({ body: null, closedHow: 'withdrawn', closedByUserId: w.owner, closedOptionId: null, removedByUserId: w.owner })
      expect(e.removedAt).not.toBeNull()
      expect((await optionsOf(tx, e.id)).map((o) => [o.position, o.label, o.tradeOff, o.recommended])).toEqual([[1, null, null, false], [2, null, null, true]])
      expect((await auditRows(tx, w, 'thread.remove'))[0]!.details).toEqual({ number: w.card, entry: n, kind: 'decision', withdrew: true })
      expect(await removeEntryText(tx, O(w), w.slug, w.card, n)).toEqual({ ok: false, reason: 'already-removed' })
    })
  })

  it('clears the options of a decided Decision too, and keeps the pick', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 2 })
      expect(await removeEntryText(tx, O(w), w.slug, w.card, n)).toEqual({ ok: true, value: { entry: n, withdrew: false } })
      const e = await entryRow(tx, w, n)
      expect(e).toMatchObject({ body: null, closedHow: 'picked' })
      const options = await optionsOf(tx, e.id)
      expect(options.every((o) => o.label === null && o.tradeOff === null)).toBe(true)
      expect(options[1]!.id).toBe(e.closedOptionId)
    })
  })

  it('works on an archived card, and is the owner only', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      expect(await removeEntryText(tx, { id: w.reader }, w.slug, w.card, n)).toEqual({ ok: false, reason: 'forbidden' })
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await removeEntryText(tx, O(w), w.slug, w.card, n)).toMatchObject({ ok: true, value: { withdrew: true } })
    })
  })

  it('a text-less Decision has nothing to remove', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      const e = await entryRow(tx, w, n)
      // Clear the options first (a removal does it together with the body, so build the state by hand).
      await tx.execute(dsql`update public.card_decision_options set label = null, trade_off = null where entry_id = ${e.id}`)
      await tx.execute(dsql`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${w.owner}, closed_at = now(), closed_by_user_id = ${w.owner}, closed_how = 'withdrawn' where id = ${e.id}`)
      expect(await removeEntryText(tx, O(w), w.slug, w.card, n)).toEqual({ ok: false, reason: 'already-removed' })
    })
  })
})

describe('the number of queries of a thread read', () => {
  it('is one more for a page that holds Decisions, however many there are', async () => {
    const queries: string[] = []
    const counted = drizzle(sql, { schema, logger: { logQuery: (q) => void queries.push(q) } })
    class Rollback extends Error {}
    try {
      await counted.transaction(async (tx) => {
        const t = tx as unknown as Tx
        const w = await world(t)
        const read = async () => {
          queries.length = 0
          await loadThread(tx, O(w), w.slug, w.card)
          return queries.length
        }
        await postComment(t, O(w), w.slug, w.card, { body: 'hello' })
        const none = await read()
        await decide(t, w, w.card)
        const one = await read()
        for (let i = 0; i < 4; i++) await decide(t, w, w.card)
        const many = await read()
        expect(one).toBe(none + 1)
        expect(many).toBe(one)
        throw new Rollback()
      })
    } catch (e) {
      if (!(e instanceof Rollback)) throw e
    }
  })
})

describe('the card stamp of a thread (T6c)', () => {
  it('changes after a Decision is asked, picked, withdrawn and removed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const stamps: string[] = []
      const stamp = async () => {
        const r = await cardStamp(tx, O(w), w.slug, w.card)
        if (!r.ok) throw new Error('no stamp')
        stamps.push(r.value.stamp)
      }
      await stamp()
      const a = await decide(tx, w, w.card)
      await stamp()
      await pickOption(tx, O(w), w.slug, w.card, { decision: a, option: 1 })
      await stamp()
      const b = await decide(tx, w, w.card)
      await stamp()
      await withdrawDecision(tx, O(w), w.slug, w.card, b)
      await stamp()
      const c = await decide(tx, w, w.card)
      await stamp()
      await removeEntryText(tx, O(w), w.slug, w.card, c)
      await stamp()
      expect(new Set(stamps).size).toBe(stamps.length)
    })
  })
})

describe('reading a Decision', () => {
  it('says whether the project has an Approver role that is not archived', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const has = async (id = w.owner) => {
        const r = await loadThread(tx, { id }, w.slug, w.card)
        return r.ok ? r.hasApproverRole : 'no'
      }
      expect(await has()).toBe(true)
      expect(await has(w.reader)).toBe(true)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      expect(await has()).toBe(false)
      expect(await has(w.reader)).toBe(false)
      expect(await has(w.stranger)).toBe('no')
    })
  })

  it('loadThread gives the options in position order, the pick and who may pick', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const open = await decide(tx, w, w.card)
      const picked = await decide(tx, w, w.card, { options: [OPTIONS[0]!, OPTIONS[1]!, { label: 'Third', tradeOff: 'Meh' }], recommended: 1 })
      await pickOption(tx, O(w), w.slug, w.card, { decision: picked, option: 3 })
      const r = await loadThread(tx, O(w), w.slug, w.card)
      if (!r.ok) throw new Error('no thread')
      expect(r.canPick).toBe(true)
      const byNumber = new Map(r.value.entries.map((e) => [e.number, e]))
      const o = byNumber.get(open)!
      expect(o).toMatchObject({ kind: 'decision', closed: null, addressee: { kind: 'role', role: { key: 'approver' } } })
      expect(o.decision!.options).toEqual([
        { position: 1, label: OPTIONS[0]!.label, tradeOff: OPTIONS[0]!.tradeOff, recommended: false },
        { position: 2, label: OPTIONS[1]!.label, tradeOff: OPTIONS[1]!.tradeOff, recommended: true },
      ])
      const p = byNumber.get(picked)!
      expect(p.closed).toMatchObject({ how: 'picked', optionPosition: 3, answerNumber: null, by: { id: w.owner } })
      expect(p.decision!.options).toHaveLength(3)
      // Another kind of entry has no options and no pick.
      expect(r.value.entries.find((e) => e.kind === 'handoff')!.decision).toBeNull()
    })
  })

  it('canPick is false for an owner without the role, a reader and an archived card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card)
      const as = async (id: string) => {
        const r = await loadThread(tx, { id }, w.slug, w.card)
        return r.ok ? r.canPick : 'no'
      }
      expect(await as(w.reader)).toBe(false)
      expect(await as(w.stranger)).toBe('no')
      await dropApprover(tx, w)
      expect(await as(w.owner)).toBe(false)
    })
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decide(tx, w, w.card)
      await archiveCard(tx, O(w), w.slug, w.card)
      const r = await loadThread(tx, O(w), w.slug, w.card)
      expect(r.ok && r.canPick).toBe(false)
    })
  })

  it('shows a removed Decision with no text and its options with none', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await removeEntryText(tx, O(w), w.slug, w.card, n)
      const r = await loadThread(tx, O(w), w.slug, w.card)
      if (!r.ok) throw new Error('no thread')
      const e = r.value.entries.find((x) => x.number === n)!
      expect(e.body).toBeNull()
      expect(e.removed).not.toBeNull()
      expect(e.decision!.options.map((o) => [o.label, o.tradeOff])).toEqual([[null, null], [null, null]])
      expect(e.closed).toMatchObject({ how: 'withdrawn', optionPosition: null })
    })
  })

  it('a Decision on a card does not disturb a comment next to it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await postComment(tx, O(w), w.slug, w.card, { body: 'hello' })
      await decide(tx, w, w.card)
      expect((await entriesOf(tx, w)).map((e) => e.kind)).toEqual(['handoff', 'comment', 'decision'])
    })
  })
})
