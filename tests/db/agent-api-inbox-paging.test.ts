import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cardGet, dismissPost, inboxGet } from '@/lib/agent-api/handlers'
import { handleWith } from '@/lib/agent-api/frame'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken } from '@/lib/agent-tokens/data'
import { addCriterion, createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { answerQuestion, askQuestion } from '@/lib/threads/data'
import { request, writeRequest } from './agent-api-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The inbox's paging while items are created and closed between and during the reads (task A8b). The rows are committed, so this
// runs in a throwaway database made for the run (tests/db/throwaway.ts); the main local database is never touched. The cursor is a
// keyset on (written, card, entry), not a snapshot: an item that stays open from the first page to the last is listed once and
// exactly once however the rest of the inbox changes, an item created after the walk began is listed once when the walk reaches
// it, and an item closed before the walk reaches it is not listed at all. Nothing is skipped and nothing is listed twice.
// Writers run one at a time here (alongside a page read): two writers committing out of the order they began in can put an item
// before a cursor that already passed it, which `specs/features/agents.md` says in plain words ("read from the start to see everything").

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: DrizzleDb[] = []
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 4 }, open)
  dbs = pools.map((p) => drizzle(p, { schema }))
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'paging-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

const [reader, writer, closer] = [1, 2, 3] as const
const O = () => ({ id: owner })

async function project() {
  const slug = `pg${uid()}`
  const r = await createProject(dbs[0]!, O(), { name: 'Paging', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const roleRows = await admin<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${r.value.id}`
  const roles = Object.fromEntries(roleRows.map((x) => [x.key, x.id]))
  const handle = `dev-${uid()}`
  const added = await addAgent(dbs[0]!, O(), slug, { displayName: 'Dev', handle, agentKind: 'grok', roleIds: [roles.developer!] })
  if (!added.ok) throw new Error(`could not add the agent: ${added.reason}`)
  const t = await createAgentToken(dbs[0]!, O(), slug, added.value.memberId, { label: 'paging' })
  if (!t.ok) throw new Error('could not create a token')
  const card = await createCard(dbs[0]!, O(), slug, { title: 'Card', type: 'feature', priority: 'medium', problem: 'p', technicalApproach: 't', testPlan: 'x', qaPlan: 'q', releaseNotes: 'r' })
  if (!card.ok) throw new Error('could not create a card')
  const ac = await addCriterion(dbs[0]!, O(), slug, card.value.number, 1, { text: 'AC' })
  if (!ac.ok) throw new Error('could not add a criterion')
  return { slug, card: card.value.number, devId: added.value.userId, token: t.value.token.reveal() }
}

type P = Awaited<ReturnType<typeof project>>
type Page = { items: { entry: { number: number } }[]; openCount: number; openCountCapped: boolean; next: string | null }

async function readPage(p: P, db: DrizzleDb, query: string): Promise<{ status: number; body: Page }> {
  const res = await handleWith('inbox', db as unknown as AuthDb & Db, request(`/inbox${query}`, { token: p.token }), {}, inboxGet)
  return { status: res.status, body: (await res.json()) as Page }
}
const ask = async (p: P, body: string): Promise<number> => {
  const r = await askQuestion(dbs[writer]!, O(), p.slug, p.card, { body, toUserId: p.devId })
  if (!r.ok) throw new Error(`could not ask: ${r.reason}`)
  return r.value.entry
}
async function dismiss(p: P, entry: number): Promise<number> {
  const res = await handleWith(
    'dismiss-notification',
    dbs[closer] as unknown as AuthDb & Db,
    writeRequest(`/inbox/${p.card}/${entry}/dismiss`, { token: p.token, key: randomUUID(), body: {} }),
    { number: String(p.card), entry: String(entry) },
    dismissPost,
  )
  return res.status
}
const answer = async (p: P, entry: number) => {
  const r = await answerQuestion(dbs[closer]!, O(), p.slug, p.card, { question: entry, body: 'Done.' })
  if (!r.ok) throw new Error(`could not answer: ${r.reason}`)
}

describe('paging the inbox while it changes', () => {
  it('lists every item that stays open once and only once, each new item once, and no closed one, as items are created and closed between and during the page reads', async () => {
    const p = await project()
    const initial: number[] = []
    for (let i = 0; i < 30; i += 1) initial.push(await ask(p, `Question ${i}`))

    const listed: number[] = []
    const everCreated = new Set(initial)
    const closedAhead = new Set<number>() // closed before the walk reached them: they must not be listed
    const closedBehind = new Set<number>() // closed after the walk listed them: they were listed once
    const closedIn = new Map<number, number>() // item -> the round (writer and page read together) it was closed in
    const pageLog: { round: number; items: number[] }[] = []
    const seenSoFar = () => new Set(listed)
    let after = ''
    let pages = 0
    let round = 0
    let createdInRound = 0
    for (;;) {
      round += 1
      // A writer runs at the same time as the page read: it creates an item, and (every other round) closes one, alternately by
      // a dismiss and by an answer, once from the part not yet listed and once from the part already listed.
      const writes = (async () => {
        const created = await ask(p, `Late ${round}`)
        everCreated.add(created)
        createdInRound = created
        if (round % 2 === 0) {
          const seen = seenSoFar()
          const ahead = [...everCreated].filter((e) => !seen.has(e) && !closedAhead.has(e) && !closedBehind.has(e))
          const behind = [...seen].filter((e) => !closedBehind.has(e))
          const aheadPick = ahead[Math.floor(ahead.length / 2)]
          const behindPick = behind[0]
          if (aheadPick !== undefined && aheadPick !== created) {
            if (round % 4 === 0) await answer(p, aheadPick)
            else expect(await dismiss(p, aheadPick)).toBe(200)
            closedAhead.add(aheadPick)
            closedIn.set(aheadPick, round)
          }
          if (behindPick !== undefined) {
            expect(await dismiss(p, behindPick)).toBe(200)
            closedBehind.add(behindPick)
            closedIn.set(behindPick, round)
          }
        }
      })()
      const page = await readPage(p, dbs[reader]!, `?limit=5${after}`)
      await writes
      expect(page.status).toBe(200)
      expect(page.body.openCountCapped).toBe(false)
      pages += 1
      // The page read raced the writer: an item it closed may or may not be in this very page. The invariant is on the whole walk.
      for (const item of page.body.items) listed.push(item.entry.number)
      pageLog.push({ round, items: page.body.items.map((i) => i.entry.number) })
      if (page.body.next === null) break
      after = `&after=${page.body.next}`
      expect(pages).toBeLessThan(40)
    }
    // A closed item is gone: a page read in a LATER round than the one that closed it (so after the close committed) never lists it.
    // (The page read in the closing round itself raced the close and may or may not list it.)
    expect(closedIn.size).toBeGreaterThan(0)
    for (const [item, closedRound] of closedIn) {
      for (const page of pageLog.filter((p) => p.round > closedRound)) expect(page.items, `item ${item} closed in round ${closedRound}, listed in round ${page.round}`).not.toContain(item)
    }
    // Nothing twice.
    expect(new Set(listed).size).toBe(listed.length)
    // Listed in the order the keyset gives: entry numbers ascend (one card, one writer).
    expect([...listed].sort((a, b) => a - b)).toEqual(listed)
    // An item closed ahead of the walk is never listed; the race with the very page being read can list one that closed a moment
    // later, so those two sets are compared apart: no item that was closed BEFORE the page that would have listed it was read.
    const everListed = new Set(listed)
    for (const e of closedBehind) expect(everListed.has(e), `item ${e} was listed, then closed`).toBe(true)
    // Nothing skipped: every item that was never closed is listed. (The one made during the very read of the last page can come
    // too late for it, and is the next poll's: the fresh walk below lists it.)
    for (const e of everCreated) {
      if (closedAhead.has(e) || closedBehind.has(e) || e === createdInRound) continue
      expect(everListed.has(e), `item ${e} was open throughout and was skipped`).toBe(true)
    }
    // Everything listed was created.
    for (const e of everListed) expect(everCreated.has(e)).toBe(true)
    // The last page leaves the inbox as it is: a fresh walk from the start lists exactly the items still open.
    const fresh: number[] = []
    let next: string | null = null
    do {
      const page: { status: number; body: Page } = await readPage(p, dbs[reader]!, `?limit=7${next === null ? '' : `&after=${next}`}`)
      expect(page.status).toBe(200)
      fresh.push(...page.body.items.map((i) => i.entry.number))
      next = page.body.next
    } while (next !== null)
    const stillOpen = [...everCreated].filter((e) => !closedAhead.has(e) && !closedBehind.has(e)).sort((a, b) => a - b)
    expect(fresh).toEqual(stillOpen)
    const last = await readPage(p, dbs[reader]!, '?limit=1')
    expect(last.body.openCount).toBe(stillOpen.length)
    expect(closedAhead.size).toBeGreaterThan(0)
    expect(closedBehind.size).toBeGreaterThan(0)
  }, 120_000)

  it('reads take no lock: the inbox and the card read answer 200 within lock_timeout while another connection holds the project, user, token, membership, card and notification rows for update', async () => {
    const p = await project()
    await ask(p, 'Held?')
    // Warm the token first: authentication refreshes `last_used_at` (an update of the token row) at most once a minute, and that
    // update, unlike the reads, would wait for a held token row. After this request it is not attempted again for a minute.
    expect((await readPage(p, dbs[reader]!, '')).status).toBe(200)
    const [proj] = await admin<{ id: string }[]>`select id from public.projects where slug = ${p.slug}`
    const [member] = await admin<{ id: string }[]>`select id from public.project_members where project_id = ${proj!.id} and user_id = ${p.devId}`
    const [token] = await admin<{ id: string }[]>`select id from public.agent_tokens where member_id = ${member!.id}`
    const [card] = await admin<{ id: string }[]>`select id from public.cards where project_id = ${proj!.id} and number = ${p.card}`
    const [note] = await admin<{ id: string }[]>`select id from public.notifications where project_id = ${proj!.id} and user_id = ${p.devId} limit 1`
    expect([proj, member, token, card, note].every((r) => r?.id)).toBe(true)

    let held!: () => void
    let release!: () => void
    const isHeld = new Promise<void>((r) => (held = r))
    const mayRelease = new Promise<void>((r) => (release = r))
    // The holder: one transaction on its own connection, every row `for update`, kept open until the reads are done.
    const holder = pools[3]!.begin(async (t) => {
      await t`select id from public.projects where id = ${proj!.id} for update`
      await t`select id from public.users where id = ${p.devId} for update`
      await t`select id from public.agent_tokens where id = ${token!.id} for update`
      await t`select id from public.project_members where id = ${member!.id} for update`
      await t`select id from public.cards where id = ${card!.id} for update`
      await t`select id from public.notifications where id = ${note!.id} for update`
      held()
      await mayRelease
    })
    // (This code base takes no advisory lock for a project: `pg_advisory` is used only for the handle and role-key check and by the
    // migration runner, neither of which a read reaches.)
    try {
      await isHeld
      // The holder really holds them: a third connection that refuses to wait is refused at once, on the project and on the item.
      for (const [table, id] of [['projects', proj!.id], ['notifications', note!.id], ['agent_tokens', token!.id]] as const) {
        await expect(pools[2]!.unsafe(`select id from public.${table} where id = '${id}' for update nowait`), table).rejects.toMatchObject({ code: '55P03' })
      }
      await pools[reader]!`set lock_timeout = '1s'`
      const started = Date.now()
      const inbox = await readPage(p, dbs[reader]!, '')
      const inboxMs = Date.now() - started
      const cardRes = await handleWith('get-card', dbs[reader] as unknown as AuthDb & Db, request(`/cards/${p.card}`, { token: p.token }), { number: String(p.card) }, cardGet)
      const cardMs = Date.now() - started - inboxMs
      expect(inbox.status).toBe(200)
      expect(inbox.body.items).toHaveLength(1)
      expect(cardRes.status).toBe(200)
      // Neither waited for the held rows (a wait would have ended in the 1 s lock_timeout, an error, not an answer).
      expect(inboxMs).toBeLessThan(900)
      expect(cardMs).toBeLessThan(900)
    } finally {
      await pools[reader]!`set lock_timeout = 0`
      release()
      await holder
    }
    // After the holder rolled back, the same `nowait` succeeds: the refusals above were the holder's, not a broken query.
    const [again] = await pools[2]!`select id from public.projects where id = ${proj!.id} for update nowait`
    expect(again!.id).toBe(proj!.id)
  }, 60_000)

  it('items written by one transaction at one instant (equal times) are paged across without a skip or a repeat', async () => {
    const p = await project()
    const [proj] = await admin<{ id: string }[]>`select id from public.projects where slug = ${p.slug}`
    // Three cards (the project's own and two more), each with three entries (numbers after the card's last), all of dev's items at
    // ONE instant. The notifications are written one by one in an order that is neither the expected order nor an ascending one, so
    // neither the insertion order nor the physical order of the table can stand in for the tie-break by card and entry number.
    const cards = [p.card]
    for (let i = 0; i < 2; i += 1) {
      const made = await createCard(dbs[0]!, O(), p.slug, { title: `Tie ${i}`, type: 'feature' })
      if (!made.ok) throw new Error('could not create a card')
      cards.push(made.value.number)
    }
    const entries = new Map<string, number>() // "card:k" (k = 1..3) -> entry number
    for (const card of cards) {
      const rows = await admin<{ number: number }[]>`
        with c as (update public.cards set last_entry_number = last_entry_number + 3 where project_id = ${proj!.id} and number = ${card} returning id, last_entry_number as last)
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
        select ${proj!.id}::uuid, c.id, c.last - 3 + g, 'comment', ${owner}::uuid, 'tie' from c, generate_series(1, 3) g returning number`
      rows.map((r) => r.number).sort((x, y) => x - y).forEach((number, k) => entries.set(`${card}:${k + 1}`, number))
    }
    const [a, b, c] = [...cards].sort((x, y) => x - y) as [number, number, number]
    const written: [number, number][] = [[c, 3], [a, 2], [b, 1], [c, 1], [a, 3], [b, 3], [a, 1], [c, 2], [b, 2]]
    for (const [card, k] of written) {
      await admin`
        insert into public.notifications (project_id, user_id, card_id, entry_id, cause, created_at)
        select ${proj!.id}::uuid, ${p.devId}::uuid, k.id, e.id, 'answer', timestamptz '2026-12-15 10:00:00.500000+00'
        from public.cards k join public.card_entries e on e.card_id = k.id
        where k.project_id = ${proj!.id} and k.number = ${card} and e.number = ${entries.get(`${card}:${k}`)!}`
    }
    const expected = [a, b, c].flatMap((card) => [1, 2, 3].map((k) => `${card}:${entries.get(`${card}:${k}`)}`))
    expect(expected).not.toEqual(written.map(([card, k]) => `${card}:${entries.get(`${card}:${k}`)}`))
    // Through the route, two at a time, following `next`: the expected order, nothing skipped, nothing twice (dev holds only these nine).
    const seen: string[] = []
    let next: string | null = null
    do {
      const res = await handleWith('inbox', dbs[reader] as unknown as AuthDb & Db, request(`/inbox?limit=2${next === null ? '' : `&after=${next}`}`, { token: p.token }), {}, inboxGet)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { items: { card: { number: number }; entry: { number: number } }[]; next: string | null }
      seen.push(...body.items.map((i) => `${i.card.number}:${i.entry.number}`))
      next = body.next
    } while (next !== null)
    expect(seen).toEqual(expected)
  }, 60_000)
})
