import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { createCard, getCard, listBoard, listCards } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { grantRole } from './decisions-support'
import { sql } from './helpers'
import { O, inRollback, world } from './threads-support'
import { ask, mk } from './workflow-support'

// `listCards` (the REST API's list and its `waiting=me` filter) and the creator's kind in `getCard` (task A6).

afterAll(async () => {
  await sql.end()
})

describe('listCards', () => {
  it('lists with and without filters for the owner, an agent and a person who is a member', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const dev = await mk(tx, w, 'in-development')
      for (const who of [w.owner, w.agent.id, w.reader]) {
        const all = await listCards(tx, { id: who }, w.slug, { limit: 100 })
        if (!all.ok) throw new Error('not listed')
        expect(all.value.cards.map((c) => c.number)).toEqual([w.card, dev])
        expect(all.value.nextAfter).toBeNull()
        expect(all.value.cards[1]!.stage).toEqual({ key: 'in-development', name: expect.any(String) })
        expect(all.value.stages).toHaveLength(8)
        const filtered = await listCards(tx, { id: who }, w.slug, { stage: 'in-development', limit: 100 })
        expect(filtered.ok && filtered.value.cards.map((c) => c.number)).toEqual([dev])
      }
    })
  })

  it('agrees with the board, card by card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w, 'qa-on-pre')
      await ask(tx, w, w.card, { toUserId: w.agent.id })
      const board = await listBoard(tx, O(w), w.slug)
      const listed = await listCards(tx, O(w), w.slug, { limit: 100 })
      if (!board.ok || !listed.ok) throw new Error('not read')
      // The list is in number order, the board in board order: the same cards, compared by number. `updatedAt` is the list's own.
      const byNumber = (a: { number: number }, b: { number: number }) => a.number - b.number
      expect(listed.value.cards.map(({ stage: _stage, updatedAt: _updatedAt, ...c }) => c)).toEqual(board.value.flatMap((s) => s.cards).sort(byNumber))
    })
  })

  it('is not-found for a stranger, a disabled agent, an archived project and a malformed slug, and invalid for a stage that is not there', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const L = { limit: 100 }
      expect(await listCards(tx, { id: w.stranger }, w.slug, L)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listCards(tx, { id: w.gone.id }, w.slug, L)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listCards(tx, { id: w.elsewhere.id }, w.slug, L)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listCards(tx, O(w), 'No Such', L)).toEqual({ ok: false, reason: 'not-found' })
      expect(await listCards(tx, O(w), w.slug, { stage: 'nope', ...L })).toEqual({ ok: false, reason: 'invalid', fields: { stage: 'There is no such stage in this project.' } })
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'done'`)
      expect((await listCards(tx, O(w), w.slug, { stage: 'done', ...L })).ok).toBe(false)
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
      expect(await listCards(tx, O(w), w.slug, L)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('waitingOnMe: matches a held role by id, so a role of another project with the same key, and an archived role, never count', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w, 'qa-on-pre') // waits on the QA role of this project
      // The agent is a member of the other project too and holds ITS QA role there.
      await tx.insert(schema.projectMembers).values({ projectId: w.other.id, userId: w.agent.id })
      await grantOtherQa(tx, w)
      const mine = async () => {
        const r = await listCards(tx, { id: w.agent.id }, w.slug, { waitingOnMe: true, limit: 100 })
        return r.ok ? r.value.cards.map((c) => c.number) : null
      }
      expect(await mine()).toEqual([]) // holds QA only in the other project
      await grantRole(tx, w, w.agent.id, 'qa')
      expect(await mine()).toHaveLength(1)
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.qa}`)
      expect(await mine()).toEqual([])
      // The owner holds no role here that this card waits on.
      const owner = await listCards(tx, O(w), w.slug, { waitingOnMe: true, limit: 100 })
      expect(owner.ok && owner.value.cards.every((c) => c.waitingOn?.target.kind !== 'user')).toBe(true)
    })
  })

  it('pages by number: a limit cut, a stage filter and the end, with nextAfter', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const numbers = [w.card]
      for (let i = 0; i < 6; i += 1) numbers.push(await mk(tx, w, i % 2 === 0 ? 'in-development' : 'qa-on-pre'))
      const page = async (o: Parameters<typeof listCards>[3]) => {
        const r = await listCards(tx, O(w), w.slug, o)
        if (!r.ok) throw new Error('not listed')
        return { numbers: r.value.cards.map((c) => c.number), nextAfter: r.value.nextAfter }
      }
      // A limit cut: nextAfter is the last number of the page; the page after it starts above it.
      expect(await page({ limit: 3 })).toEqual({ numbers: numbers.slice(0, 3), nextAfter: numbers[2] })
      expect(await page({ limit: 3, afterNumber: numbers[2] })).toEqual({ numbers: numbers.slice(3, 6), nextAfter: numbers[5] })
      // The last page holds fewer than the limit and says there is nothing after it; so does an exact fit.
      expect(await page({ limit: 3, afterNumber: numbers[5] })).toEqual({ numbers: numbers.slice(6), nextAfter: null })
      expect(await page({ limit: 7 })).toEqual({ numbers, nextAfter: null })
      expect(await page({ limit: 6 })).toEqual({ numbers: numbers.slice(0, 6), nextAfter: numbers[5] })
      // After the last card, or after a number no card has: an empty page and nothing more.
      expect(await page({ limit: 5, afterNumber: numbers[6] })).toEqual({ numbers: [], nextAfter: null })
      expect(await page({ limit: 5, afterNumber: 2_000_000 })).toEqual({ numbers: [], nextAfter: null })
      // A stage filter pages inside the stage.
      const dev = numbers.filter((_, i) => i > 0 && (i - 1) % 2 === 0)
      expect(await page({ limit: 2, stage: 'in-development' })).toEqual({ numbers: dev.slice(0, 2), nextAfter: dev[1] })
      expect(await page({ limit: 2, stage: 'in-development', afterNumber: dev[1] })).toEqual({ numbers: dev.slice(2), nextAfter: null })
    })
  })

  it('waitingOnMe: pages by cursor and reaches every card that waits on the member (the scan cap itself is proved through the route)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      // 8 cards; a question to the agent on the 2nd and the 7th is what makes them wait on it (the agent holds no role).
      const numbers: number[] = []
      for (let i = 0; i < 8; i += 1) numbers.push(await mk(tx, w, 'in-development'))
      await ask(tx, w, numbers[1]!, { toUserId: w.agent.id })
      await ask(tx, w, numbers[6]!, { toUserId: w.agent.id })
      const seen: number[] = []
      let after: number | undefined
      let calls = 0
      for (;;) {
        const r = await listCards(tx, { id: w.agent.id }, w.slug, { waitingOnMe: true, limit: 1, afterNumber: after })
        if (!r.ok) throw new Error('not listed')
        seen.push(...r.value.cards.map((c) => c.number))
        calls += 1
        if (r.value.nextAfter === null || calls > 20) break
        after = r.value.nextAfter
      }
      expect(seen).toEqual([numbers[1], numbers[6]])
    })
  })
})

async function grantOtherQa(tx: Parameters<Parameters<typeof inRollback>[0]>[0], w: Awaited<ReturnType<typeof world>>) {
  const [m] = await tx
    .select({ id: schema.projectMembers.id })
    .from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, w.other.id), eq(schema.projectMembers.userId, w.agent.id)))
  await tx.insert(schema.projectMemberRoles).values({ projectId: w.other.id, memberId: m!.id, roleId: w.other.roles.qa! })
}

describe('getCard: the creator\'s kind', () => {
  it('is human for a card the owner made and agent for one an agent made', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const made = await createCard(tx, { id: w.agent.id }, w.slug, { title: 'By the agent', type: 'chore' })
      if (!made.ok) throw new Error('agent could not create')
      const byOwner = await getCard(tx, O(w), w.slug, w.card)
      const byAgent = await getCard(tx, O(w), w.slug, made.value.number)
      expect(byOwner.ok && byOwner.value.createdBy).toMatchObject({ kind: 'human' })
      expect(byAgent.ok && byAgent.value.createdBy).toMatchObject({ kind: 'agent', handle: w.agent.handle })
    })
  })
})
