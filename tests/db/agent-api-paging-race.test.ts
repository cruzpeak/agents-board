import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cardsGet, criteriaGet, entriesGet } from '@/lib/agent-api/handlers'
import { handleWith } from '@/lib/agent-api/frame'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken } from '@/lib/agent-tokens/data'
import { archiveCard, createCard, listCards } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { listInbox } from '@/lib/notifications/data'
import { createProject } from '@/lib/projects/data'
import { askQuestion, answerQuestion, postComment } from '@/lib/threads/data'
import { request } from './agent-api-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Paging while the project changes (task A8d). The rows are committed, so this runs in a throwaway database made for the run
// (tests/db/throwaway.ts); the main local database is never touched. `GET /cards` is a keyset on the card number, and `entries` one on
// the entry number: neither is a snapshot, so a card or an entry that exists, is not archived and stays so for the whole walk is
// listed once and exactly once however the rest changes, one made during the walk is listed in its place at the end or not at all,
// and one archived before the walk reaches it is not listed. Each scenario runs in 5 rounds.
//
// "Ahead" in the cards test is judged by commit time, never by where the walk was when the archive started: `archiveCard` takes the
// project row lock, so it can queue behind the writers and commit well after it started, and a page that took its snapshot in between
// correctly lists the card. A logical clock is stamped when a page starts (before the request), when it returns, and when an archive
// returns (after its COMMIT). A card archived before the page that covers it began is "ahead" (must not be listed), one archived
// while that page was in flight (its commit may fall in the page's interval) is "raced" (either outcome; counted), one whose archive
// began after that page returned is "behind" (listed).

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: DrizzleDb[] = []
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`
const [reader, creator, mover, archiver, thread] = [0, 1, 2, 3, 4] as const
const O = () => ({ id: owner })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 5 }, open)
  dbs = pools.map((p) => drizzle(p, { schema }))
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'race-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

type P = { slug: string; projectId: string; token: string; devId: string; first: number }

/** A project with an agent and its token, and `cards` cards by SQL (committed). `first` is the number of the first. */
async function project(cards: number): Promise<P> {
  const slug = `rc${uid()}`
  const made = await createProject(dbs[0]!, O(), { name: 'Race', slug, description: '' })
  if (!made.ok) throw new Error('could not create project')
  const projectId = made.value.id
  const roleRows = await admin<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${projectId}`
  const roles = Object.fromEntries(roleRows.map((x) => [x.key, x.id]))
  const added = await addAgent(dbs[0]!, O(), slug, { displayName: 'Dev', handle: `dev-${uid()}`, agentKind: 'grok', roleIds: [roles.developer!] })
  if (!added.ok) throw new Error(`could not add the agent: ${added.reason}`)
  const t = await createAgentToken(dbs[0]!, O(), slug, added.value.memberId, { label: 'race' })
  if (!t.ok) throw new Error('could not create a token')
  const [row] = await admin<{ first: number }[]>`
    with p as (update public.projects set last_card_number = last_card_number + ${cards}::int where id = ${projectId}::uuid returning last_card_number as last),
    ins as (
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, position)
      select ${projectId}::uuid, p.last - ${cards}::int + g, 'Card ' || g, 'feature', (select s.id from public.project_stages s where s.project_id = ${projectId}::uuid and s.key = 'backlog'), ${owner}::uuid, g
      from p, generate_series(1, ${cards}::int) g returning number)
    select min(number)::int as first from ins`
  await admin`analyze public.cards`
  return { slug, projectId, token: t.value.token.reveal(), devId: added.value.userId, first: row!.first }
}

type CardsPage = { cards: { number: number }[]; next: string | null }
async function readCards(p: P, db: DrizzleDb, query: string): Promise<{ status: number; body: CardsPage }> {
  const res = await handleWith('list-cards', db as unknown as AuthDb & Db, request(`/cards${query}`, { token: p.token }), {}, cardsGet)
  return { status: res.status, body: (await res.json()) as CardsPage }
}

const ROUNDS = 5

describe('GET /cards while the project changes', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))('round %i: every card that stays is listed once and in number order; cards archived ahead are not listed; the writers really ran during the walk', async (round) => {
    const p = await project(600)
    const initial = Array.from({ length: 600 }, (_, i) => p.first + i)
    const listed: number[] = []
    let progress = 0 // the number of the last card listed so far (read after each page); only aims the archiver, never judges
    let clock = 0 // a logical clock: every stamp below is taken from it, so stamps are comparable
    const pages: { startedAt: number; returnedAt: number; lo: number; hi: number; cards: number[] }[] = []
    const archivedAt = new Map<number, number>() // card number -> clock at which its archive returned ok (after the commit)
    const archiveStartedAt = new Map<number, number>() // card number -> clock just before its archive was called (before the commit)
    let walking = true
    const created: number[] = []
    let createdDuring = 0
    let movedDuring = 0
    let threadDuring = 0
    const aimedAhead = new Set<number>() // archived by the "ahead" aim of the archiver (judged afterwards, by commit time)
    const aimedBehind = new Set<number>()
    const statuses: number[] = []

    const walk = (async () => {
      let after = ''
      let lo = 0 // the last card of the page before: this page covers the cards above it
      for (let page = 0; page < 400; page += 1) {
        const startedAt = ++clock // before the request, so the page's snapshot is taken after this stamp
        const r = await readCards(p, dbs[reader]!, `?limit=20${after}`)
        const returnedAt = ++clock
        statuses.push(r.status)
        for (const c of r.body.cards) listed.push(c.number)
        const numbers = r.body.cards.map((c) => c.number)
        const last = numbers.length > 0 ? numbers[numbers.length - 1]! : lo
        pages.push({ startedAt, returnedAt, lo, hi: r.body.next === null ? Infinity : last, cards: numbers })
        lo = last
        if (r.body.cards.length > 0) progress = last
        if (r.body.next === null) break
        after = `&after=${r.body.next}`
        await sleep(40)
      }
      walking = false
    })()

    const creating = (async () => {
      for (let i = 0; i < 100 && walking; i += 1) {
        const made = await createCard(dbs[creator]!, O(), p.slug, { title: `Late ${i}`, type: 'feature' })
        if (!made.ok) throw new Error('could not create a card')
        created.push(made.value.number)
        if (walking) createdDuring += 1
      }
    })()

    const moving = (async () => {
      const stages = await admin<{ id: string }[]>`select id from public.project_stages where project_id = ${p.projectId} and key in ('refining', 'ready', 'in-development') order by key`
      for (let i = 0; i < 100 && walking; i += 1) {
        const target = initial[(i * 37) % 600]!
        await pools[mover]!`update public.cards set stage_id = ${stages[i % stages.length]!.id}, position = ${1000 + i}, version = version + 1 where project_id = ${p.projectId} and number = ${target}`
        if (walking) movedDuring += 1
        await sleep(8)
      }
    })()

    const archiving = (async () => {
      let ahead = 0
      let behind = 0
      while (walking && (ahead < 30 || behind < 30)) {
        // Ahead: far enough past the page in flight (20 a page, and at most 60 gaps) that the walk cannot have read it already.
        if (ahead < 30) {
          const candidate = progress + 120 + ahead * 3
          if (candidate <= initial[initial.length - 1]! && !aimedAhead.has(candidate)) {
            const startedAt = ++clock
            const done = await archiveCard(dbs[archiver]!, O(), p.slug, candidate)
            if (done.ok) {
              archiveStartedAt.set(candidate, startedAt)
              archivedAt.set(candidate, ++clock) // archiveCard resolves after COMMIT
              aimedAhead.add(candidate)
              ahead += 1
            }
          }
        }
        // Behind: a card the walk has listed already.
        if (behind < 30 && progress > p.first + 20) {
          const candidate = p.first + behind * 2
          if (candidate <= progress - 20) {
            const startedAt = ++clock
            const done = await archiveCard(dbs[archiver]!, O(), p.slug, candidate)
            if (done.ok) {
              archiveStartedAt.set(candidate, startedAt)
              archivedAt.set(candidate, ++clock)
              aimedBehind.add(candidate)
              behind += 1
            }
          }
        }
        await sleep(15)
      }
    })()

    const threading = (async () => {
      for (let i = 0; i < 40 && walking; i += 1) {
        const target = initial[(i * 53 + 7) % 600]!
        if (aimedAhead.has(target) || aimedBehind.has(target)) continue
        const asked = await askQuestion(dbs[thread]!, O(), p.slug, target, { body: `Question ${i}?`, toUserId: p.devId })
        if (asked.ok) {
          await postComment(dbs[thread]!, O(), p.slug, target, { body: `Comment ${i}` })
          if (i % 2 === 0) await answerQuestion(dbs[thread]!, O(), p.slug, target, { question: asked.value.entry, body: 'Done.' })
          if (walking) threadDuring += 1
        }
        await sleep(10)
      }
    })()

    await Promise.all([walk, creating, moving, archiving, threading])

    // No error anywhere.
    expect(statuses.every((s) => s === 200)).toBe(true)
    // In number order, each card once.
    expect(new Set(listed).size).toBe(listed.length)
    expect([...listed].sort((a, b) => a - b)).toEqual(listed)
    const everListed = new Set(listed)
    // The promise, judged by commit time: no page that began after an archive returned lists that card.
    for (const pg of pages) {
      for (const c of pg.cards) {
        const at = archivedAt.get(c)
        if (at !== undefined) expect(pg.startedAt < at, `card ${c} was archived ahead of the walk and was listed (archive returned at ${at}, page began at ${pg.startedAt})`).toBe(true)
      }
    }
    // Sort the archived cards by the page that covers each: ahead (archived before it began), raced (while it was in flight), behind (after it returned).
    const strictAhead = new Set<number>()
    const raced = new Set<number>()
    const strictBehind = new Set<number>()
    for (const [c, at] of archivedAt) {
      const pg = pages.find((x) => x.lo < c && c <= x.hi)!
      expect(pg, `no page covers archived card ${c}`).toBeDefined()
      // The commit lies between the archive's start and its return (the return is stamped after the commit, maybe long after under load).
      if (at < pg.startedAt) strictAhead.add(c)
      else if (archiveStartedAt.get(c)! > pg.returnedAt) strictBehind.add(c)
      else raced.add(c)
    }
    // Every card that existed at the start is listed, unless it was archived ahead of its page or while its page was in flight.
    for (const c of initial) {
      if (strictAhead.has(c) || raced.has(c)) continue
      expect(everListed.has(c), `card ${c} stayed and was skipped (round ${round})`).toBe(true)
    }
    // Archived before the page that covers it began: never listed.
    for (const c of strictAhead) expect(everListed.has(c), `card ${c} was archived ahead of the walk and was listed`).toBe(false)
    // Archived after the page that covers it returned: listed (and listed once, above).
    for (const c of strictBehind) expect(everListed.has(c), `card ${c} was listed and then archived`).toBe(true)
    // Cards made during the walk are listed in their place or not at all, and nothing is listed that was never made.
    const known = new Set([...initial, ...created])
    for (const c of everListed) expect(known.has(c)).toBe(true)
    // The writers ran DURING the walk (so the assertions above are not about a quiet project).
    expect(createdDuring, 'cards created during the walk').toBeGreaterThan(0)
    expect(movedDuring, 'cards moved during the walk').toBeGreaterThan(0)
    expect(strictAhead.size, 'cards archived ahead of the walk').toBeGreaterThan(0)
    expect(strictBehind.size, 'cards archived behind the walk').toBeGreaterThan(0)
    expect(threadDuring, 'entries written during the walk').toBeGreaterThan(0)
    process.stdout.write(`cards race round ${round}: pages=${statuses.length} created=${createdDuring} moved=${movedDuring} archivedAhead=${strictAhead.size} raced=${raced.size} archivedBehind=${strictBehind.size} threads=${threadDuring}\n`)
  }, 120_000)
})

describe('GET /cards/{n}/entries while entries are appended', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))('round %i: every entry that existed at the start is listed once, in order, with no gap; new ones come at the end', async (round) => {
    const p = await project(2)
    const card = p.first
    const START = 200
    await admin`
      with c as (update public.cards set last_entry_number = last_entry_number + ${START}::int where project_id = ${p.projectId}::uuid and number = ${card} returning id, last_entry_number as last)
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
      select ${p.projectId}::uuid, c.id, c.last - ${START}::int + g, 'comment', ${owner}::uuid, 'Start ' || g from c, generate_series(1, ${START}::int) g`
    const startLast = (await admin<{ n: number }[]>`select last_entry_number as n from public.cards where project_id = ${p.projectId}::uuid and number = ${card}`)[0]!.n
    let walking = true
    let appended = 0
    const seen: number[] = []
    const statuses: number[] = []
    const walk = (async () => {
      let since = 0
      for (let page = 0; page < 200; page += 1) {
        const res = await handleWith('list-entries', dbs[reader] as unknown as AuthDb & Db, request(`/cards/${card}/entries?since=${since}&limit=20`, { token: p.token }), { number: String(card) }, entriesGet)
        statuses.push(res.status)
        const body = (await res.json()) as { entries: { number: number }[]; hasMore: boolean }
        seen.push(...body.entries.map((e) => e.number))
        if (!body.hasMore) break
        since = body.entries[body.entries.length - 1]!.number
        await sleep(30)
      }
      walking = false
    })()
    const writing = (async () => {
      for (let i = 0; i < 200 && walking; i += 1) {
        const made = await postComment(dbs[thread]!, O(), p.slug, card, { body: `Late ${i}` })
        if (!made.ok) throw new Error('could not comment')
        if (walking) appended += 1
      }
    })()
    await Promise.all([walk, writing])
    expect(statuses.every((s) => s === 200)).toBe(true)
    // Every entry that existed at the start, then any that came, in order, with no gap and no repeat.
    expect(seen).toEqual(Array.from({ length: seen.length }, (_, i) => i + 1))
    expect(seen.length).toBeGreaterThanOrEqual(startLast)
    expect(appended, 'entries appended during the walk').toBeGreaterThan(0)
    expect(seen.length, 'a new entry reached the walk').toBeGreaterThan(startLast)
    process.stdout.write(`entries race round ${round}: pages=${statuses.length} start=${startLast} listed=${seen.length} appendedDuring=${appended}\n`)
  }, 120_000)
})

describe('reads take no lock', () => {
  it('the card list, the criteria list and the entries answer within the lock timeout while another connection holds the project, card and token rows for update', async () => {
    const p = await project(5)
    const card = p.first
    expect((await readCards(p, dbs[reader]!, '')).status).toBe(200) // warm the token (its last_used_at is written at most once a minute)
    const [proj] = await admin<{ id: string }[]>`select id from public.projects where slug = ${p.slug}`
    const [member] = await admin<{ id: string }[]>`select id from public.project_members where project_id = ${proj!.id} and user_id = ${p.devId}`
    const [tok] = await admin<{ id: string }[]>`select id from public.agent_tokens where member_id = ${member!.id}`
    let held!: () => void
    let release!: () => void
    const isHeld = new Promise<void>((r) => (held = r))
    const mayRelease = new Promise<void>((r) => (release = r))
    const holder = pools[archiver]!.begin(async (t) => {
      await t`select id from public.projects where id = ${proj!.id} for update`
      await t`select id from public.cards where project_id = ${proj!.id} for update`
      await t`select id from public.card_entries where project_id = ${proj!.id} for update`
      await t`select id from public.card_acceptance_criteria for update`
      held()
      await mayRelease
    })
    try {
      await isHeld
      await expect(pools[creator]!.unsafe(`select id from public.projects where id = '${proj!.id}' for update nowait`)).rejects.toMatchObject({ code: '55P03' })
      void tok
      const started = Date.now()
      const list = await readCards(p, dbs[reader]!, '?limit=3')
      const crit = await handleWith('list-criteria', dbs[reader] as unknown as AuthDb & Db, request(`/cards/${card}/criteria`, { token: p.token }), { number: String(card) }, criteriaGet)
      const ent = await handleWith('list-entries', dbs[reader] as unknown as AuthDb & Db, request(`/cards/${card}/entries`, { token: p.token }), { number: String(card) }, entriesGet)
      expect([list.status, crit.status, ent.status]).toEqual([200, 200, 200])
      expect(Date.now() - started).toBeLessThan(1500) // a wait would have ended in the 3 s lock timeout, as an error
    } finally {
      release()
      await holder
    }
  }, 60_000)
})

describe('the plan of the inbox deep page', () => {
  it('reads the member\'s open notifications in the order of their index and looks each card and entry up by key: a deep page costs about its own size, not the project\'s', async () => {
    const p = await project(3)
    const [visibleCard, hiddenCard] = [p.first, p.first + 1]
    const VISIBLE = 30_000
    const HIDDEN = 30_000
    // Other cards in the table, as a busy database has, so the planner has a reason to start from the cards.
    await admin`
      with pr as (update public.projects set last_card_number = last_card_number + 10000 where id = ${p.projectId}::uuid returning last_card_number as last)
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, position, archived_at)
      select ${p.projectId}::uuid, pr.last - 10000 + g, 'noise', 'feature', (select s.id from public.project_stages s where s.project_id = ${p.projectId}::uuid and s.key = 'backlog'), ${owner}::uuid, g, now()
      from pr, generate_series(1, 10000) g`
    const bulk = async (card: number, count: number, startMs: number) => {
      await admin`
        with c as (update public.cards set last_entry_number = last_entry_number + ${count}::int where project_id = ${p.projectId}::uuid and number = ${card}::int returning id, last_entry_number as last),
        e as (insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
          select ${p.projectId}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${owner}::uuid, 'bulk' from c, generate_series(1, ${count}::int) g returning id, card_id, number)
        insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
        select ${p.projectId}::uuid, ${p.devId}::uuid, e.card_id, e.id, 'answer', timestamptz '2026-01-01' + ((${startMs}::bigint + e.number) * interval '1 millisecond') from e`
    }
    await bulk(hiddenCard, HIDDEN, 0)
    await bulk(visibleCard, VISIBLE, 10_000_000)
    await admin`update public.cards set archived_at = now() where project_id = ${p.projectId}::uuid and number = ${hiddenCard}`
    await admin`analyze public.notifications`
    await admin`analyze public.card_entries`
    await admin`analyze public.cards`
    const seen: { q: string; p: unknown[] }[] = []
    const logged = drizzle(pools[reader]!, { schema, logger: { logQuery: (q: string, params: unknown[]) => void seen.push({ q, p: params }) } })
    const [at] = await admin<{ at: string; card: number; entry: number }[]>`
      select to_char(n.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at, c.number as card, e.number as entry
      from public.notifications n join public.cards c on c.id = n.card_id join public.card_entries e on e.id = n.entry_id
      where n.user_id = ${p.devId}::uuid and n.closed_at is null and c.archived_at is null order by n.created_at, c.number, e.number offset 20000 limit 1`
    seen.length = 0
    const page = await listInbox(logged, { id: p.devId }, p.slug, { limit: 50, after: { at: at!.at, card: at!.card, entry: at!.entry } })
    expect(page.ok && page.value.items).toHaveLength(50)
    expect(page.ok && page.value.items[0]!.entry.number).toBe(at!.entry + 1)
    const q = seen.find((s) => /order by "notifications"\."created_at"/i.test(s.q) && /limit/i.test(s.q) && !/count\(\*\)/i.test(s.q))!
    expect(q, 'the page query was not found').toBeDefined()
    const rows = await pools[reader]!.unsafe(`explain (analyze, buffers, format json) ${q.q}`, q.p as never[])
    const plan = (rows[0] as unknown as { 'QUERY PLAN': { Plan: Record<string, unknown>; 'Execution Time': number }[] })['QUERY PLAN'][0]!
    type Node = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: Node[] }
    const nodes: Node[] = []
    const collect = (nd: Node) => {
      nodes.push(nd)
      for (const c of nd.Plans ?? []) collect(c)
    }
    collect(plan.Plan as unknown as Node)
    const touched = (relation: string) => nodes.filter((nd) => nd['Relation Name'] === relation).reduce((sum, nd) => sum + nd['Actual Rows'] * nd['Actual Loops'], 0)
    // The page is 50 items (51 read): every table is touched about that many times, never by the thousands.
    expect(touched('notifications'), 'notifications read').toBeLessThanOrEqual(60)
    expect(touched('card_entries'), 'card_entries read').toBeLessThanOrEqual(60)
    expect(touched('cards'), 'cards read').toBeLessThanOrEqual(60)
    expect(nodes.some((nd) => nd['Index Name'] === 'notifications_user_open_idx')).toBe(true)
    process.stdout.write(`explain, inbox deep page at ${VISIBLE} visible and ${HIDDEN} hidden: ${plan['Execution Time'].toFixed(2)} ms, notifications ${touched('notifications')}, card_entries ${touched('card_entries')}, cards ${touched('cards')}\n`)
  }, 120_000)
})

describe('the plan of the card list', () => {
  it('the candidate query of the first page and of the page after card 2,900 walk the index on (project, number), whatever the depth', async () => {
    // Its own database: the plan is the planner's choice from the table's statistics, and the other tests of this file leave thousands
    // of other cards in the shared one. Here the table holds this project's 3,000 cards, which is the case to prove.
    const own = await createThrowawayDatabase()
    const ownSql = postgres(own.url, { prepare: false, max: 1, onnotice: () => {} })
    try {
      const auth = randomUUID()
      await ownSql`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
      const [u] = await ownSql<{ id: string }[]>`
        insert into public.users (kind, auth_user_id, display_name, handle, is_owner) values ('human', ${auth}, 'Owner', 'plan-owner', true) returning id`
      const ownOwner = { id: u!.id }
      const made = await createProject(drizzle(ownSql, { schema }), ownOwner, { name: 'Plan', slug: 'plan', description: '' })
      if (!made.ok) throw new Error('could not create project')
      const [seeded] = await ownSql<{ first: number }[]>`
        with p as (update public.projects set last_card_number = last_card_number + 3000 where id = ${made.value.id}::uuid returning last_card_number as last),
        ins as (
          insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, position)
          select ${made.value.id}::uuid, p.last - 3000 + g, 'Card ' || g, 'feature', (select s.id from public.project_stages s where s.project_id = ${made.value.id}::uuid and s.key = 'backlog'), ${ownOwner.id}::uuid, g
          from p, generate_series(1, 3000) g returning number)
        select min(number)::int as first from ins`
      await ownSql`analyze public.cards`
      await planOfTheCardList(ownSql, ownOwner, seeded!.first)
    } finally {
      await ownSql.end()
      await own.drop()
    }
  }, 60_000)
})

/** The plan of the card list's candidate query on a project of 3,000 cards: the first page and the page after card 2,900. */
async function planOfTheCardList(ownSql: postgres.Sql, actor: { id: string }, firstNumber: number) {
  {
    const seen: { q: string; p: unknown[] }[] = []
    const logged = drizzle(ownSql, { schema, logger: { logQuery: (q: string, params: unknown[]) => void seen.push({ q, p: params }) } })
    const timings: string[] = []
    for (const after of [undefined, firstNumber + 2_899]) {
      seen.length = 0
      const r = await listCards(logged, actor, 'plan', { limit: 100, afterNumber: after })
      expect(r.ok && r.value.cards).toHaveLength(100)
      const q = seen.find((s) => /order by "cards"\."number"/i.test(s.q) && /limit/i.test(s.q) && /"project_stages"/.test(s.q))!
      expect(q, 'the candidate query was not found').toBeDefined()
      const rows = await ownSql.unsafe(`explain (analyze, buffers, format json) ${q.q}`, q.p as never[])
      const plan = (rows[0] as unknown as { 'QUERY PLAN': { Plan: Record<string, unknown>; 'Execution Time': number }[] })['QUERY PLAN'][0]!
      type Node = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: Node[] }
      const nodes: Node[] = []
      const collect = (nd: Node) => {
        nodes.push(nd)
        for (const c of nd.Plans ?? []) collect(c)
      }
      collect(plan.Plan as unknown as Node)
      // The cards are read through an index range (an index scan, or a bitmap scan of that index), never a sequential scan of the
      // table, and the scan returns about the page (101 rows: limit + 1), not the cards before it.
      const scans = nodes.filter((nd) => nd['Relation Name'] === 'cards')
      expect(scans.length).toBeGreaterThan(0)
      for (const nd of scans) {
        expect(nd['Node Type'], 'the cards are read by a sequential scan').not.toBe('Seq Scan')
        expect(nd['Actual Rows'] * nd['Actual Loops']).toBeLessThanOrEqual(101)
      }
      expect(nodes.some((nd) => nd['Index Name'] === 'cards_project_number_key'), 'the index on (project, number) is the one used').toBe(true)
      timings.push(`${after === undefined ? 'first page' : 'page after 2,900'}: ${plan['Execution Time'].toFixed(2)} ms`)
    }
    process.stdout.write(`explain, 3,000 cards: ${timings.join('; ')}\n`)
  }
}
