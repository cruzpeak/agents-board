import { afterAll, describe, expect, it } from 'vitest'

// An agent and a Decision (SPEC sections 6 and 7). Since task A5 an agent member of the project writes cards (decision 33), so
// these tests run against the real code and a real agent member, with nothing replaced. An agent never picks, even one that
// holds the Approver role: without the human check in `canApproveCards` the pick test here fails.

import { openDecision, pickOption, removeEntryText, withdrawDecision } from '@/lib/threads/data'
import { sql } from './helpers'
import { decide, decisionInput, entryRow, grantApprover } from './decisions-support'
import { countDecisionsToPick, listOpenDecisions } from '@/lib/threads/data'
import { O, auditRows, counts, inRollback, world } from './threads-support'

afterAll(async () => {
  await sql.end()
})

describe('an agent writes cards: Decisions', () => {
  it('an agent writer may open a Decision, addressed to the Approver role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await openDecision(tx, { id: w.agent.id }, w.slug, w.card, decisionInput({ blocking: true }))
      expect(r.ok).toBe(true)
      if (!r.ok) return
      const e = await entryRow(tx, w, r.value.entry)
      expect(e).toMatchObject({ kind: 'decision', authorUserId: w.agent.id, addressedRoleId: w.roles.approver, blocking: true })
      expect((await auditRows(tx, w, 'thread.decision'))[0]).toMatchObject({ actorUserId: w.agent.id })
    })
  })

  it('an agent never picks, even one that holds the Approver role, and nothing is written', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card)
      await grantApprover(tx, w, w.agent.id)
      const before = await counts(tx, w)
      expect(await pickOption(tx, { id: w.agent.id }, w.slug, w.card, { decision: n, option: 1 })).toEqual({ ok: false, reason: 'not-approver' })
      expect(await counts(tx, w)).toEqual(before)
      expect((await entryRow(tx, w, n)).closedAt).toBeNull()
      // The same Decision is picked by the owner, who holds the role and is a person.
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: n, option: 1 })).ok).toBe(true)
    })
  })

  it('the inbox offers an agent that holds the Approver role no pick, and counts none for it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      // The owner sees every project of the shared database: look at this world's own, and count the difference.
      const before = await countDecisionsToPick(tx, O(w))
      await decide(tx, w, w.card)
      await grantApprover(tx, w, w.agent.id)
      expect((await listOpenDecisions(tx, { id: w.agent.id })).items.map((i) => i.canPick)).toEqual([false])
      expect(await countDecisionsToPick(tx, { id: w.agent.id })).toBe(0)
      // The owner, a person holding the role, is offered it.
      expect((await listOpenDecisions(tx, O(w))).items.filter((i) => i.project.slug === w.slug).map((i) => i.canPick)).toEqual([true])
      expect((await countDecisionsToPick(tx, O(w))) - before).toBe(1)
    })
  })

  it('an agent may withdraw its own Decision and not another one', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const mine = await decide(tx, w, w.card, {}, { id: w.agent.id })
      const owners = await decide(tx, w, w.card)
      const before = await counts(tx, w)
      expect(await withdrawDecision(tx, { id: w.agent.id }, w.slug, w.card, owners)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await counts(tx, w)).toEqual(before)
      expect(await withdrawDecision(tx, { id: w.agent.id }, w.slug, w.card, mine)).toEqual({ ok: true, value: { decision: mine } })
      expect((await entryRow(tx, w, mine)).closedHow).toBe('withdrawn')
      // The owner may withdraw the agent's, and their own.
      const another = await decide(tx, w, w.card, {}, { id: w.agent.id })
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, another)).ok).toBe(true)
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, owners)).ok).toBe(true)
    })
  })

  it('an agent cannot remove the text of a Decision (the owner only)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await decide(tx, w, w.card, {}, { id: w.agent.id })
      expect(await removeEntryText(tx, { id: w.agent.id }, w.slug, w.card, n)).toEqual({ ok: false, reason: 'forbidden' })
    })
  })
})
