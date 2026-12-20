import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { createCard, moveCard as moveCardRaw } from '@/lib/cards/data'
import { appendEntry } from '@/lib/cards/entries'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The numbering of thread entries between real connections, in a throwaway database, the way
// workflow-race.test.ts does it: a trigger that sleeps in the audit insert (after the writes, before
// the commit) holds the first transaction open while the second one starts.

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: ReturnType<typeof drizzle<typeof schema>>[] = []
let adminDb: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`

async function moveCard(db: typeof adminDb, slug: string, number: number, to: string, from?: string) {
  const [current] = await admin<{ key: string }[]>`
    select s.key from public.cards c join public.projects p on p.id = c.project_id
    join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
    where p.slug = ${slug} and c.number = ${number}`
  return moveCardRaw(db, { id: owner }, slug, number, { from: from ?? current!.key, to })
}

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 3 }, open)
  dbs = pools.map((p) => drizzle(p, { schema }))
  adminDb = drizzle(admin, { schema })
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

async function proj() {
  const slug = `r${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  return { id: r.value.id, slug }
}

async function seedCard(slug: string) {
  const r = await createCard(adminDb, { id: owner }, slug, { title: 'Seed', type: 'feature' })
  if (!r.ok) throw new Error('could not create card')
  return r.value.number
}

/** A trigger that sleeps (or fails) in the audit insert for rows matching `when`. Returns the function that removes it. */
async function auditTrigger(when: string, body: string) {
  const name = `race_trg_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin ${body} return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (${when}) execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

const outcome = (r: { ok: boolean; reason?: string }) => (r.ok ? 'ok' : r.reason!)

/** The thread of a card must be 1..counter, one handoff entry per stage change, no number twice. */
async function expectCleanThread(projectId: string, number: number) {
  const [c] = await admin<{ id: string; last_entry_number: number }[]>`select id, last_entry_number from public.cards where project_id = ${projectId} and number = ${number}`
  const entries = await admin<{ number: number; stage_change_id: string | null }[]>`select number, stage_change_id from public.card_entries where card_id = ${c!.id} order by number`
  const [sc] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes where card_id = ${c!.id}`
  expect(entries.map((e) => e.number)).toEqual(Array.from({ length: c!.last_entry_number }, (_, i) => i + 1))
  expect(entries).toHaveLength(sc!.n)
  expect(new Set(entries.map((e) => e.stage_change_id)).size).toBe(sc!.n)
}

describe('entry numbers between real connections', () => {
  it('two moves of two cards of one project at once: each card keeps its own gapless numbers', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const a = await seedCard(p.slug)
      const b = await seedCard(p.slug)
      const drop = await auditTrigger(`new.action = 'card.move' and new.project_id = '${p.id}'`, 'perform pg_sleep(0.4);')
      try {
        const r = await Promise.all([moveCard(dbs[0]!, p.slug, a, 'refining'), moveCard(dbs[1]!, p.slug, b, 'refining')])
        expect(r.map(outcome)).toEqual(['ok', 'ok'])
      } finally {
        await drop()
      }
      for (const number of [a, b]) {
        await expectCleanThread(p.id, number)
        const [row] = await admin<{ last_entry_number: number }[]>`select last_entry_number from public.cards where project_id = ${p.id} and number = ${number}`
        expect(row!.last_entry_number).toBe(2)
      }
    }
  })

  it('two moves of the same card from the same stage: one succeeds, the other is refused, one entry is written', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const a = await seedCard(p.slug)
      const drop = await auditTrigger(`new.action = 'card.move' and new.project_id = '${p.id}'`, 'perform pg_sleep(0.4);')
      try {
        const r = await Promise.all([moveCard(dbs[0]!, p.slug, a, 'refining', 'backlog'), moveCard(dbs[1]!, p.slug, a, 'refining', 'backlog')])
        expect(r.map(outcome).sort()).toEqual(['ok', 'stage-changed'])
      } finally {
        await drop()
      }
      await expectCleanThread(p.id, a)
      const [row] = await admin<{ last_entry_number: number }[]>`select last_entry_number from public.cards where project_id = ${p.id} and number = ${a}`
      expect(row!.last_entry_number).toBe(2)
    }
  })

  it('appendEntry on the same card from three connections at once, with no project lock: three different numbers, no gap', async () => {
    const p = await proj()
    const a = await seedCard(p.slug) // entry 1
    const [card] = await admin<{ id: string }[]>`select id from public.cards where project_id = ${p.id} and number = ${a}`
    const write = (db: (typeof dbs)[number], body: string) =>
      db.transaction(async (tx) => {
        const number = await appendEntry(tx, { projectId: p.id, cardId: card!.id, authorUserId: owner, kind: 'comment', body })
        await new Promise((r) => setTimeout(r, 300)) // hold the transaction open
        return number
      })
    const numbers = await Promise.all(dbs.map((db, i) => write(db, `c${i}`)))
    expect([...numbers].sort()).toEqual([2, 3, 4])
    await expectCleanThreadComments(card!.id, 4)
  })
})

async function expectCleanThreadComments(cardId: string, count: number) {
  const rows = await admin<{ number: number }[]>`select number from public.card_entries where card_id = ${cardId} order by number`
  expect(rows.map((r) => r.number)).toEqual(Array.from({ length: count }, (_, i) => i + 1))
  const [c] = await admin<{ last_entry_number: number }[]>`select last_entry_number from public.cards where id = ${cardId}`
  expect(c!.last_entry_number).toBe(count)
}

describe('a change that fails after its stage change leaves nothing behind', () => {
  it('a move whose audit insert fails: no stage change, no entry, no bumped counter, and the next move gets the number back', async () => {
    const p = await proj()
    const a = await seedCard(p.slug)
    const drop = await auditTrigger(`new.action = 'card.move' and new.project_id = '${p.id}'`, "raise exception 'audit refused';")
    try {
      await expect(moveCard(adminDb, p.slug, a, 'refining')).rejects.toThrow()
    } finally {
      await drop()
    }
    const [c] = await admin<{ id: string; last_entry_number: number; version: number }[]>`select id, last_entry_number, version from public.cards where project_id = ${p.id} and number = ${a}`
    expect(c).toMatchObject({ last_entry_number: 1, version: 1 })
    const [e] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_entries where card_id = ${c!.id}`
    const [s] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes where card_id = ${c!.id}`
    expect([e!.n, s!.n]).toEqual([1, 1])
    expect((await moveCard(adminDb, p.slug, a, 'refining')).ok).toBe(true)
    await expectCleanThread(p.id, a)
  })

  it('a card whose creation fails after the entry: no card, no entry, and the project number is not burned', async () => {
    const p = await proj()
    const drop = await auditTrigger(`new.action = 'card.create' and new.project_id = '${p.id}'`, "raise exception 'audit refused';")
    try {
      await expect(createCard(adminDb, { id: owner }, p.slug, { title: 'Doomed', type: 'feature' })).rejects.toThrow()
    } finally {
      await drop()
    }
    const [c] = await admin<{ n: number }[]>`select count(*)::int as n from public.cards where project_id = ${p.id}`
    const [e] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_entries where project_id = ${p.id}`
    expect([c!.n, e!.n]).toEqual([0, 0])
    expect(await seedCard(p.slug)).toBe(1)
  })
})
