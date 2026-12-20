import { afterAll, describe, expect, it } from 'vitest'
import { archiveCard } from '@/lib/cards/data'
import { postComment, removeEntryText } from '@/lib/threads/data'
import { sql } from './helpers'
import { mk, mv } from './workflow-support'
import { O, counts, entriesOf, inRollback, world } from './threads-support'

// Removing text is the owner's alone, although an agent that is a member of the project writes cards (decision 33). The agent
// below is a real agent member: it posts a comment (so it is a writer), and still cannot remove any text, its own included, on
// any entry or on an archived card. Without the `ownerOnly` guard of `inCard` in lib/threads/data.ts this file fails.

afterAll(async () => {
  await sql.end()
})

describe('removeEntryText by an agent that writes', () => {
  it('is forbidden on every entry, nothing is removed, and the owner can remove the same entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const agent = { id: w.agent.id }
      expect(await postComment(tx, O(w), w.slug, w.card, { body: 'owner text' })).toMatchObject({ ok: true }) // m2
      expect(await postComment(tx, agent, w.slug, w.card, { body: 'agent text' })).toMatchObject({ ok: true }) // m3: the agent writes
      const before = await counts(tx, w)
      for (const n of [2, 3]) {
        expect(await removeEntryText(tx, agent, w.slug, w.card, n)).toEqual({ ok: false, reason: 'forbidden' })
      }
      expect(await counts(tx, w)).toEqual(before)
      expect((await entriesOf(tx, w)).slice(1)).toMatchObject([{ body: 'owner text', removedAt: null }, { body: 'agent text', removedAt: null }])
      expect(await removeEntryText(tx, O(w), w.slug, w.card, 2)).toMatchObject({ ok: true })
      expect(await removeEntryText(tx, O(w), w.slug, w.card, 3)).toMatchObject({ ok: true })
    })
  })

  it('is forbidden on an archived card too', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const agent = { id: w.agent.id }
      expect(await postComment(tx, agent, w.slug, w.card, { body: 'agent text' })).toMatchObject({ ok: true }) // m2
      expect(await archiveCard(tx, O(w), w.slug, w.card)).toMatchObject({ ok: true })
      const before = await counts(tx, w)
      expect(await removeEntryText(tx, agent, w.slug, w.card, 2)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await counts(tx, w)).toEqual(before)
      expect(await removeEntryText(tx, O(w), w.slug, w.card, 2)).toMatchObject({ ok: true })
    })
  })

  it('is forbidden on a handoff entry that holds text, and the owner can remove it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const agent = { id: w.agent.id }
      const n = await mk(tx, w, 'backlog')
      const fields = { note: 'Moved it on', verified: 'Tests pass', notVerified: 'Staging', nextStep: 'QA' }
      expect(await mv(tx, w, n, { to: 'refining', ...fields }, agent)).toMatchObject({ ok: true })
      const handoff = (await entriesOf(tx, w, n)).filter((e) => e.kind === 'handoff').at(-1)!
      const before = await counts(tx, w, n)
      expect(await removeEntryText(tx, agent, w.slug, n, handoff.number)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await counts(tx, w, n)).toEqual(before)
      expect(await removeEntryText(tx, O(w), w.slug, n, handoff.number)).toMatchObject({ ok: true })
    })
  })
})
