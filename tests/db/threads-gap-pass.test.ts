import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { createCard, moveCard } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { askQuestion, postComment } from '@/lib/threads/data'
import { sql } from './helpers'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The gap pass (20261201200000_thread_gap_pass.sql): a second pass over the stage changes that have no handoff entry, written
// by the release before T2 while T2's migration was deploying. Everything runs in throwaway databases, on the schema before
// this file, seeded with raw SQL in the shape the old release wrote: a stage change with no entry, no roles and no counter bump.

const GAP = () => listMigrations().find((f) => f.endsWith('_thread_gap_pass.sql'))!
const BEFORE_GAP = () => listMigrations().filter((f) => f < GAP())
// The code under test writes the columns of the current schema, so the migrations written AFTER the gap pass are applied first
// (they do not touch what the gap pass reads or writes); the gap pass itself is the one file each test applies, after seeding.
const AFTER_GAP = () => listMigrations().filter((f) => f > GAP())
const open = (url: string) => postgres(url, { prepare: false, max: 1, onnotice: () => {} })
const t = (n: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, n))
const iso = (d: Date) => d.toISOString()
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const boxes: Throwaway[] = []
const pools: postgres.Sql[] = []
afterAll(async () => {
  await sql.end()
  for (const p of pools) await p.end()
  for (const b of boxes) await b.drop()
}, 60_000)

async function newBox(files: string[] = [...BEFORE_GAP(), ...AFTER_GAP()]) {
  const box = await createThrowawayDatabase(files)
  boxes.push(box)
  const db = open(box.url)
  const second = open(box.url)
  pools.push(db, second)
  return { box, db, second, orm: drizzle(db, { schema }) }
}

type Box = Awaited<ReturnType<typeof newBox>>

async function owner(db: postgres.Sql, handle = 'gap-owner') {
  const auth = randomUUID()
  await db`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', ${handle + '@example.test'})`
  const [u] = await db<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, ${handle}, ${handle}, true) returning id`
  return u!.id
}

/** A project made by the app (default roles and stages, with their acting roles). */
async function project(b: Box, ownerId: string, slug: string) {
  const r = await createProject(b.orm, { id: ownerId }, { name: slug, slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const stages = Object.fromEntries((await b.db<{ id: string; key: string }[]>`select id, key from public.project_stages where project_id = ${r.value.id}`).map((s) => [s.key, s.id]))
  const roles = Object.fromEntries((await b.db<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${r.value.id}`).map((s) => [s.key, s.id]))
  return { id: r.value.id, slug, stages, roles }
}

type P = Awaited<ReturnType<typeof project>>

/** A card as the old release wrote it: counter at `counter`, updated_at at a fixed time. */
async function card(db: postgres.Sql, p: P, ownerId: string, number: number, stage: string, counter = 0) {
  const [c] = await db<{ id: string }[]>`
    insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, created_at, updated_at, last_entry_number)
    values (${p.id}, ${number}, ${`card ${number}`}, 'feature', ${p.stages[stage]!}, ${ownerId}, ${iso(t(0))}, ${iso(t(0))}, ${counter}) returning id`
  await db`update public.projects set last_card_number = greatest(last_card_number, ${number}) where id = ${p.id}`
  return c!.id
}

/** A stage change as the old release wrote it: no roles, and no entry. */
async function change(db: postgres.Sql, p: P, cardId: string, id: string, from: string | null, to: string, kind: string, at: Date, version: number, actor: string) {
  await db`
    insert into public.card_stage_changes (id, card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, card_version, created_at)
    values (${id}, ${cardId}, ${p.id}, ${from ? p.stages[from]! : null}, ${p.stages[to]!}, ${actor}, ${kind}, ${version}, ${iso(at)})`
}

const entriesOf = (db: postgres.Sql, cardId: string) =>
  db<{ number: number; kind: string; author: string; created_at: number; stage_change_id: string | null }[]>`
    select number, kind, author_user_id as author, (extract(epoch from created_at) * 1000)::float8 as created_at, stage_change_id from public.card_entries where card_id = ${cardId} order by number`
const counterOf = async (db: postgres.Sql, cardId: string) => (await db<{ n: number; u: number }[]>`select last_entry_number as n, (extract(epoch from updated_at) * 1000)::float8 as u from public.cards where id = ${cardId}`)[0]!
const rolesOf = async (db: postgres.Sql, id: string) =>
  (await db<{ from: string | null; to: string | null }[]>`select from_role_id as "from", to_role_id as "to" from public.card_stage_changes where id = ${id}`)[0]!

async function snapshot(db: postgres.Sql) {
  const rows = await db<{ s: unknown }[]>`
    select jsonb_build_object(
      'cards', (select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]') from public.cards c),
      'changes', (select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]') from public.card_stage_changes c),
      'entries', (select coalesce(jsonb_agg(to_jsonb(e) order by e.id), '[]') from public.card_entries e)) as s`
  return rows[0]!.s
}

async function triggersOn(db: postgres.Sql) {
  return db<{ table: string; name: string; enabled: string }[]>`
    select c.relname as "table", t.tgname as name, t.tgenabled as enabled from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where not t.tgisinternal and c.relname in ('cards', 'card_stage_changes', 'card_entries') order by 1, 2`
}

/** Gap rows of every shape the pass has to handle, and rows it must leave alone. */
async function seedGaps(b: Box) {
  const o = await owner(b.db)
  const p = await project(b, o, 'gap')
  const db = b.db
  const only = await card(db, p, o, 1, 'backlog')
  await change(db, p, only, uuid(1), null, 'backlog', 'create', t(1), 1, o)

  // Two gap rows whose created_at order is the opposite of their version order: the version decides.
  const two = await card(db, p, o, 2, 'refining')
  await change(db, p, two, uuid(21), 'backlog', 'refining', 'move', t(9), 2, o) // version 2, later created_at
  await change(db, p, two, uuid(22), 'refining', 'awaiting-approval', 'move', t(5), 3, o) // version 3, earlier created_at

  // A card that got a comment (number 1) after its gap row was written: the gap row is numbered after it.
  const newer = await card(db, p, o, 3, 'backlog', 1)
  await change(db, p, newer, uuid(31), null, 'backlog', 'create', t(1), 1, o)
  await db`insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, created_at) values (${p.id}, ${newer}, 1, 'comment', ${o}, 'later', ${iso(t(50))})`

  // Into a stage with no acting role: that role stays null, the other one is filled.
  const norole = await card(db, p, o, 4, 'in-review')
  await change(db, p, norole, uuid(41), 'in-development', 'in-review', 'move', t(1), 2, o)

  // A stage change that HAS its entry and null roles for stages that do have an acting role: it is untouched.
  const has = await card(db, p, o, 5, 'ready', 1)
  await change(db, p, has, uuid(51), 'awaiting-approval', 'ready', 'approve', t(1), 2, o)
  await db`insert into public.card_entries (project_id, card_id, number, kind, author_user_id, stage_change_id, created_at) values (${p.id}, ${has}, 1, 'handoff', ${o}, ${uuid(51)}, ${iso(t(1))})`

  // A card with no gap and a counter of its own: not touched.
  const plain = await card(db, p, o, 6, 'backlog', 3)
  return { o, p, only, two, newer, norole, has, plain }
}

describe('the gap pass on gap rows', () => {
  it('fills the roles, the handoff entries and the counters of the gap cards only', async () => {
    const b = await newBox()
    const s = await seedGaps(b)
    const { db, box } = b
    const beforeHas = await rolesOf(db, uuid(51))
    const beforePlain = await counterOf(db, s.plain)
    const beforeHasCounter = await counterOf(db, s.has)
    expect(beforeHas).toEqual({ from: null, to: null })
    await applyMigration(box.url, GAP())

    // A card with only a gap row.
    expect(await entriesOf(db, s.only)).toEqual([{ number: 1, kind: 'handoff', author: s.o, created_at: t(1).getTime(), stage_change_id: uuid(1) }])
    expect(await rolesOf(db, uuid(1))).toEqual({ from: null, to: s.p.roles.product })
    expect((await counterOf(db, s.only)).n).toBe(1)

    // The version decides, whatever the times say.
    expect((await entriesOf(db, s.two)).map((e) => [e.number, e.stage_change_id])).toEqual([
      [1, uuid(21)],
      [2, uuid(22)],
    ])
    expect((await entriesOf(db, s.two)).map((e) => e.created_at)).toEqual([t(9).getTime(), t(5).getTime()])
    expect((await counterOf(db, s.two)).n).toBe(2)
    expect(await rolesOf(db, uuid(22))).toEqual({ from: s.p.roles.product, to: s.p.roles.approver })

    // After the comment that was already there.
    expect((await entriesOf(db, s.newer)).map((e) => [e.number, e.kind])).toEqual([[1, 'comment'], [2, 'handoff']])
    expect((await counterOf(db, s.newer)).n).toBe(2)

    // The role the stage does not have stays null.
    expect(await rolesOf(db, uuid(41))).toEqual({ from: s.p.roles.developer, to: null })
    expect((await entriesOf(db, s.norole)).map((e) => e.number)).toEqual([1])

    // A stage change that has an entry is untouched, and so is every counter of a card without a gap.
    expect(await rolesOf(db, uuid(51))).toEqual(beforeHas)
    expect(await counterOf(db, s.has)).toEqual(beforeHasCounter)
    expect(await counterOf(db, s.plain)).toEqual(beforePlain)
    expect(await entriesOf(db, s.plain)).toEqual([])

    // updated_at is kept on every card, the gap cards included.
    for (const id of [s.only, s.two, s.newer, s.norole]) expect((await counterOf(db, id)).u).toEqual(t(0).getTime())
    // No stage change is left without an entry.
    const [left] = await db<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes c where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id)`
    expect(left!.n).toBe(0)
  })

  it('leaves every trigger it switched off enabled again', async () => {
    const b = await newBox()
    await seedGaps(b)
    const before = await triggersOn(b.db)
    await applyMigration(b.box.url, GAP())
    const after = await triggersOn(b.db)
    expect(after).toEqual(before)
    expect(after.every((r) => r.enabled === 'O')).toBe(true)
    expect(after.map((r) => r.name)).toEqual(expect.arrayContaining(['card_stage_changes_guard_update', 'cards_set_updated_at']))
  })

  it('adds nothing when its block runs a second time', async () => {
    const b = await newBox()
    await seedGaps(b)
    await applyMigration(b.box.url, GAP())
    const once = await snapshot(b.db)
    await applyMigration(b.box.url, GAP())
    expect(await snapshot(b.db)).toEqual(once)
  })

  it('leaves the release that is live working on a card that had a gap row, with numbers that continue', async () => {
    const b = await newBox()
    const s = await seedGaps(b)
    await applyMigration(b.box.url, GAP())
    const as = { id: s.o }
    // card 2 has entries 1 and 2: the next ones are 3, 4 and 5, with no gap and no duplicate.
    expect(await postComment(b.orm, as, 'gap', 2, { body: 'after' })).toMatchObject({ ok: true, value: { entry: 3 } })
    expect(await askQuestion(b.orm, as, 'gap', 2, { body: 'Ready?', toRoleId: s.p.roles.qa })).toMatchObject({ ok: true, value: { entry: 4 } })
    expect(await moveCard(b.orm, as, 'gap', 2, { from: 'refining', to: 'backlog' })).toMatchObject({ ok: true })
    expect((await entriesOf(b.db, s.two)).map((e) => e.number)).toEqual([1, 2, 3, 4, 5])
    expect((await counterOf(b.db, s.two)).n).toBe(5)
    // A new card is numbered from 1.
    expect(await createCard(b.orm, as, 'gap', { title: 'New', type: 'feature' })).toMatchObject({ ok: true })
    const [e] = await b.db<{ number: number }[]>`select e.number from public.card_entries e join public.cards c on c.id = e.card_id where c.project_id = ${s.p.id} and c.title = 'New'`
    expect(e!.number).toBe(1)
  })
})

describe('the gap pass without gap rows', () => {
  it('changes nothing, and does not even wait for a lock', async () => {
    const b = await newBox()
    const o = await owner(b.db)
    const p = await project(b, o, 'calm')
    for (let i = 0; i < 3; i++) {
      expect((await createCard(b.orm, { id: o }, p.slug, { title: `c${i}`, type: 'feature' })).ok).toBe(true)
    }
    expect(await moveCard(b.orm, { id: o }, p.slug, 1, { from: 'backlog', to: 'refining' })).toMatchObject({ ok: true })
    expect(await postComment(b.orm, { id: o }, p.slug, 2, { body: 'hi' })).toMatchObject({ ok: true })
    const before = await snapshot(b.db)
    // A write in flight holds ROW EXCLUSIVE on cards. The pass takes no lock when it has nothing to do, so it does not wait for it.
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const writing = b.second
      .begin(async (tx) => {
        await tx`update public.cards set title = title where project_id = ${p.id} and number = 3`
        await held
        throw new Error('rollback')
      })
      .catch(() => undefined)
    await new Promise((r) => setTimeout(r, 200))
    const started = Date.now()
    await applyMigration(b.box.url, GAP())
    expect(Date.now() - started).toBeLessThan(2000)
    release()
    await writing
    expect(await snapshot(b.db)).toEqual(before)
  })

  it('applies to an empty database', async () => {
    const b = await newBox()
    await applyMigration(b.box.url, GAP())
    expect(await snapshot(b.db)).toEqual({ cards: [], changes: [], entries: [] })
  })

  it('changes no table, column or constraint, takes its lock in one statement and times out after 5 seconds', () => {
    const file = readFileSync(path.resolve(import.meta.dirname, '../../supabase/migrations', GAP()), 'utf8')
    expect(file).not.toMatch(/\b(create|drop)\s+(table|index|function|trigger)\b/i)
    expect(file).not.toMatch(/\balter\s+table\s+\S+\s+(add|drop|alter|rename)\b/i)
    expect(file).toMatch(/lock table public\.cards, public\.card_stage_changes, public\.card_entries in share row exclusive mode/)
    expect(file).toMatch(/set local lock_timeout = '5s'/)
  })
})

describe('the gap pass racing a live write', () => {
  it('waits for the thread write in flight, then numbers after it: both commit, numbers are distinct and contiguous', async () => {
    const b = await newBox()
    const s = await seedGaps(b)
    const other = drizzle(b.second, { schema })
    // Hold a comment on card 3 (counter 1, and a gap row with no entry) open: it has taken number 2 and is in the audit insert.
    const name = `gap_slow_${Date.now().toString(36)}`
    await b.db.unsafe(`
      create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(1.2); return new; end $$;
      create trigger ${name} before insert on public.audit_log for each row when (new.action = 'thread.comment') execute function public.${name}();`)
    try {
      const comment = postComment(other, { id: s.o }, 'gap', 3, { body: 'live' })
      await new Promise((r) => setTimeout(r, 300))
      const [posted] = await Promise.all([comment, applyMigration(b.box.url, GAP())])
      expect(posted).toMatchObject({ ok: true, value: { entry: 2 } })
    } finally {
      await b.db.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
    }
    expect((await entriesOf(b.db, s.newer)).map((e) => [e.number, e.kind])).toEqual([
      [1, 'comment'],
      [2, 'comment'],
      [3, 'handoff'],
    ])
    expect((await counterOf(b.db, s.newer)).n).toBe(3)
  })
})
