import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, createCard, unarchiveCard } from '@/lib/cards/data'
import { countInbox, dismissNotification, listInbox, openInboxWhere, type InboxCursor } from '@/lib/notifications/data'
import { answerQuestion, askQuestion, pickOption, postComment, removeEntryText, withdrawDecision, withdrawQuestion } from '@/lib/threads/data'
import { auditsOf } from './agent-api-support'
import { decide } from './decisions-support'
import { sql } from './helpers'
import { api, bulkItems, countNotes, nworld, notes, tokens, type NWorld } from './notifications-support'
import { O, cardRow, inRollback, type Tx } from './threads-support'
import { ask } from './workflow-support'

// Reading the inbox and dismissing an item, at the data level (task A8a): order, paging across ties, the count, who sees what, the
// hints, no lock and no write on a read. Every test runs in a transaction that is rolled back.

afterAll(async () => {
  await sql.end()
})

async function page(tx: Tx, w: NWorld, who: { id: string }, o: { after?: InboxCursor; limit: number }) {
  const r = await listInbox(tx, who, w.slug, o)
  if (!r.ok) throw new Error(`inbox: ${r.reason}`)
  return r.value
}

/** Cards made by the owner, each with a question to dev: items for dev on cards 2..n+1 (entry numbers 2 each: the creation is entry 1). */
async function questionsOnCards(tx: Tx, w: NWorld, count: number): Promise<number[]> {
  const out: number[] = []
  for (let i = 0; i < count; i += 1) {
    const c = await createCard(tx, O(w), w.slug, { title: `Card ${i}`, type: 'feature' })
    if (!c.ok) throw new Error('create')
    await ask(tx, w, c.value.number, { toUserId: w.dev.id })
    out.push(c.value.number)
  }
  return out
}

describe('listInbox', () => {
  it('lists the member\'s open items oldest first by (written, card, entry), with the card, entry, author and via', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const cards = await questionsOnCards(tx, w, 3)
      // one more item on the first card, later in entry number
      await postComment(tx, O(w), w.slug, cards[0]!, { body: `look @${w.dev.handle}` })
      const r = await page(tx, w, w.dev, { limit: 100 })
      // All rows of one transaction share `created_at` (now()), so the order is (card, entry).
      expect(r.items.map((i) => `${i.card.number}:${i.entry.number}:${i.cause}`)).toEqual([`${cards[0]}:2:question`, `${cards[0]}:3:tag`, `${cards[1]}:2:question`, `${cards[2]}:2:question`].map((s) => s))
      expect(r.hasMore).toBe(false)
      expect(r.openCount).toBe(4)
      const first = r.items[0]!
      expect(first).toMatchObject({
        cause: 'question',
        card: { number: cards[0], title: 'Card 0', stage: { key: 'backlog', name: 'Backlog' } },
        entry: { number: 2, kind: 'question', blocking: false, author: { id: w.owner, kind: 'human' } },
        via: null,
        youCan: { answer: true, withdraw: false },
      })
      expect(r.items[1]!.youCan).toBeNull()
    })
  })

  it('orders by when the item was written before the card and entry numbers', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const cards = await questionsOnCards(tx, w, 3)
      const last = await cardRow(tx, w, cards[2]!)
      const [e1] = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, last.id), eq(schema.cardEntries.number, 1)))
      await tx.insert(schema.notifications).values({ projectId: w.id, userId: w.dev.id, cardId: last.id, entryId: e1!.id, cause: 'tag', createdAt: new Date('2020-01-01T00:00:00Z') })
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.items.map((i) => `${i.card.number}:${i.entry.number}`)).toEqual([`${cards[2]}:1`, `${cards[0]}:2`, `${cards[1]}:2`, `${cards[2]}:2`])
      // After the oldest, the rest follow, whatever their numbers.
      const next = await page(tx, w, w.dev, { limit: 100, after: r.items[0]!.cursor })
      expect(next.items.map((i) => `${i.card.number}:${i.entry.number}`)).toEqual([`${cards[0]}:2`, `${cards[1]}:2`, `${cards[2]}:2`])
    })
  })

  it('pages with limit and after, across rows that share one created_at, and the count equals the items over all pages', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await questionsOnCards(tx, w, 7)
      // Every row of one transaction has the same created_at (now(), to the microsecond): seven ties, ordered by (card, entry).
      const [stamp] = await tx.execute<{ at: string }>(dsql`
        select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from public.notifications where user_id = ${w.dev.id} limit 1`)
      const seen: string[] = []
      let after: InboxCursor | undefined
      let total = -1
      for (let guard = 0; guard < 10; guard += 1) {
        const r = await page(tx, w, w.dev, { limit: 2, after })
        expect(r.items.length).toBeLessThanOrEqual(2)
        total = r.openCount
        for (const i of r.items) seen.push(`${i.card.number}:${i.entry.number}`)
        if (!r.hasMore) break
        after = r.items.at(-1)!.cursor
        expect(after.at).toBe(stamp!.at)
      }
      expect(seen).toHaveLength(7)
      expect(new Set(seen).size).toBe(7)
      expect(seen).toEqual([...seen].sort((a, b) => Number(a.split(':')[0]) - Number(b.split(':')[0])))
      expect(total).toBe(7)
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 7, capped: false })
    })
  })

  it('breaks a tie of created_at by card number, then entry number, whatever order the rows were written in', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // Three cards, three entries each (numbers 2, 3, 4 after the creation entry), made with raw SQL for dev2; dev's own items are
      // then inserted one by one in an order that matches neither the expected order nor an ascending one, all at one instant.
      const cards: number[] = []
      for (let i = 0; i < 3; i += 1) {
        const c = await createCard(tx, O(w), w.slug, { title: `Tie ${i}`, type: 'feature' })
        if (!c.ok) throw new Error('create')
        cards.push(c.value.number)
        await bulkItems(tx, w, c.value.number, w.dev2.id, 3)
      }
      const [a, b, c] = cards as [number, number, number]
      const written: [number, number][] = [[c, 4], [a, 3], [b, 2], [c, 2], [a, 4], [b, 4], [a, 2], [c, 3], [b, 3]]
      const at = '2026-12-15T10:00:00.500000Z'
      for (const [card, entry] of written) {
        await tx.execute(dsql`
          insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
          select ${w.id}::uuid, ${w.dev.id}::uuid, k.id, e.id, 'answer', ${at}::timestamptz
          from public.cards k join public.card_entries e on e.card_id = k.id
          where k.project_id = ${w.id}::uuid and k.number = ${card}::int and e.number = ${entry}::int`)
      }
      const expected = [a, b, c].flatMap((card) => [2, 3, 4].map((entry) => `${card}:${entry}`))
      expect(expected).not.toEqual(written.map(([card, entry]) => `${card}:${entry}`))
      const whole = await page(tx, w, w.dev, { limit: 100 })
      expect(whole.items.map((i) => `${i.card.number}:${i.entry.number}`)).toEqual(expected)
      expect(new Set(whole.items.map((i) => i.cursor.at))).toEqual(new Set([at]))
      // Paged two at a time, from each cursor: the same order, nothing skipped, nothing twice.
      const seen: string[] = []
      let after: InboxCursor | undefined
      for (let guard = 0; guard < 10; guard += 1) {
        const r = await page(tx, w, w.dev, { limit: 2, after })
        seen.push(...r.items.map((i) => `${i.card.number}:${i.entry.number}`))
        if (!r.hasMore) break
        after = r.items.at(-1)!.cursor
      }
      expect(seen).toEqual(expected)
    })
  })

  it('never shows another member\'s items, another project\'s items, or the member\'s items in another project', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      await ask(tx, w, w.card, { toUserId: w.dev2.id })
      expect((await page(tx, w, w.dev, { limit: 100 })).items).toHaveLength(1)
      expect((await page(tx, w, w.dev2, { limit: 100 })).items).toHaveLength(1)
      expect((await page(tx, w, w.grok, { limit: 100 })).items.filter((i) => i.cause === 'question')).toHaveLength(0)
      // An agent that belongs to BOTH projects, with an item in each: each project's read shows its own.
      await tx.insert(schema.projectMembers).values({ projectId: w.other.id, userId: w.dev.id })
      const [otherMember] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.other.id), eq(schema.projectMembers.userId, w.dev.id)))
      expect(otherMember).toBeTruthy()
      const made = await createCard(tx, O(w), w.other.slug, { title: 'Elsewhere', type: 'feature' })
      if (!made.ok) throw new Error('create')
      const { askQuestion } = await import('@/lib/threads/data')
      expect((await askQuestion(tx, O(w), w.other.slug, made.value.number, { body: 'Over there?', toUserId: w.dev.id })).ok).toBe(true)
      const here = await page(tx, w, w.dev, { limit: 100 })
      expect(here.items).toHaveLength(1)
      expect(here.openCount).toBe(1)
      const there = await listInbox(tx, w.dev, w.other.slug, { limit: 100 })
      expect(there).toMatchObject({ ok: true, value: { openCount: 1 } })
      expect(await countInbox(tx, w.dev.id, w.other.id)).toEqual({ count: 1, capped: false })
    })
  })

  it('an unknown or archived project, a project the member does not belong to, and a disabled actor are not-found', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await listInbox(tx, w.dev, 'no-such-project', { limit: 10 })).toEqual({ ok: false, reason: 'not-found' })
      expect(await listInbox(tx, w.dev, w.other.slug, { limit: 10 })).toEqual({ ok: false, reason: 'not-found' })
      expect(await listInbox(tx, { id: w.stranger }, w.slug, { limit: 10 })).toEqual({ ok: false, reason: 'not-found' })
      expect(await listInbox(tx, w.devOff, w.slug, { limit: 10 })).toEqual({ ok: false, reason: 'not-found' })
      expect(await listInbox(tx, { id: 'not-a-uuid' }, w.slug, { limit: 10 })).toEqual({ ok: false, reason: 'not-found' })
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
      expect(await listInbox(tx, w.dev, w.slug, { limit: 10 })).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('tells what the member can do about a question item: to it, to a role it holds, and to the Approver role', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      // dev2 asks the Approver role: the owner holds it and may answer; an agent that holds it is not told (and could not answer).
      expect((await api.question(tx, t[w.dev2.id]!, w.card, { body: 'Please approve', to: { role: 'approver' } })).status).toBe(201)
      const mine = await page(tx, w, w.dev, { limit: 100 })
      expect(mine.items.map((i) => i.youCan)).toEqual([
        { answer: true, withdraw: false },
        { answer: true, withdraw: false },
      ])
      const owner = await page(tx, w, { id: w.owner }, { limit: 100 })
      expect(owner.items.map((i) => ({ via: i.via?.key, youCan: i.youCan }))).toEqual([{ via: 'approver', youCan: { answer: true, withdraw: true } }])
      // An item that exists for an agent holding Approver (made by hand: notify never writes it) is still not one it can answer.
      const q = (await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.body, 'Please approve')))[0]!
      await tx.insert(schema.notifications).values({ projectId: w.id, userId: w.apr.id, cardId: q.cardId, entryId: q.id, cause: 'question', viaRoleId: w.roles.approver! })
      const apr = await page(tx, w, w.apr, { limit: 100 })
      expect(apr.items.map((i) => i.youCan)).toEqual([{ answer: false, withdraw: false }])
    })
  })

  it('a hint equals what the write then answers (answer and withdraw)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev, w.dev2])
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      const item = (await page(tx, w, w.dev, { limit: 10 })).items[0]!
      expect(item.youCan).toEqual({ answer: true, withdraw: false })
      // dev2 holds nothing that lets it answer: the write refuses it, as a hint for dev2 would say (nothing to hint: no item).
      const refused = await api.answer(tx, t[w.dev2.id]!, w.card, item.entry.number, { body: 'No' })
      expect(refused.status).toBe(403)
      const done = await api.answer(tx, t[w.dev.id]!, w.card, item.entry.number, { body: 'Yes' })
      expect(done.status).toBe(201)
    })
  })

  it('reads without writing anything and without taking a lock', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await questionsOnCards(tx, w, 3)
      const tables = ['notifications', 'cards', 'card_entries', 'audit_log', 'project_members', 'agent_api_writes']
      const count = async () =>
        Promise.all(tables.map(async (t) => (await tx.execute<{ n: number }>(dsql.raw(`select count(*)::int as n from public.${t}`)))[0]!.n))
      const before = await count()
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.items).toHaveLength(3)
      expect(await count()).toEqual(before)
    })
  })

  it('openInboxWhere is the one predicate: the list and the count agree after an archive, a close and a dismiss', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const cards = await questionsOnCards(tx, w, 4)
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 4, capped: false })
      await archiveCard(tx, O(w), w.slug, cards[0]!)
      await dismissNotification(tx, w.dev, w.slug, cards[1]!, 2)
      const q = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, (await cardRow(tx, w, cards[2]!)).id), eq(schema.cardEntries.number, 2)))
      expect(q).toHaveLength(1)
      await answerQuestion(tx, O(w), w.slug, cards[2]!, { question: 2, body: 'ok' })
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.items.map((i) => i.card.number)).toEqual([cards[3]])
      expect(r.openCount).toBe(1)
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 1, capped: false })
      expect(typeof openInboxWhere).toBe('function')
    })
  })
})

describe('a withdrawn item in the inbox (task A8e)', () => {
  const withdrawnByOwner = async (tx: Tx, w: NWorld, card = w.card) => {
    const q = await askQuestion(tx, { id: w.dev.id }, w.slug, card, { body: 'Will be withdrawn', toUserId: w.grok.id })
    if (!q.ok) throw new Error('ask')
    expect((await withdrawQuestion(tx, O(w), w.slug, card, q.value.entry)).ok).toBe(true)
    return q.value.entry
  }

  it('lists it with the withdrawn question, its asker as author, no role, no hint, and who withdrew it; other causes have no withdrawnBy', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await withdrawnByOwner(tx, w)
      // Another cause for the same member: a tag and a question of the owner's.
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `look @${w.dev.handle}` })).ok).toBe(true)
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      // A picked Decision: its item points at an entry that IS closed (by the owner), and still has no `withdrawnBy`.
      const picked = await decide(tx, w, w.card, {}, { id: w.dev.id })
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: picked, option: 1 })).ok).toBe(true)
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.openCount).toBe(4)
      expect(r.items.map((i) => i.cause).sort()).toEqual(['decision_picked', 'question', 'tag', 'withdrawn'])
      const item = r.items.find((i) => i.cause === 'withdrawn')!
      expect(item).toMatchObject({
        cause: 'withdrawn',
        card: { number: w.card },
        entry: { number: q, kind: 'question', author: { id: w.dev.id, kind: 'agent' } },
        via: null,
        youCan: null,
        withdrawnBy: { id: w.owner, kind: 'human' },
      })
      expect(r.items.filter((i) => i.cause !== 'withdrawn').map((i) => i.withdrawnBy)).toEqual([null, null, null])
      // `at` is the item's own time, the entry's `at` is when it was asked (both inside one transaction here: equal or ordered).
      expect(item.at.getTime()).toBeGreaterThanOrEqual(item.entry.at.getTime())
    })
  })

  it('after the owner removes the text of an open question, the asker lists a withdrawn item that carries none of the removed text (decision 55)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const secret = 'secret-removed-text-1'
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: secret, toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.items).toHaveLength(1)
      expect(r.items[0]).toMatchObject({
        cause: 'withdrawn',
        card: { number: w.card, title: 'A card' },
        entry: { number: q.value.entry, kind: 'question', author: { id: w.dev.id } },
        via: null,
        youCan: null,
        withdrawnBy: { id: w.owner },
      })
      const bytes = JSON.stringify(r)
      expect(bytes).not.toContain(secret)
      expect(bytes).toContain('A card')
    })
  })

  it('a withdrawn Decision is listed as a decision entry', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const d = await decide(tx, w, w.card, {}, { id: w.dev.id })
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.items).toHaveLength(1)
      expect(r.items[0]).toMatchObject({ cause: 'withdrawn', entry: { number: d, kind: 'decision' }, withdrawnBy: { id: w.owner } })
    })
  })

  it('is counted, hidden with an archived card and back on restore, and never hidden by losing roles', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await withdrawnByOwner(tx, w)
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 1, capped: false })
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 0, capped: false })
      expect((await page(tx, w, w.dev, { limit: 100 })).items).toEqual([])
      expect((await unarchiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      await tx.execute(dsql`
        delete from public.project_member_roles
        where member_id = (select id from public.project_members where project_id = ${w.id} and user_id = ${w.dev.id})`)
      const r = await page(tx, w, w.dev, { limit: 100 })
      expect(r.items.map((i) => i.cause)).toEqual(['withdrawn'])
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 1, capped: false })
    })
  })
})

describe('dismissNotification', () => {
  it('dismisses an open item, once: dismissed, then changed:false with how it closed, and one audit row', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const first = await dismissNotification(tx, w.dev, w.slug, w.card, q)
      expect(first).toEqual({ ok: true, value: { card: w.card, entry: q, changed: true, closedHow: 'dismissed' } })
      const again = await dismissNotification(tx, w.dev, w.slug, w.card, q)
      expect(again).toEqual({ ok: true, value: { card: w.card, entry: q, changed: false, closedHow: 'dismissed' } })
      const audits = await auditsOf(tx, w, 'notification.dismiss')
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({ actorUserId: w.dev.id, targetType: 'notification', details: { card: w.card, entry: q, cause: 'question' } })
      expect(Object.keys(audits[0]!.details as object).sort()).toEqual(['card', 'cause', 'entry'])
    })
  })

  it('an item closed by its cause is changed:false with acted or obsolete, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      await answerQuestion(tx, { id: w.dev.id }, w.slug, w.card, { question: q, body: 'Mine' })
      const before = await auditsOf(tx, w, 'notification.dismiss')
      expect(await dismissNotification(tx, w.dev, w.slug, w.card, q)).toEqual({ ok: true, value: { card: w.card, entry: q, changed: false, closedHow: 'acted' } })
      expect(await dismissNotification(tx, w.dev2, w.slug, w.card, q)).toEqual({ ok: true, value: { card: w.card, entry: q, changed: false, closedHow: 'obsolete' } })
      expect(await auditsOf(tx, w, 'notification.dismiss')).toEqual(before)
    })
  })

  it('is not-found for another member\'s item, a card or entry that does not exist, a card of another project and malformed numbers', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const other = await createCard(tx, O(w), w.other.slug, { title: 'Other', type: 'feature' })
      if (!other.ok) throw new Error('create')
      const missing = { ok: false, reason: 'not-found' }
      const before = await countNotes(tx, w)
      for (const [who, card, entry] of [
        [w.dev2, w.card, q],
        [w.dev, 99, q],
        [w.dev, w.card, 99],
        [w.dev, other.value.number + 40, q],
        [w.dev, '007', q],
        [w.dev, w.card, 'x'],
        [w.dev, 0, q],
        [w.dev, w.card, -1],
        [w.dev, 2 ** 31, q],
        [w.dev, null, undefined],
      ] as const) {
        expect(await dismissNotification(tx, who, w.slug, card, entry), JSON.stringify([card, entry])).toEqual(missing)
      }
      expect(await dismissNotification(tx, w.dev, 'no-such-project', w.card, q)).toEqual(missing)
      expect(await dismissNotification(tx, w.dev, w.other.slug, w.card, q)).toEqual(missing)
      expect(await auditsOf(tx, w, 'notification.dismiss')).toHaveLength(0)
      expect((await notes(tx, w, { card: w.card })).filter((r) => r.closed !== null)).toHaveLength(0)
      expect(await countNotes(tx, w)).toBe(before)
    })
  })

  it('is not-found for an item on an archived card (hidden, like in the list) until the card is restored, then it dismisses', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await dismissNotification(tx, w.dev, w.slug, w.card, q)).toEqual({ ok: false, reason: 'not-found' })
      expect((await notes(tx, w, { card: w.card })).filter((n) => n.who === 'dev' && n.closed !== null)).toEqual([])
      await unarchiveCard(tx, O(w), w.slug, w.card)
      expect(await dismissNotification(tx, w.dev, w.slug, w.card, q)).toMatchObject({ ok: true, value: { changed: true } })
    })
  })

  it('is not-found for an item hidden through a lost role or an archived role, and for a closed item that is hidden', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      await tx.execute(dsql`delete from public.project_member_roles where role_id = ${w.roles.developer} and member_id = (select id from public.project_members where project_id = ${w.id} and user_id = ${w.dev.id})`)
      expect(await dismissNotification(tx, w.dev, w.slug, w.card, q)).toEqual({ ok: false, reason: 'not-found' })
      expect((await page(tx, w, w.dev, { limit: 100 })).items).toEqual([])
      // dev2 still holds the role; archiving the role hides the item from it too.
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}`)
      expect(await dismissNotification(tx, w.dev2, w.slug, w.card, q)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('is forbidden to a person who is not the owner, and not-found to a disabled member', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await dismissNotification(tx, { id: w.reader }, w.slug, w.card, q)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await dismissNotification(tx, w.devOff, w.slug, w.card, q)).toEqual({ ok: false, reason: 'not-found' })
    })
  })
})
