import { appendFileSync } from 'node:fs'
import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, createCard, unarchiveCard } from '@/lib/cards/data'
import { countInbox, countInboxAll, dismissNotification, inboxCountQuery, inboxPageQuery, listInbox, listInboxAll, type InboxPageCursor, type OwnerInboxItem } from '@/lib/notifications/data'
import { tokenFor } from './agent-api-support'
import { sql } from './helpers'
import { api, bulkItems, nworld, tokens, type NWorld } from './notifications-support'
import { O, cardRow, inRollback, type Tx } from './threads-support'
import { ask } from './workflow-support'

// The owner's inbox page at the data level (task A9): `listInboxAll` and `countInboxAll` read the ONE inbox rule across every project
// the actor can see, newest first. Every test runs in a transaction that is rolled back.

afterAll(async () => {
  await sql.end()
})

type Page = Awaited<ReturnType<typeof listInboxAll>>

async function pageOf(tx: Tx, who: { id: string }, o: { before?: InboxPageCursor; limit: number }): Promise<Page> {
  return listInboxAll(tx, who, o)
}

/** Every page, from the newest, following `pageCursor` of the last item, so the whole list in order. */
async function allPages(tx: Tx, who: { id: string }, limit: number): Promise<{ items: OwnerInboxItem[]; pages: number }> {
  const items: OwnerInboxItem[] = []
  let before: InboxPageCursor | undefined
  for (let pages = 1; pages < 400; pages += 1) {
    const r = await pageOf(tx, who, { before, limit })
    items.push(...r.items)
    if (!r.hasMore) return { items, pages }
    before = r.items.at(-1)!.pageCursor
  }
  throw new Error('paging did not end')
}

const label = (i: OwnerInboxItem) => `${i.project.slug}:${i.card.number}:${i.entry.number}`

/** The second project's own agent (it belongs to the other project only) and a card there. */
async function otherProject(tx: Tx, w: NWorld) {
  const made = await createCard(tx, O(w), w.other.slug, { title: 'Elsewhere', type: 'feature' })
  if (!made.ok) throw new Error('create')
  const token = await tokenFor(tx, w, w.elsewhere.id, w.other.id, w.other.slug)
  return { card: made.value.number, token }
}

/** An agent's blocking question to the Approver role of a project: an item for its owner, through the role. */
async function approverQuestion(tx: Tx, token: string, card: number, body = 'Please approve') {
  const r = await api.question(tx, token, card, { body, blocking: true, to: { role: 'approver' } })
  expect(r.status, body).toBe(201)
}

/**
 * One entry by `author` on a card and one open item about it for `userId`, with the written-at time and the id the test chooses (a
 * notification's id, cause and time never change after the insert, so a test that needs its own order writes the row itself).
 * `question` makes a blocking question addressed to the Approver role, through which the item reaches `userId`.
 */
async function seed(
  tx: Tx,
  o: { project: string; card: number; author: string; userId: string; at: string; id?: string; cause?: 'answer' | 'question'; roleId?: string },
): Promise<{ entry: number; id: string }> {
  const question = o.cause === 'question'
  const rows = await tx.execute<{ id: string; number: number }>(dsql`
    with c as (
      update public.cards set last_entry_number = last_entry_number + 1
      where project_id = ${o.project}::uuid and number = ${o.card}::int returning id, last_entry_number as number
    ),
    e as (
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id)
      select ${o.project}::uuid, c.id, c.number, ${question ? 'question' : 'comment'}::text, ${o.author}::uuid, 'seeded', ${question}::boolean, ${question ? o.roleId! : null}::uuid from c
      returning id, card_id, number
    ),
    n as (
      insert into public.notifications (id, project_id, user_id, card_id, entry_id, cause, via_role_id, created_at)
      select coalesce(${o.id ?? null}::uuid, gen_random_uuid()), ${o.project}::uuid, ${o.userId}::uuid, e.card_id, e.id, ${o.cause ?? 'answer'}::text, ${question ? o.roleId! : null}::uuid, ${o.at}::timestamptz from e
      returning id
    )
    select n.id, e.number from n, e`)
  return { entry: rows[0]!.number, id: rows[0]!.id }
}

/** `count` open items for `userId` on a card, written in one statement with their times spread over 30 days (for the measurement). */
async function bulkSpread(tx: Tx, o: { project: string; card: number; author: string; userId: string; count: number }) {
  await tx.execute(dsql`
    with c as (
      update public.cards set last_entry_number = last_entry_number + ${o.count}::int
      where project_id = ${o.project}::uuid and number = ${o.card}::int returning id, last_entry_number as last
    ),
    e as (
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
      select ${o.project}::uuid, c.id, c.last - ${o.count}::int + g, 'comment', ${o.author}::uuid, 'bulk' from c, generate_series(1, ${o.count}::int) as g
      returning id, card_id
    )
    insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
    select ${o.project}::uuid, ${o.userId}::uuid, e.card_id, e.id, 'answer', now() - (random() * interval '30 days') from e`)
}

describe('listInboxAll: a withdrawn item (decision 49)', () => {
  it('names who withdrew the entry (the owner\'s page joins the closer), and no other cause has withdrawnBy', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // A question by the Developer agent, withdrawn by the owner, and the item the owner holds for it (written by hand: in practice
      // the asker of a withdrawn question is told, and here the viewer stands in for the asker).
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      await tx.execute(dsql`
        with c as (select id from public.cards where project_id = ${w.id}::uuid and number = ${w.card}::int),
        e as (
          update public.card_entries set closed_at = now(), closed_by_user_id = ${w.dev.id}::uuid, closed_how = 'withdrawn'
          where card_id = (select id from c) and number = ${q}::int returning id, project_id, card_id
        )
        insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
        select project_id, ${w.owner}::uuid, card_id, id, 'withdrawn', now() from e`)
      const r = await listInboxAll(tx, O(w), { limit: 50 })
      const item = r.items.find((i) => i.cause === 'withdrawn')!
      expect(item).toMatchObject({ cause: 'withdrawn', via: null, youCan: null, withdrawnBy: { id: w.dev.id, kind: 'agent' } })
      expect(r.items.filter((i) => i.cause !== 'withdrawn').every((i) => i.withdrawnBy === null)).toBe(true)
    })
  })
})

describe('listInboxAll', () => {
  it('lists the actor\'s items of every project, newest first, by when each was written and not by number or insertion order', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const o = await otherProject(tx, w)
      // Five items, written in an order that matches neither the order shown nor an ascending one: main #1 (t3), other #1 (t1), main #2 (t5),
      // main #3 (t2), other #2 (t4), each a blocking question to the Approver role by an agent of its project.
      const mainCards = [w.card]
      for (const title of ['Two', 'Three']) {
        const c = await createCard(tx, O(w), w.slug, { title, type: 'feature' })
        if (!c.ok) throw new Error('create')
        mainCards.push(c.value.number)
      }
      const second = await createCard(tx, O(w), w.other.slug, { title: 'Elsewhere 2', type: 'feature' })
      if (!second.ok) throw new Error('create')
      const base = { userId: w.owner, cause: 'question' as const }
      const inMain = { ...base, project: w.id, author: w.dev2.id, roleId: w.roles.approver! }
      const inOther = { ...base, project: w.other.id, author: w.elsewhere.id, roleId: w.other.roles.approver! }
      await seed(tx, { ...inMain, card: mainCards[0]!, at: '2026-12-10T10:00:00.300000Z' })
      await seed(tx, { ...inOther, card: o.card, at: '2026-12-10T10:00:00.100000Z' })
      await seed(tx, { ...inMain, card: mainCards[1]!, at: '2026-12-10T10:00:00.500000Z' })
      await seed(tx, { ...inMain, card: mainCards[2]!, at: '2026-12-10T10:00:00.200000Z' })
      await seed(tx, { ...inOther, card: second.value.number, at: '2026-12-10T10:00:00.400000Z' })
      const r = await pageOf(tx, O(w), { limit: 100 })
      expect(r.items.map((i) => i.pageCursor.at)).toEqual([
        '2026-12-10T10:00:00.500000Z',
        '2026-12-10T10:00:00.400000Z',
        '2026-12-10T10:00:00.300000Z',
        '2026-12-10T10:00:00.200000Z',
        '2026-12-10T10:00:00.100000Z',
      ])
      expect(r.items.map(label)).toEqual([`${w.slug}:${mainCards[1]}:2`, `${w.other.slug}:${second.value.number}:2`, `${w.slug}:${mainCards[0]}:2`, `${w.slug}:${mainCards[2]}:2`, `${w.other.slug}:${o.card}:2`])
      expect(r.openCount).toBe(5)
      expect(r.hasMore).toBe(false)
      const first = r.items[0]!
      expect(first).toMatchObject({
        cause: 'question',
        project: { slug: w.slug, name: 'Shop' },
        card: { number: mainCards[1], title: 'Two', stage: { key: 'backlog', name: 'Backlog' } },
        entry: { number: 2, kind: 'question', blocking: true, author: { id: w.dev2.id, kind: 'agent' } },
        via: { key: 'approver', name: 'Approver' },
        youCan: { answer: true, withdraw: true },
        addressee: { kind: 'role', role: { key: 'approver', name: 'Approver' } },
      })
    })
  })

  it('breaks a tie of created_at by the notification id, descending, and pages across the tie exactly once', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // Three rows written at one instant, with chosen ids: by entry number e1, e2, e3 they get the ids 2, 3, 1, so the order shown by
      // id descending is e2, e1, e3: neither the order written (e1, e2, e3) nor its reverse.
      const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003']
      const give = [ids[1]!, ids[2]!, ids[0]!]
      const entries: number[] = []
      for (const id of give) entries.push((await seed(tx, { project: w.id, card: w.card, author: w.dev2.id, userId: w.owner, at: '2026-12-10T10:00:00.000000Z', id })).entry)
      const whole = await pageOf(tx, O(w), { limit: 100 })
      expect(whole.items.map((i) => i.entry.number)).toEqual([entries[1], entries[0], entries[2]])
      expect(whole.items.map((i) => i.pageCursor.id)).toEqual([ids[2], ids[1], ids[0]])
      const seen: string[] = []
      let before: InboxPageCursor | undefined
      for (let guard = 0; guard < 6; guard += 1) {
        const r = await pageOf(tx, O(w), { before, limit: 1 })
        seen.push(...r.items.map((i) => i.pageCursor.id))
        if (!r.hasMore) break
        before = r.items.at(-1)!.pageCursor
      }
      expect(seen).toEqual([ids[2], ids[1], ids[0]])
    })
  })

  it('pages 50 at a time with hasMore, and every page together is the whole list once', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 55)
      const first = await pageOf(tx, O(w), { limit: 50 })
      expect(first.items).toHaveLength(50)
      expect(first.hasMore).toBe(true)
      expect(first.openCount).toBe(55)
      const second = await pageOf(tx, O(w), { before: first.items.at(-1)!.pageCursor, limit: 50 })
      expect(second.items).toHaveLength(5)
      expect(second.hasMore).toBe(false)
      const keys = [...first.items, ...second.items].map((i) => i.pageCursor.id)
      expect(new Set(keys).size).toBe(55)
      // A limit above the page maximum is cut to it, and a limit that is not a number is the default.
      expect((await pageOf(tx, O(w), { limit: 1000 })).items).toHaveLength(55)
      expect((await pageOf(tx, O(w), { limit: Number.NaN })).items).toHaveLength(50)
    })
  })

  it('is the same rule as listInbox: the pages together equal each project\'s list, with the same youCan', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2, w.dev])
      const o = await otherProject(tx, w)
      // Questions to the Approver role and to the owner, an answer, a tag: several causes in both projects.
      await approverQuestion(tx, t[w.dev2.id]!, w.card)
      await approverQuestion(tx, o.token, o.card)
      const owned = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect((await api.answer(tx, t[w.dev.id]!, w.card, owned, { body: 'Done' })).status).toBe(201)
      await bulkItems(tx, w, w.card, w.owner, 6)
      const everything = await allPages(tx, O(w), 4)
      expect(everything.pages).toBeGreaterThan(1)
      for (const project of [w.slug, w.other.slug]) {
        const per = await listInbox(tx, O(w), project, { limit: 100 })
        if (!per.ok) throw new Error('listInbox')
        const mine = everything.items.filter((i) => i.project.slug === project)
        const shape = (i: { card: { number: number }; entry: { number: number }; cause: string; youCan: unknown; via: unknown }) => JSON.stringify([i.card.number, i.entry.number, i.cause, i.youCan, i.via])
        expect(mine.map(shape).sort()).toEqual(per.value.items.map(shape).sort())
        expect(mine).toHaveLength(per.value.openCount)
      }
      expect(everything.items.length).toBeGreaterThanOrEqual(9)
    })
  })

  it('never lists another member\'s items, and a person sees only the projects they belong to', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      const o = await otherProject(tx, w)
      await approverQuestion(tx, t[w.dev2.id]!, w.card, 'for the owner')
      await approverQuestion(tx, o.token, o.card, 'for the owner, elsewhere')
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      await ask(tx, w, w.card, { toUserId: w.reader })
      // An item for the agent that belongs to the other project only.
      const { askQuestion } = await import('@/lib/threads/data')
      expect((await askQuestion(tx, O(w), w.other.slug, o.card, { body: 'Over there?', toUserId: w.elsewhere.id })).ok).toBe(true)
      const owner = await pageOf(tx, O(w), { limit: 100 })
      expect(owner.items).toHaveLength(2)
      expect(new Set(owner.items.map((i) => i.project.slug))).toEqual(new Set([w.slug, w.other.slug]))
      const dev = await pageOf(tx, { id: w.dev.id }, { limit: 100 })
      expect(dev.items.map((i) => [i.project.slug, i.cause])).toEqual([[w.slug, 'question']])
      const reader = await pageOf(tx, { id: w.reader }, { limit: 100 })
      expect(reader.items.map((i) => [i.project.slug, i.cause])).toEqual([[w.slug, 'question']])
      expect(reader.openCount).toBe(1)
      expect(await countInboxAll(tx, { id: w.reader })).toEqual({ count: 1, capped: false })
      // Seen from the other project only: its own item, and none of the main project's.
      const away = await pageOf(tx, { id: w.elsewhere.id }, { limit: 100 })
      expect(away.items.map((i) => [i.project.slug, i.cause])).toEqual([[w.other.slug, 'question']])
      expect(away.items[0]!.addressee).toMatchObject({ kind: 'user', user: { id: w.elsewhere.id } })
      expect(away.items[0]!.youCan).toEqual({ answer: true, withdraw: false })
      expect(await countInboxAll(tx, { id: w.stranger })).toEqual({ count: 0, capped: false })
      expect((await pageOf(tx, { id: w.stranger }, { limit: 100 })).items).toEqual([])
    })
  })

  it('a cursor copied from another person\'s session pages only the caller\'s own rows', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // The owner's six items are at 10:00:01 to :06, the reader's four in between and after (:01.5, :02.5, :03.5, :05.5).
      for (const s of [3, 1, 6, 2, 5, 4]) await seed(tx, { project: w.id, card: w.card, author: w.dev2.id, userId: w.owner, at: `2026-12-10T10:00:0${s}.000000Z` })
      for (const at of ['05.500000', '01.500000', '03.500000', '02.500000']) await seed(tx, { project: w.id, card: w.card, author: w.dev2.id, userId: w.reader, at: `2026-12-10T10:00:${at}Z` })
      // The owner's third item from the newest (:04) is copied into the reader's address.
      const ownersFirst = await pageOf(tx, O(w), { limit: 3 })
      const copied = ownersFirst.items.at(-1)!.pageCursor
      expect(copied.at).toBe('2026-12-10T10:00:04.000000Z')
      const ownersIds = new Set((await allPages(tx, O(w), 50)).items.map((i) => i.pageCursor.id))
      expect(ownersIds.size).toBe(6)
      const readers = await pageOf(tx, { id: w.reader }, { before: copied, limit: 100 })
      for (const i of readers.items) expect(ownersIds.has(i.pageCursor.id)).toBe(false)
      // Only the reader's own rows, older than the position: :03.5, :02.5, :01.5 (the one at :05.5 is newer than it).
      expect(readers.items.map((i) => i.pageCursor.at)).toEqual(['2026-12-10T10:00:03.500000Z', '2026-12-10T10:00:02.500000Z', '2026-12-10T10:00:01.500000Z'])
      expect((await allPages(tx, { id: w.reader }, 50)).items).toHaveLength(4)
      // A cursor naming no row at all is only a position: nothing newer than it, nothing of anybody else's.
      const nowhere = await pageOf(tx, { id: w.reader }, { before: { at: '2020-01-01T00:00:00.000000Z', id: '00000000-0000-4000-8000-000000000000' }, limit: 100 })
      expect(nowhere.items).toEqual([])
      // A cursor the data layer cannot read at all is ignored: the newest page, never an error.
      const junk = await pageOf(tx, { id: w.reader }, { before: { at: "x'; drop table notifications; --", id: 'nope' }, limit: 100 })
      expect(junk.items).toHaveLength(4)
    })
  })

  it('never lists the items of an archived project, a disabled actor or an unknown id', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      const o = await otherProject(tx, w)
      await approverQuestion(tx, t[w.dev2.id]!, w.card)
      await approverQuestion(tx, o.token, o.card)
      expect((await pageOf(tx, O(w), { limit: 10 })).openCount).toBe(2)
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.other.id}::uuid`)
      const r = await pageOf(tx, O(w), { limit: 10 })
      expect(r.items.map((i) => i.project.slug)).toEqual([w.slug])
      expect(r.openCount).toBe(1)
      expect(await countInboxAll(tx, O(w))).toEqual({ count: 1, capped: false })
      const empty = { items: [], hasMore: false, openCount: 0, openCountCapped: false }
      expect(await pageOf(tx, w.devOff, { limit: 10 })).toEqual(empty)
      expect(await pageOf(tx, { id: '00000000-0000-4000-8000-0000000000aa' }, { limit: 10 })).toEqual(empty)
      expect(await pageOf(tx, { id: 'not-a-uuid' }, { limit: 10 })).toEqual(empty)
      expect(await countInboxAll(tx, w.devOff)).toEqual({ count: 0, capped: false })
      expect(await countInboxAll(tx, { id: 'not-a-uuid' })).toEqual({ count: 0, capped: false })
    })
  })

  it('hides, and does not count, an item on an archived card, through a lost role or through an archived role, and brings it back', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      await approverQuestion(tx, t[w.dev2.id]!, w.card)
      const both = async () => [(await pageOf(tx, O(w), { limit: 10 })).items.length, (await countInboxAll(tx, O(w))).count]
      expect(await both()).toEqual([1, 1])
      await archiveCard(tx, O(w), w.slug, w.card)
      expect(await both()).toEqual([0, 0])
      await unarchiveCard(tx, O(w), w.slug, w.card)
      expect(await both()).toEqual([1, 1])
      // The owner loses the Approver role: the item reached him through it.
      const [member] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, w.owner)))
      const held = await tx.select().from(schema.projectMemberRoles).where(and(eq(schema.projectMemberRoles.memberId, member!.id), eq(schema.projectMemberRoles.roleId, w.roles.approver!)))
      expect(held).toHaveLength(1)
      await tx.execute(dsql`delete from public.project_member_roles where member_id = ${member!.id}::uuid and role_id = ${w.roles.approver!}::uuid`)
      expect(await both()).toEqual([0, 0])
      await tx.insert(schema.projectMemberRoles).values({ projectId: w.id, memberId: member!.id, roleId: w.roles.approver! })
      expect(await both()).toEqual([1, 1])
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.approver!}::uuid`)
      expect(await both()).toEqual([0, 0])
      await tx.execute(dsql`update public.project_roles set archived_at = null where id = ${w.roles.approver!}::uuid`)
      expect(await both()).toEqual([1, 1])
    })
  })

  it('a dismissed or answered item leaves the list and the count', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      await approverQuestion(tx, t[w.dev2.id]!, w.card, 'one')
      await approverQuestion(tx, t[w.dev2.id]!, w.card, 'two')
      expect((await pageOf(tx, O(w), { limit: 10 })).openCount).toBe(2)
      expect(await dismissNotification(tx, O(w), w.slug, w.card, 2)).toMatchObject({ ok: true, value: { changed: true } })
      const r = await pageOf(tx, O(w), { limit: 10 })
      expect(r.items.map((i) => i.entry.number)).toEqual([3])
      expect(r.openCount).toBe(1)
      // Dismissing never answers: the question is still open on the card.
      const [question] = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, (await cardRow(tx, w)).id), eq(schema.cardEntries.number, 2)))
      expect(question!.closedAt).toBeNull()
    })
  })
})

describe('countInboxAll', () => {
  it('equals the number of items listed, and stops at 1,000 with capped', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 12)
      expect(await countInboxAll(tx, O(w))).toEqual({ count: 12, capped: false })
      expect((await allPages(tx, O(w), 5)).items).toHaveLength(12)
      await bulkItems(tx, w, w.card, w.owner, 988)
      expect(await countInboxAll(tx, O(w))).toEqual({ count: 1000, capped: false })
      await bulkItems(tx, w, w.card, w.owner, 5)
      expect(await countInboxAll(tx, O(w))).toEqual({ count: 1000, capped: true })
      const first = await pageOf(tx, O(w), { limit: 50 })
      expect(first).toMatchObject({ openCount: 1000, openCountCapped: true, hasMore: true })
      // The count agrees with the per-project rule, capped the same way.
      expect(await countInbox(tx, w.owner, w.id)).toEqual({ count: 1000, capped: true })
    })
  })

  it('reads at most cap + 1 rows, whatever the actor has (the database is asked how many rows the bounded statement returns)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 30)
      expect(await countInboxAll(tx, O(w), 10)).toEqual({ count: 10, capped: true })
      expect(await countInboxAll(tx, O(w), 30)).toEqual({ count: 30, capped: false })
      expect(await countInboxAll(tx, O(w), 29)).toEqual({ count: 29, capped: true })
      // The result is the same with or without the bound, so the bound is checked in the plan: the statement hands back 11 rows, not 30.
      const query = inboxCountQuery(tx, O(w), 10).toSQL()
      let text = query.sql
      query.params.forEach((p, i) => {
        text = text.replaceAll(`$${i + 1}`, p === null ? 'null' : `'${String(p).replace(/'/g, "''")}'`)
      })
      const rows = await tx.execute<{ 'QUERY PLAN': { Plan: { 'Actual Rows': number } }[] }>(dsql.raw(`explain (analyze, format json) ${text}`))
      expect(rows[0]!['QUERY PLAN'][0]!.Plan['Actual Rows']).toBe(11)
    })
  })
})

describe('what a read of the owner\'s inbox writes', () => {
  it('writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 5)
      const tables = ['notifications', 'cards', 'card_entries', 'audit_log', 'project_members', 'agent_api_writes']
      const count = async () => Promise.all(tables.map(async (t) => (await tx.execute<{ n: number }>(dsql.raw(`select count(*)::int as n from public.${t}`)))[0]!.n))
      const before = await count()
      expect((await pageOf(tx, O(w), { limit: 100 })).items).toHaveLength(5)
      await countInboxAll(tx, O(w))
      expect(await count()).toEqual(before)
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------- the plan

type PlanNode = { 'Node Type': string; 'Index Name'?: string; 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: PlanNode[] }
const walk = (n: PlanNode, out: PlanNode[] = []): PlanNode[] => {
  out.push(n)
  for (const c of n.Plans ?? []) walk(c, out)
  return out
}

describe('the plan of the newest-first page (index notifications_user_open_recent_idx)', () => {
  it('is an index range under a Limit with no Sort over the rows, for the newest page and for a deep page', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const extra = await createCard(tx, O(w), w.slug, { title: 'Second', type: 'feature' })
      if (!extra.ok) throw new Error('create')
      await bulkSpread(tx, { project: w.id, card: w.card, author: w.dev2.id, userId: w.owner, count: 2000 })
      await bulkSpread(tx, { project: w.id, card: extra.value.number, author: w.dev2.id, userId: w.owner, count: 1500 })
      for (const table of ['notifications', 'card_entries', 'cards']) await tx.execute(dsql.raw(`analyze public.${table}`))
      // A deep page: the position of the 40th page of 50.
      let before: InboxPageCursor | undefined
      for (let p = 0; p < 40; p += 1) before = (await pageOf(tx, O(w), { before, limit: 50 })).items.at(-1)!.pageCursor
      for (const [label, cursor] of [['newest page', undefined], ['deep page', before]] as const) {
        const q = inboxPageQuery(tx, O(w), { before: cursor, limit: 50 }).toSQL()
        let text = q.sql
        q.params.forEach((p, i) => {
          text = text.replaceAll(`$${i + 1}`, p === null ? 'null' : `'${String(p).replace(/'/g, "''")}'`)
        })
        const rows = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(dsql.raw(`explain (analyze, format json) ${text}`))
        const nodes = walk(rows[0]!['QUERY PLAN'][0]!.Plan)
        const scans = nodes.filter((n) => n['Relation Name'] === 'notifications' || n['Index Name']?.startsWith('notifications_'))
        expect(nodes.some((n) => n['Node Type'] === 'Sort'), `${label}: a Sort`).toBe(false)
        expect(nodes.some((n) => n['Node Type'] === 'Limit'), `${label}: no Limit`).toBe(true)
        const scan = scans.find((n) => n['Index Name'] === 'notifications_user_open_recent_idx')
        expect(scan, `${label}: the index is not used (${scans.map((n) => `${n['Node Type']} ${n['Index Name'] ?? n['Relation Name']}`).join(', ')})`).toBeDefined()
        // It reads about a page of rows, not the 3,500 the actor has.
        expect(scan!['Actual Rows'] * scan!['Actual Loops'], `${label}: rows read from the index`).toBeLessThan(200)
      }
    })
  }, 120_000)
})

// ---------------------------------------------------------------------------------------------------------------- the measurement

describe('the newest-first page with 5,000 open items (task A9)', () => {
  it('measures page 1, a deep page and the count, and reports the medians', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // 5,000 open items for the owner across two projects and three cards, by SQL.
      const o = await otherProject(tx, w)
      const extra = await createCard(tx, O(w), w.slug, { title: 'Third card', type: 'feature' })
      if (!extra.ok) throw new Error('create')
      // The times are spread over 30 days, so the sort has something to do.
      await bulkSpread(tx, { project: w.id, card: w.card, author: w.dev2.id, userId: w.owner, count: 2500 })
      await bulkSpread(tx, { project: w.other.id, card: o.card, author: w.elsewhere.id, userId: w.owner, count: 1500 })
      await bulkSpread(tx, { project: w.id, card: extra.value.number, author: w.dev2.id, userId: w.owner, count: 1000 })
      await tx.execute(dsql`analyze public.notifications`)
      const time = async <T,>(run: () => Promise<T>) => {
        const t0 = performance.now()
        const out = await run()
        return { ms: performance.now() - t0, out }
      }
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
      const page1: number[] = []
      const deep: number[] = []
      const counts: number[] = []
      let cursor: InboxPageCursor | undefined
      for (let i = 0; i < 5; i += 1) {
        const first = await time(() => pageOf(tx, O(w), { limit: 50 }))
        page1.push(first.ms)
        expect(first.out).toMatchObject({ openCountCapped: true, hasMore: true })
        cursor = (await pageOf(tx, O(w), { limit: 50 })).items.at(-1)!.pageCursor
      }
      // A deep page: the page after 40 pages of 50.
      let before: InboxPageCursor | undefined
      for (let p = 0; p < 40; p += 1) before = (await pageOf(tx, O(w), { before, limit: 50 })).items.at(-1)!.pageCursor
      for (let i = 0; i < 5; i += 1) deep.push((await time(() => pageOf(tx, O(w), { before, limit: 50 }))).ms)
      for (let i = 0; i < 5; i += 1) counts.push((await time(() => countInboxAll(tx, O(w)))).ms)
      expect(cursor).toBeDefined()
      // No assertion on time (a loaded machine would make it flaky); a run that wants the numbers names a file in A9_TIMING_FILE.
      const line = `5,000 open items: newest page median ${median(page1).toFixed(1)} ms (runs ${page1.map((x) => x.toFixed(1)).join(', ')}); deep page (after 2,000 items) median ${median(deep).toFixed(1)} ms (runs ${deep.map((x) => x.toFixed(1)).join(', ')}); count median ${median(counts).toFixed(1)} ms (runs ${counts.map((x) => x.toFixed(1)).join(', ')})\n`
      if (process.env.A9_TIMING_FILE) appendFileSync(process.env.A9_TIMING_FILE, line)
    })
  }, 120_000)
})
