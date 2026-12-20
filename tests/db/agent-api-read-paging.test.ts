import { sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { cardGet, cardsGet, criteriaGet, entriesGet } from '@/lib/agent-api/handlers'
import { decodeCardsCursor, encodeCardsCursor, encodeCriteriaCursor, encodeCursor } from '@/lib/agent-api/cursor'
import { CARD_CRITERIA_BYTES_MAX, CARD_THREAD_BYTES_MAX, CARDS_SCAN_MAX, READ_PAGE_BYTES_MAX } from '@/lib/agent-api/read-limits'
import { postComment } from '@/lib/threads/data'
import { grantRole } from './decisions-support'
import { sql } from './helpers'
import { assertNoIds, bytesOf, call, json, tokenFor } from './agent-api-support'
import { O, agentMember, inRollback, world, type Tx, type World } from './threads-support'

// Paging and byte budgets of the agent API's reads (task A8d), through the routes with real tokens, each test in a transaction that
// is rolled back. The bulk rows (hundreds of cards, entries and criteria) are inserted by SQL: the data functions would take minutes.

/** The largest answer each case produced, in bytes: printed once at the end (the figures the PR reports). */
const measured = new Map<string, number>()
const note = (what: string, bytes: number) => measured.set(what, Math.max(measured.get(what) ?? 0, bytes))

afterAll(async () => {
  for (const [what, bytes] of measured) process.stdout.write(`largest answer, ${what}: ${bytes} bytes\n`)
  await sql.end()
})

const emoji = (n: number) => '\u{1F600}'.repeat(n)

async function setup(tx: Tx) {
  const w = await world(tx)
  await grantRole(tx, w, w.agent.id, 'qa')
  const token = await tokenFor(tx, w, w.agent.id)
  return { w, token }
}

const cards = (tx: Tx, token: string | undefined, qs = '') => call(tx, 'list-cards', cardsGet, `/cards${qs}`, {}, { token })
const card = (tx: Tx, token: string | undefined, n: string | number, qs = '') => call(tx, 'get-card', cardGet, `/cards/${n}${qs}`, { number: String(n) }, { token })
const criteria = (tx: Tx, token: string | undefined, n: string | number, qs = '') => call(tx, 'list-criteria', criteriaGet, `/cards/${n}/criteria${qs}`, { number: String(n) }, { token })
const entries = (tx: Tx, token: string | undefined, n: string | number, qs = '') => call(tx, 'list-entries', entriesGet, `/cards/${n}/entries${qs}`, { number: String(n) }, { token })

const numbersOf = (body: { cards: { number: number }[] }) => body.cards.map((c) => c.number)
const sizeOf = async (res: Response) => Buffer.byteLength(await res.clone().text())

/** `count` cards after the world's own, by SQL: numbers `first` to `first + count - 1`. */
async function bulkCards(tx: Tx, w: World, count: number, o: { title?: string; blockedReason?: string; stageKey?: string } = {}): Promise<number> {
  const rows = await tx.execute<{ first: number }>(dsql`
    with p as (update public.projects set last_card_number = last_card_number + ${count}::int where id = ${w.id} returning last_card_number as last),
    ins as (
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, position, blocked_reason, blocked_at)
      select ${w.id}::uuid, p.last - ${count}::int + g, coalesce(${o.title ?? null}::text, 'Bulk ' || g), 'feature',
        (select s.id from public.project_stages s where s.project_id = ${w.id}::uuid and s.key = ${o.stageKey ?? 'backlog'}),
        ${w.owner}::uuid, g, ${o.blockedReason ?? null}::text, case when ${o.blockedReason ?? null}::text is null then null else now() end
      from p, generate_series(1, ${count}::int) g
      returning number)
    select min(number)::int as first from ins`)
  return rows[0]!.first
}

/** `count` entries on a card, by SQL: the numbers after its last one. Returns the first number. */
async function bulkEntries(
  tx: Tx,
  w: World,
  number: number,
  count: number,
  o: { body?: string; blocking?: boolean; kind?: string; toRole?: string; scrambled?: boolean } = {},
): Promise<number> {
  // `scrambled` writes the rows in a physical order that is neither ascending nor descending ((g * 7) mod count is a permutation when
  // count is not a multiple of 7), so only an ORDER BY on the entry number can put them in order.
  const rows = await tx.execute<{ first: number }>(dsql`
    with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where project_id = ${w.id}::uuid and number = ${number} returning id, last_entry_number as last),
    ins as (
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id)
      select ${w.id}::uuid, c.id, c.last - ${count}::int + g, ${o.kind ?? 'comment'}, ${w.owner}::uuid, ${o.body ?? 'x'} || ' ' || g, ${o.blocking ?? false}, ${o.toRole ?? null}::uuid
      from c, generate_series(1, ${count}::int) g
      order by case when ${o.scrambled ?? false}::boolean then (g * 7) % ${count}::int else g end
      returning number)
    select min(number)::int as first from ins`)
  return rows[0]!.first
}

/** `count` criteria on a card, by SQL, positions and numbers 1 to count after the existing ones. */
async function bulkCriteria(tx: Tx, w: World, number: number, count: number, text: string): Promise<void> {
  await tx.execute(dsql`
    with c as (update public.cards set last_criterion_number = last_criterion_number + ${count}::int where project_id = ${w.id}::uuid and number = ${number} returning id, last_criterion_number as last)
    insert into public.card_acceptance_criteria (card_id, number, text, position)
    select c.id, c.last - ${count}::int + g, ${text} || ' ' || g, c.last - ${count}::int + g from c, generate_series(1, ${count}::int) g`)
}

/** Reads a list to its end by following `next`, returning every page. */
async function walk(_tx: Tx, _token: string, first: string, get: (qs: string) => Promise<Response>): Promise<{ status: number; size: number; body: Record<string, any> }[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const pages: { status: number; size: number; body: Record<string, any> }[] = [] // eslint-disable-line @typescript-eslint/no-explicit-any
  let qs = first
  for (let i = 0; i < 400; i += 1) {
    const res = await get(qs)
    const size = await sizeOf(res)
    pages.push({ status: res.status, size, body: await json(res) })
    const next = pages[pages.length - 1]!.body.next
    if (typeof next !== 'string') return pages
    const params = new URLSearchParams(first.replace(/^\?/, ''))
    params.set('after', next)
    qs = `?${params.toString()}`
  }
  throw new Error('a list did not end')
}

describe('GET /cards: pages by number', () => {
  it('250 cards: a default page of 100 with next, then 100 and 50, every card once and in number order, the last next null', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCards(tx, w, 249) // the world's own card and these: 250
      const first = await json(await cards(tx, token))
      expect(first.cards).toHaveLength(100)
      expect(typeof first.next).toBe('string')
      const pages = await walk(tx, token, '', (qs) => cards(tx, token, qs))
      expect(pages.map((p) => p.body.cards.length)).toEqual([100, 100, 50])
      expect(pages.map((p) => p.body.next === null)).toEqual([false, false, true])
      const all = pages.flatMap((p) => numbersOf(p.body as { cards: { number: number }[] }))
      expect(all).toEqual(Array.from({ length: 250 }, (_, i) => w.card + i))
      for (const p of pages) assertNoIds(p.body)
      // `stages` keeps board order on every page.
      expect(pages[2]!.body.stages.map((s: { key: string }) => s.key)[0]).toBe('backlog')
    })
  })

  it('limit=7 pages the same cards; after keeps the stage filter; a cursor past the last card gives an empty page', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCards(tx, w, 20)
      await bulkCards(tx, w, 15, { stageKey: 'refining' })
      const pages = await walk(tx, token, '?limit=7', (qs) => cards(tx, token, qs))
      expect(pages.map((p) => p.body.cards.length)).toEqual([7, 7, 7, 7, 7, 1])
      expect(pages.flatMap((p) => numbersOf(p.body as { cards: { number: number }[] }))).toEqual(Array.from({ length: 36 }, (_, i) => w.card + i))
      const refining = await walk(tx, token, '?stage=refining&limit=6', (qs) => cards(tx, token, qs))
      const inRefining = refining.flatMap((p) => numbersOf(p.body as { cards: { number: number }[] }))
      expect(inRefining).toEqual(Array.from({ length: 15 }, (_, i) => w.card + 21 + i))
      expect(refining.every((p) => p.body.cards.every((c: { stage: { key: string } }) => c.stage.key === 'refining'))).toBe(true)
      const beyond = await json(await cards(tx, token, `?after=${encodeCardsCursor(2_000_000)}`))
      expect(beyond.cards).toEqual([])
      expect(beyond.next).toBeNull()
      expect(beyond.stages.length).toBeGreaterThan(0)
    })
  })

  it('the largest page: 100 cards with the longest titles and reasons are cut by bytes under 128 KB, and next goes on with no gap and no repeat', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCards(tx, w, 99, { title: emoji(200), blockedReason: emoji(2_000) })
      const sizes: number[] = []
      const pages: number[][] = []
      let qs = '?limit=100'
      for (let i = 0; i < 100; i += 1) {
        const res = await cards(tx, token, qs)
        expect(res.status).toBe(200)
        sizes.push(await sizeOf(res))
        const body = await json(res)
        pages.push(numbersOf(body as { cards: { number: number }[] }))
        if (body.next === null) break
        qs = `?limit=100&after=${body.next}`
      }
      expect(pages.length).toBeGreaterThan(5) // 100 cards of about 9 KB do not fit one page
      expect(pages.some((p) => p.length === 100)).toBe(false)
      for (const s of sizes) expect(s).toBeLessThanOrEqual(READ_PAGE_BYTES_MAX)
      note('GET /cards, 100 cards with the longest titles and reasons', Math.max(...sizes))
      expect(Math.max(...sizes)).toBeGreaterThan(READ_PAGE_BYTES_MAX * 0.8) // the budget was what cut them
      expect(pages.flat()).toEqual(Array.from({ length: 100 }, (_, i) => w.card + i))
    })
  })

  it('waiting=me over 1,200 cards: short pages with next, every request looks at 500 cards at most, and exactly the three waiting cards come back', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const first = await bulkCards(tx, w, 1_199) // numbers first .. first + 1198, with the world's own: 1,200 cards
      const waiting = [first + 48, first + 698, first + 1148] // numbers 50, 700 and 1,150
      for (const n of waiting) {
        await tx.execute(dsql`
          with c as (update public.cards set last_entry_number = last_entry_number + 1 where project_id = ${w.id}::uuid and number = ${n} returning id, last_entry_number as last)
          insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, addressed_user_id)
          select ${w.id}::uuid, c.id, c.last, 'question', ${w.owner}::uuid, 'Q?', ${w.agent.id}::uuid from c`)
      }
      const found: number[] = []
      const afters: number[] = [0]
      let qs = '?waiting=me'
      let requests = 0
      for (;;) {
        const res = await cards(tx, token, qs)
        expect(res.status).toBe(200)
        const body = await json(res)
        found.push(...numbersOf(body as { cards: { number: number }[] }))
        requests += 1
        if (body.next === null) break
        const cursor = decodeCardsCursor(body.next)
        expect(cursor).not.toBeNull()
        // No request looked at more than 500 cards: the next position is at most 500 numbers beyond the one it started after.
        expect(cursor! - afters[afters.length - 1]!).toBeLessThanOrEqual(CARDS_SCAN_MAX)
        afters.push(cursor!)
        qs = `?waiting=me&after=${body.next}`
        expect(requests).toBeLessThan(20)
      }
      expect(found).toEqual(waiting)
      // Cards 50, 700 and 1,150 are in three different windows of 500: three requests, two of them after a `next` that is only where
      // the scan stopped. A request that looked at more than 500 cards would have found two of them at once.
      expect(requests).toBe(3)
      // Each `next` is exactly 500 numbers beyond where its request started (the cards are numbered without a gap from the world's own).
      expect(afters).toEqual([0, w.card - 1 + 500, w.card - 1 + 1000])
    })
  })

  it('cuts blockingOpen at the LOWEST 20 numbers, in order, and counts all 25 (the rows are written in neither ascending nor descending order)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const first = await bulkEntries(tx, w, w.card, 25, { kind: 'question', blocking: true, body: 'Blocking?', toRole: w.roles.qa, scrambled: true })
      // An index on the entries would hand them back in number order whatever the query says; a sequential scan hands them back as
      // written (scrambled), so only the ORDER BY can put them right. (Local to this test's transaction, which is rolled back.)
      for (const setting of ['enable_indexscan', 'enable_bitmapscan', 'enable_indexonlyscan']) await tx.execute(dsql.raw(`set local ${setting} = off`))
      const body = await json(await cards(tx, token))
      const c = body.cards[0]
      expect(c.blockingOpen).toEqual(Array.from({ length: 20 }, (_, i) => first + i))
      expect(c.blockingOpenCount).toBe(25)
      expect(c.openQuestions).toBe(25)
    })
  })
})

describe('GET /cards/{n}: the criteria part', () => {
  it('150 criteria: the card read holds the first that fit in 64 KB, the count and where to go on; the criteria route gives the rest, once, in order', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCriteria(tx, w, w.card, 150, emoji(1_990))
      const res = await card(tx, token, w.card)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(Buffer.byteLength(JSON.stringify(body.card.criteria))).toBeLessThanOrEqual(CARD_CRITERIA_BYTES_MAX)
      note('GET /cards/{n}, the criteria part (150 criteria of 1,990 four-byte characters)', Buffer.byteLength(JSON.stringify(body.card.criteria)))
      note('GET /cards/{n}, the whole answer (150 criteria of 1,990 four-byte characters)', Buffer.byteLength(JSON.stringify(body)))
      expect(body.card.criteria.length).toBeGreaterThan(0)
      expect(body.card.criteria.length).toBeLessThanOrEqual(100)
      expect(body.card.criteria.length).toBeLessThan(150)
      expect(body.card.criteriaCount).toBe(150)
      expect(typeof body.card.criteriaNext).toBe('string')
      // The checklist reads the count, not the rows it did not load.
      expect(body.card.checklist.find((i: { key: string }) => i.key === 'criteria')?.done).toBe(true)
      const rest = await walk(tx, token, '', (qs) => criteria(tx, token, w.card, qs)) // from the start, as an agent that did not read the card
      const fromStart = rest.flatMap((p) => p.body.criteria as { number: number }[]).map((k) => k.number)
      expect(fromStart).toEqual(Array.from({ length: 150 }, (_, i) => i + 1))
      for (const p of rest) {
        expect(p.status).toBe(200)
        expect(p.body.criteriaCount).toBe(150)
        expect(p.size).toBeLessThanOrEqual(READ_PAGE_BYTES_MAX)
        note('GET /cards/{n}/criteria page (criteria of 1,990 four-byte characters)', p.size)
      }
      // From the card read's own cursor: the criteria after the ones it showed, to the end.
      const after = await walk(tx, token, `?after=${body.card.criteriaNext}`, (qs) => criteria(tx, token, w.card, qs))
      const shown = body.card.criteria.map((k: { number: number }) => k.number)
      const later = after.flatMap((p) => p.body.criteria as { number: number }[]).map((k) => k.number)
      expect([...shown, ...later]).toEqual(Array.from({ length: 150 }, (_, i) => i + 1))
    })
  })

  it('criteria that share a position are paged in number order across a page boundary (the rows are written in neither the expected nor an ascending order)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      // (number, position): expected order is by position, then number: 2, 4, 5 (position 1), then 1, 3, 6 (position 2).
      const written: [number, number][] = [[5, 1], [1, 2], [4, 1], [6, 2], [2, 1], [3, 2]]
      await tx.execute(dsql`update public.cards set last_criterion_number = 6 where project_id = ${w.id}::uuid and number = ${w.card}`)
      for (const [number, position] of written) {
        await tx.execute(dsql`
          insert into public.card_acceptance_criteria (card_id, number, text, position)
          select c.id, ${number}::int, ${`Criterion ${number}`}, ${position}::int from public.cards c where c.project_id = ${w.id}::uuid and c.number = ${w.card}`)
      }
      const expected = [2, 4, 5, 1, 3, 6]
      expect(written.map(([n]) => n)).not.toEqual(expected)
      expect(written.map(([n]) => n)).not.toEqual([...expected].sort((a, b) => a - b))
      // With the index on (card, number) the rows of a card come out in number order whatever the query asks, which is the expected
      // order of the ties: a missing tie-break would hide. A sequential scan returns them in the order they were written (above), so
      // only the ORDER BY can put them right. (Local to this test's transaction, which is rolled back.)
      await tx.execute(dsql`set local enable_indexscan = off`)
      await tx.execute(dsql`set local enable_bitmapscan = off`)
      await tx.execute(dsql`set local enable_indexonlyscan = off`)
      // Through the criteria route, two at a time: the pages cross both ties.
      const pages = await walk(tx, token, '?limit=2', (qs) => criteria(tx, token, w.card, qs))
      expect(pages.map((p) => p.body.criteria.map((k: { number: number }) => k.number))).toEqual([[2, 4], [5, 1], [3, 6]])
      // And through the card read, whole.
      const card1 = await json(await card(tx, token, w.card))
      expect(card1.card.criteria.map((k: { number: number }) => k.number)).toEqual(expected)
      // The cursor of the card read when it shows a part: the same keyset.
      const one = await json(await criteria(tx, token, w.card, '?limit=1'))
      expect(one.criteria.map((k: { number: number }) => k.number)).toEqual([2])
    })
  })

  it('a card with no more than a page of criteria has criteriaNext null; the route answers an empty page for a cursor past the last one', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCriteria(tx, w, w.card, 3, 'short')
      const body = await json(await card(tx, token, w.card))
      expect(body.card.criteria).toHaveLength(3)
      expect(body.card.criteriaNext).toBeNull()
      const past = await json(await criteria(tx, token, w.card, `?after=${encodeCriteriaCursor({ position: 999, number: 999 })}`))
      expect(past).toEqual({ criteria: [], criteriaCount: 3, next: null })
      const page = await json(await criteria(tx, token, w.card, '?limit=2'))
      expect(page.criteria.map((k: { number: number }) => k.number)).toEqual([1, 2])
      expect(page.next).not.toBeNull()
    })
  })
})

describe('the thread part and the entries read', () => {
  it('a card with 100 maximal entries: the card read keeps the newest that fit in 128 KB, in number order, hasEarlier true; entries?since=0 pages reach every entry', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const first = await bulkEntries(tx, w, w.card, 100, { body: emoji(9_990) })
      const res = await card(tx, token, w.card)
      expect(res.status).toBe(200)
      const body = await json(res)
      const entriesShown = body.thread.entries as { number: number }[]
      expect(Buffer.byteLength(JSON.stringify(body.thread))).toBeLessThanOrEqual(CARD_THREAD_BYTES_MAX)
      note('GET /cards/{n}, the thread part (100 comments of 9,990 four-byte characters)', Buffer.byteLength(JSON.stringify(body.thread)))
      expect(entriesShown.length).toBeGreaterThan(0)
      expect(entriesShown.length).toBeLessThan(100)
      expect(entriesShown[entriesShown.length - 1]!.number).toBe(body.thread.lastNumber)
      expect(entriesShown.map((e) => e.number)).toEqual([...entriesShown.map((e) => e.number)].sort((a, b) => a - b))
      expect(body.thread.hasEarlier).toBe(true)
      // `since` pages reach every entry, once, whatever the card read dropped.
      const seen: number[] = []
      let since = 0
      let pages = 0
      for (;;) {
        const page = await entries(tx, token, w.card, `?since=${since}`)
        const pageSize = await sizeOf(page)
        expect(pageSize).toBeLessThanOrEqual(READ_PAGE_BYTES_MAX)
        note('GET /cards/{n}/entries page (comments of 9,990 four-byte characters)', pageSize)
        const b = await json(page)
        seen.push(...(b.entries as { number: number }[]).map((e) => e.number))
        pages += 1
        if (!b.hasMore) break
        since = b.entries[b.entries.length - 1].number
      }
      // The world's own card has its create handoff (number 1), so the bulk entries start after it.
      expect(seen).toEqual(Array.from({ length: first - 1 + 100 }, (_, i) => i + 1))
      expect(pages).toBeGreaterThan(5)
    })
  })

  it('entries with 100 maximal comments: every answer is at most 128 KB, hasMore is true until the end, since pages return each entry once', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const n = (await tx.execute<{ number: number }>(dsql`select number from public.cards where project_id = ${w.id}::uuid and number = ${w.card}`))[0]!.number
      const first = await bulkEntries(tx, w, n, 100, { body: emoji(9_990) })
      const res = await entries(tx, token, n, `?since=${first - 1}&limit=100`)
      expect(res.status).toBe(200)
      expect(await sizeOf(res)).toBeLessThanOrEqual(READ_PAGE_BYTES_MAX)
      note('GET /cards/{n}/entries page (100 comments of 9,990 four-byte characters)', await sizeOf(res))
      const body = await json(res)
      expect(body.entries.length).toBeLessThan(100)
      expect(body.hasMore).toBe(true)
      expect(body.entries[0].number).toBe(first)
    })
  })

  it('an entry that tagged 60 members shows 50 of them and truncated: true, in the card read and in entries', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const handles: string[] = []
      for (let i = 0; i < 60; i += 1) {
        const handle = `tag-${i}-${Math.random().toString(36).slice(2, 8)}`
        await agentMember(tx, w.id, handle)
        handles.push(handle)
      }
      const posted = await postComment(tx, O(w), w.slug, w.card, { body: `Look at this ${handles.map((h) => `@${h}`).join(' ')}` })
      if (!posted.ok) throw new Error('could not comment')
      const inCard = (await json(await card(tx, token, w.card))).thread.entries.find((e: { number: number }) => e.number === posted.value.entry)
      const inEntries = (await json(await entries(tx, token, w.card, `?since=${posted.value.entry - 1}`))).entries[0]
      for (const e of [inCard, inEntries]) {
        expect(e.tags.users).toHaveLength(50)
        expect(e.tags.truncated).toBe(true)
        expect(e.body).toContain(`@${handles[59]}`) // the body still names every one
      }
    })
  })
})

describe('refusals and scope', () => {
  it('every malformed after is the same 400, on /cards and on /criteria, and an inbox cursor on /cards too', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url')
      const inbox = encodeCursor({ at: '2026-12-12T10:00:00.123456Z', card: 1, entry: 2 })
      const badForCards = ['x', '!!!', `${encodeCardsCursor(1)}=`, 'A'.repeat(65), 'A'.repeat(5000), inbox, encodeCriteriaCursor({ position: 1, number: 1 }), raw('cards2|1'), raw('cards1|01'), raw('cards1|0'), raw('cards1|2147483648'), raw('cards1|-1'), raw('cards1| 1')]
      const refused = new Set<string>()
      for (const v of badForCards) {
        const res = await cards(tx, token, `?after=${encodeURIComponent(v)}`)
        expect(res.status, v.slice(0, 20)).toBe(400)
        refused.add(await bytesOf(res))
      }
      expect(refused.size).toBe(1)
      const badForCriteria = ['x', `${encodeCriteriaCursor({ position: 1, number: 1 })}=`, 'A'.repeat(65), inbox, encodeCardsCursor(1), raw('crit1|01|1'), raw('crit1|1|0'), raw('crit1|1')]
      const refusedCriteria = new Set<string>()
      for (const v of badForCriteria) {
        const res = await criteria(tx, token, w.card, `?after=${encodeURIComponent(v)}`)
        expect(res.status, v.slice(0, 20)).toBe(400)
        const text = await res.text()
        refusedCriteria.add(text)
        expect(JSON.parse(text).error.fields).toEqual({ after: 'Give the next value of an earlier answer, unchanged.' })
      }
      expect(refusedCriteria.size).toBe(1)
      // The same message on both paths.
      expect([...refusedCriteria][0]).toBe([...refused][0]!.match(/"body":"((?:[^"\\]|\\.)*)"/)![1]!.replace(/\\"/g, '"'))
    })
  })

  it('refuses limit 0, 101 and 01, and a parameter nobody declared, on both lists', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (const qs of ['?limit=0', '?limit=101', '?limit=01', '?limit=-1', '?limit=', '?limit=1&limit=2', '?foo=1', '?since=1']) {
        expect((await cards(tx, token, qs)).status, `cards ${qs}`).toBe(400)
        expect((await criteria(tx, token, w.card, qs)).status, `criteria ${qs}`).toBe(400)
      }
      expect((await cards(tx, token, '?limit=100')).status).toBe(200)
      expect((await criteria(tx, token, w.card, '?limit=1')).status).toBe(200)
    })
  })

  it('answers the same 404 for the criteria of a malformed, an unknown and another project\'s card', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const other = await tx.execute<{ number: number }>(dsql`select c.number from public.cards c where c.project_id = ${w.other.id}::uuid limit 1`)
      const elsewhere = other[0]?.number ?? 9_999
      const answers = new Set<string>()
      for (const n of ['abc', '0', '007', '999999', String(elsewhere + 50_000), '-1', '1.5', '2147483648']) {
        const res = await criteria(tx, token, n)
        expect(res.status, n).toBe(404)
        answers.add(await bytesOf(res))
      }
      expect(answers.size).toBe(1)
      // The card read and entries answer the same bytes for the same cards: one 404 for "no such card".
      const viaCard = await bytesOf(await card(tx, token, 999_999))
      expect(JSON.parse(JSON.parse([...answers][0]!).body).error.message).toBe(JSON.parse(JSON.parse(viaCard).body).error.message)
    })
  })

  it('a cursor made from another project\'s numbers pages the caller\'s own cards only', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCards(tx, w, 10)
      // Project B has real cards, with numbers the caller's project has and with numbers it has not.
      await bulkCards(tx, { ...w, id: w.other.id }, 40, { title: 'OTHER PROJECT CARD', stageKey: 'backlog' })
      const fromB = encodeCardsCursor(5) // a card number: the same cursor means the same position in any project
      const body = await json(await cards(tx, token, `?after=${fromB}`))
      expect(numbersOf(body as { cards: { number: number }[] })).toEqual(Array.from({ length: 6 }, (_, i) => w.card + 5 + i).filter((n) => n > 5))
      // Nothing of B is in it, and a cursor beyond A's last card says nothing about B's (an empty page, the same as for a number nobody has).
      expect(JSON.stringify(body)).not.toContain('OTHER PROJECT CARD')
      expect(JSON.stringify(await json(await cards(tx, token, '?limit=100')))).not.toContain('OTHER PROJECT CARD')
      const beyondA = await bytesOf(await cards(tx, token, `?after=${encodeCardsCursor(30)}`))
      const beyondBoth = await bytesOf(await cards(tx, token, `?after=${encodeCardsCursor(2_000_000)}`))
      expect(beyondA).toBe(beyondBoth)
    })
  })

  it('a criteria cursor taken from another card pages the criteria of the card asked for only', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await bulkCriteria(tx, w, w.card, 4, 'mine')
      const foreign = encodeCriteriaCursor({ position: 2, number: 2 }) // as made for any other card
      const body = await json(await criteria(tx, token, w.card, `?after=${foreign}`))
      expect(body.criteria.map((k: { number: number }) => k.number)).toEqual([3, 4])
      expect(body.criteriaCount).toBe(4)
    })
  })
})
