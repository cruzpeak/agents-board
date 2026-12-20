import { afterAll, describe, expect, it } from 'vitest'
import { archiveCard, blockCard, moveCard } from '@/lib/cards/data'
import { SINCE_LIMIT, THREAD_PAGE_SIZE, answerQuestion, askQuestion, entriesSince, loadThread, postComment, removeEntryText, withdrawQuestion } from '@/lib/threads/data'
import { sql } from './helpers'
import { O, inRollback, world, type Tx, type World } from './threads-support'

// Reading a thread: the latest page in number order, earlier pages, and "since entry N" (specs/features/threads.md, "Reading").

afterAll(async () => {
  await sql.end()
})

const comment = (tx: Tx, w: World, body: string) => postComment(tx, O(w), w.slug, w.card, { body })
const load = (tx: Tx, w: World, opts: Parameters<typeof loadThread>[4] = {}, who = w.owner) => loadThread(tx, { id: who }, w.slug, w.card, opts)
const since = (tx: Tx, w: World, n: unknown, opts: { limit?: number } = {}, who = w.owner) => entriesSince(tx, { id: who }, w.slug, w.card, n, opts)

async function many(tx: Tx, w: World, count: number) {
  // One transaction can write them all: a comment each. The create handoff is m1, so these are m2 to m(count + 1).
  for (let i = 0; i < count; i++) await comment(tx, w, `c${i + 2}`)
}

describe('loadThread', () => {
  it('returns every kind of entry with what a screen needs', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, `Look @${w.agent.handle} and @qa`) // m2
      await askQuestion(tx, O(w), w.slug, w.card, { body: 'To you?', toUserId: w.agent.id, blocking: 'on' }) // m3
      await askQuestion(tx, O(w), w.slug, w.card, { body: 'To QA?', toRoleId: w.roles.qa }) // m4
      await answerQuestion(tx, { id: w.owner }, w.slug, w.card, { question: 3, body: 'Yes' }) // m5
      await withdrawQuestion(tx, O(w), w.slug, w.card, 4)
      await blockCard(tx, O(w), w.slug, w.card, { reason: 'waiting' }) // m6
      await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining', note: 'pull in' }) // m7

      const r = await load(tx, w)
      if (!r.ok) throw new Error('not read')
      expect(r.canWrite).toBe(true)
      expect(r.canRemove).toBe(true)
      const { entries, hasEarlier, lastNumber, archived } = r.value
      expect([hasEarlier, lastNumber, archived]).toEqual([false, 7, false])
      expect(entries.map((e) => [e.number, e.kind])).toEqual([[1, 'handoff'], [2, 'comment'], [3, 'question'], [4, 'question'], [5, 'answer'], [6, 'event'], [7, 'handoff']])

      const [create, c, q1, q2, a, ev, move] = entries
      expect(create).toMatchObject({ body: null, author: { id: w.owner, kind: 'human' }, removed: null, closed: null, addressee: null, handoff: { kind: 'create', fromStage: null, toStage: { key: 'backlog', name: 'Backlog' }, fromRole: null, toRole: { key: 'product' }, note: null, cardVersion: 1 } })
      expect(c).toMatchObject({ body: `Look @${w.agent.handle} and @qa`, author: { displayName: 'Test person' }, handoff: null, event: null })
      expect(c!.at).toBeInstanceOf(Date)
      expect(c!.tags.users.map((u) => u.handle)).toEqual([w.agent.handle])
      expect(c!.tags.roles.map((x) => x.key)).toEqual(['qa'])
      expect(q1).toMatchObject({ blocking: true, addressee: { kind: 'user', user: { id: w.agent.id, handle: w.agent.handle } }, closed: { how: 'answered', answerNumber: 5, by: { id: w.owner } }, answersNumber: null })
      expect(q2).toMatchObject({ blocking: false, addressee: { kind: 'role', role: { key: 'qa', name: 'QA' } }, closed: { how: 'withdrawn', answerNumber: null } })
      expect(a).toMatchObject({ answersNumber: 3, body: 'Yes', closed: null })
      expect(ev).toMatchObject({ body: 'waiting', event: { type: 'blocked', version: null } })
      expect(move).toMatchObject({ handoff: { kind: 'move', fromStage: { key: 'backlog' }, toStage: { key: 'refining' }, fromRole: { key: 'product' }, toRole: { key: 'product' }, note: 'pull in' } })
    })
  })

  it('shows a removed entry with no text and who removed it and when, and a handoff with its texts gone', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'secret') // m2
      await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining', note: 'a note' }) // m3
      await removeEntryText(tx, O(w), w.slug, w.card, 2)
      await removeEntryText(tx, O(w), w.slug, w.card, 3)
      const r = await load(tx, w)
      if (!r.ok) throw new Error('not read')
      const [, c, h] = r.value.entries
      expect(c).toMatchObject({ number: 2, body: null, removed: { by: { id: w.owner } } })
      expect(c!.removed!.at).toBeInstanceOf(Date)
      expect(h).toMatchObject({ number: 3, body: null, removed: { by: { id: w.owner } }, handoff: { note: null, verified: null, notVerified: null, changesMade: null, nextStep: null, kind: 'move' } })
      expect(JSON.stringify(r)).not.toContain('secret')
    })
  })

  it('returns the latest page in number order and says earlier ones exist; `before` asks for them', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await many(tx, w, 9) // m2 to m10
      const latest = await load(tx, w, { limit: 4 })
      if (!latest.ok) throw new Error('not read')
      expect(latest.value.entries.map((e) => e.number)).toEqual([7, 8, 9, 10])
      expect(latest.value.hasEarlier).toBe(true)
      expect(latest.value.lastNumber).toBe(10)
      const earlier = await load(tx, w, { limit: 4, before: 7 })
      if (!earlier.ok) throw new Error('not read')
      expect(earlier.value.entries.map((e) => e.number)).toEqual([3, 4, 5, 6])
      expect(earlier.value.hasEarlier).toBe(true)
      const first = await load(tx, w, { limit: 4, before: '3' })
      if (!first.ok) throw new Error('not read')
      expect(first.value.entries.map((e) => e.number)).toEqual([1, 2])
      expect(first.value.hasEarlier).toBe(false)
      const exact = await load(tx, w, { limit: 10 })
      if (!exact.ok) throw new Error('not read')
      expect(exact.value.entries).toHaveLength(10)
      expect(exact.value.hasEarlier).toBe(false) // exactly a page: nothing earlier
      const none = await load(tx, w, { before: 1 })
      if (!none.ok) throw new Error('not read')
      expect(none.value).toMatchObject({ entries: [], hasEarlier: false })
    })
  })

  it('the default page is the latest 100', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await many(tx, w, 104) // m2 to m105
      const r = await load(tx, w)
      if (!r.ok) throw new Error('not read')
      expect(THREAD_PAGE_SIZE).toBe(100)
      expect(r.value.entries).toHaveLength(100)
      expect(r.value.entries[0]!.number).toBe(6)
      expect(r.value.entries.at(-1)!.number).toBe(105)
      expect(r.value.hasEarlier).toBe(true)
    })
  })

  it('reads an archived card, says so, and offers no writing on it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await archiveCard(tx, O(w), w.slug, w.card)
      const r = await load(tx, w)
      if (!r.ok) throw new Error('not read')
      expect(r).toMatchObject({ canWrite: false, canRemove: true, value: { archived: true } })
      expect(r.value.entries.map((e) => e.event?.type ?? e.kind)).toEqual(['handoff', 'archived'])
    })
  })

  it('a member who may not write cards reads it and is told so', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'hello')
      const r = await load(tx, w, {}, w.reader)
      expect(r).toMatchObject({ ok: true, canWrite: false, canRemove: false })
    })
  })

  it('answers not-found to someone who cannot see the project and for an unknown card, project or actor', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await load(tx, w, {}, w.stranger)).toEqual({ ok: false, reason: 'not-found' })
      expect(await load(tx, w, {}, 'not-a-uuid')).toEqual({ ok: false, reason: 'not-found' })
      expect(await loadThread(tx, O(w), w.slug, 99)).toEqual({ ok: false, reason: 'not-found' })
      expect(await loadThread(tx, O(w), w.slug, 'x')).toEqual({ ok: false, reason: 'not-found' })
      expect(await loadThread(tx, O(w), 'no-such', w.card)).toEqual({ ok: false, reason: 'not-found' })
      expect(await loadThread(tx, O(w), w.other.slug, w.card)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('refuses a `before` that is not an entry number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (const before of [0, -1, 'x', 1.5, null]) {
        expect(await load(tx, w, { before })).toMatchObject({ ok: false, reason: 'invalid', fields: { entry: expect.any(String) } })
      }
    })
  })
})

describe('entriesSince', () => {
  it('returns the entries above N in number order, with the same shape as the page', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'two') // m2
      await askQuestion(tx, O(w), w.slug, w.card, { body: 'three?', toRoleId: w.roles.qa }) // m3
      await comment(tx, w, 'four') // m4
      const r = await since(tx, w, 2)
      if (!r.ok) throw new Error('not read')
      expect(r.value.entries.map((e) => [e.number, e.kind, e.body])).toEqual([[3, 'question', 'three?'], [4, 'comment', 'four']])
      expect(r.value).toMatchObject({ hasMore: false, lastNumber: 4 })
      expect(r.value.entries[0]!.addressee).toMatchObject({ kind: 'role', role: { key: 'qa' } })
      const all = await since(tx, w, 0)
      if (!all.ok) throw new Error('not read')
      expect(all.value.entries.map((e) => e.number)).toEqual([1, 2, 3, 4])
      const dig = await since(tx, w, '3')
      if (!dig.ok) throw new Error('not read')
      expect(dig.value.entries.map((e) => e.number)).toEqual([4])
      const none = await since(tx, w, 4)
      if (!none.ok) throw new Error('not read')
      expect(none.value).toMatchObject({ entries: [], hasMore: false, lastNumber: 4 })
      const far = await since(tx, w, 400)
      if (!far.ok) throw new Error('not read')
      expect(far.value.entries).toEqual([])
    })
  })

  it('shows what changed in an old entry only by asking again: a question closed after N is seen with its closing when read from before it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await askQuestion(tx, O(w), w.slug, w.card, { body: 'q?', toRoleId: w.roles.qa }) // m2
      await answerQuestion(tx, O(w), w.slug, w.card, { question: 2, body: 'a' }) // m3
      const r = await since(tx, w, 1)
      if (!r.ok) throw new Error('not read')
      expect(r.value.entries[0]).toMatchObject({ number: 2, closed: { how: 'answered', answerNumber: 3 } })
      expect(r.value.entries[1]).toMatchObject({ number: 3, answersNumber: 2 })
    })
  })

  it('removed text does not come back through it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await comment(tx, w, 'a pasted key sk-999') // m2
      await removeEntryText(tx, O(w), w.slug, w.card, 2)
      const r = await since(tx, w, 0)
      expect(JSON.stringify(r)).not.toContain('sk-999')
      if (!r.ok) throw new Error('not read')
      expect(r.value.entries[1]).toMatchObject({ body: null, removed: { by: { id: w.owner } } })
    })
  })

  it('is cut at its limit and says there is more', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await many(tx, w, 6) // m2 to m7
      const r = await since(tx, w, 0, { limit: 3 })
      if (!r.ok) throw new Error('not read')
      expect(r.value.entries.map((e) => e.number)).toEqual([1, 2, 3])
      expect(r.value.hasMore).toBe(true)
      const next = await since(tx, w, 3, { limit: 3 })
      if (!next.ok) throw new Error('not read')
      expect(next.value.entries.map((e) => e.number)).toEqual([4, 5, 6])
      const last = await since(tx, w, 6, { limit: 3 })
      if (!last.ok) throw new Error('not read')
      expect(last.value).toMatchObject({ hasMore: false })
      expect(last.value.entries.map((e) => e.number)).toEqual([7])
      expect(SINCE_LIMIT).toBe(200)
    })
  })

  it('refuses a bad N and an actor who cannot see the card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (const n of [-1, 'x', 1.5, undefined, null]) {
        expect(await since(tx, w, n)).toMatchObject({ ok: false, reason: 'invalid' })
      }
      expect(await since(tx, w, 0, {}, w.stranger)).toEqual({ ok: false, reason: 'not-found' })
      expect(await entriesSince(tx, O(w), w.slug, 99, 0)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('is read by a member who may not write cards', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await since(tx, w, 0, {}, w.reader)).toMatchObject({ ok: true, canWrite: false })
    })
  })
})

describe('reading takes the same few queries however long the thread is', () => {
  it('runs the same number of selects for 3 entries as for 33, with every kind of reference', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const counted = { n: 0 }
      const watched = {
        select: ((...args: Parameters<typeof tx.select>) => {
          counted.n += 1
          return tx.select(...args)
        }) as typeof tx.select,
        transaction: tx.transaction.bind(tx),
      }
      await askQuestion(tx, O(w), w.slug, w.card, { body: `@qa q?`, toUserId: w.agent.id }) // m2
      await answerQuestion(tx, O(w), w.slug, w.card, { question: 2, body: 'a' }) // m3
      await moveCard(tx, O(w), w.slug, w.card, { from: 'backlog', to: 'refining' }) // m4
      counted.n = 0
      expect((await loadThread(watched, O(w), w.slug, w.card)).ok).toBe(true)
      const small = counted.n
      await many(tx, w, 30)
      await askQuestion(tx, O(w), w.slug, w.card, { body: `@qa @${w.agent.handle}`, toRoleId: w.roles.qa })
      counted.n = 0
      expect((await loadThread(watched, O(w), w.slug, w.card)).ok).toBe(true)
      expect(counted.n).toBe(small)
      expect(small).toBeLessThan(12)
    })
  })
})
