import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { createCard } from '@/lib/cards/data'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { postComment } from '@/lib/threads/data'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The migration that adds the `withdrawn` cause (*_notifications_withdrawn.sql, task A8e; decision 49) on a database that holds a
// project, members, a card and an item of every old cause, open and closed. It only widens `notifications_cause_check`. Not
// `endsWith('_notifications.sql')`: that name belongs to the A8a migration and its own tests.

const MIGRATION = () => listMigrations().find((f) => f.endsWith('_notifications_withdrawn.sql'))!
const BEFORE = () => listMigrations().filter((f) => f < MIGRATION())
const OLD_CAUSES = ['question', 'handoff', 'tag', 'answer', 'decision_picked'] as const

let box: Throwaway
let admin: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let projectId = ''
let cardId = ''
let devRole = ''
let agentA = ''
let agentB = ''
const entries: string[] = []

/** A digest of every table's rows (the notifications table included), so "nothing changed" is one comparison. */
async function digest(): Promise<Record<string, string>> {
  const tables = await admin<{ table_name: string }[]>`
    select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`
  const out: Record<string, string> = {}
  for (const { table_name } of tables) {
    const [row] = await admin.unsafe<{ d: string }[]>(
      `select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as d from public."${table_name}" t`,
    )
    out[table_name] = row!.d
  }
  return out
}

/** The values the cause check allows, read from the catalog. */
async function allowedCauses(): Promise<string[]> {
  const [row] = await admin<{ def: string }[]>`
    select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.notifications'::regclass and conname = 'notifications_cause_check'`
  return [...row!.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]!).sort()
}

let nextEntry = 0
/** A fresh item row for `cause` with raw SQL, as the release before this one wrote them. Returns nothing; throws on a refusal. */
async function insertItem(cause: string, o: { user?: string; closed?: boolean; role?: boolean } = {}): Promise<void> {
  const entry = entries[nextEntry++]!
  const user = o.user ?? agentA
  const wantsRole = o.role ?? (cause === 'handoff' || cause === 'question')
  const role = wantsRole ? devRole : null
  await admin`
    insert into public.notifications (project_id, user_id, card_id, entry_id, cause, via_role_id, closed_at, closed_how)
    values (${projectId}, ${user}, ${cardId}, ${entry}, ${cause}, ${role}, ${o.closed ? admin`now()` : null}, ${o.closed ? 'obsolete' : null})`
}

beforeAll(async () => {
  box = await createThrowawayDatabase(BEFORE())
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  db = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'o@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'wm-owner', true) returning id`
  owner = o!.id
  const slug = 'wm'
  const p = await createProject(db, { id: owner }, { name: 'Wm', slug, description: '' })
  if (!p.ok) throw new Error('fixture')
  projectId = p.value.id
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${projectId} and key = 'developer'`
  devRole = role!.id
  for (const handle of ['wm-a', 'wm-b']) {
    const a = await addAgent(db, { id: owner }, slug, { displayName: handle, handle, agentKind: 'grok', roleIds: [devRole] })
    if (!a.ok) throw new Error('fixture')
  }
  const [a] = await admin<{ id: string }[]>`select id from public.users where handle = 'wm-a'`
  const [b] = await admin<{ id: string }[]>`select id from public.users where handle = 'wm-b'`
  agentA = a!.id
  agentB = b!.id
  const made = await createCard(db, { id: owner }, slug, { title: 'A card', type: 'feature' })
  if (!made.ok) throw new Error('fixture')
  const [c] = await admin<{ id: string }[]>`select id from public.cards where project_id = ${projectId} and number = ${made.value.number}`
  cardId = c!.id
  // Plenty of entries to point items at (each user holds one item per entry).
  for (let i = 0; i < 40; i += 1) {
    const posted = await postComment(db, { id: owner }, slug, made.value.number, { body: `entry ${i}` })
    if (!posted.ok) throw new Error('fixture')
  }
  const rows = await admin<{ id: string }[]>`select id from public.card_entries where card_id = ${cardId} and kind = 'comment' order by number`
  entries.push(...rows.map((r) => r.id))
  // One open and one closed item of every old cause (written before the migration, as the release in production does).
  for (const cause of OLD_CAUSES) {
    await insertItem(cause, { user: agentA })
    await insertItem(cause, { user: agentB, closed: true })
  }
}, 120_000)

afterAll(async () => {
  await admin?.end()
  await box?.drop()
}, 60_000)

describe('the withdrawn-cause migration', () => {
  it('starts from the five causes', async () => {
    expect(await allowedCauses()).toEqual(['answer', 'decision_picked', 'handoff', 'question', 'tag'])
  })

  it('gives up whole, in about 5 seconds, when something holds a lock on notifications (lock_timeout), and the check is unchanged', async () => {
    const before = await digest()
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const locked = holder.begin(async (tx) => {
      await tx`lock table public.notifications in access share mode`
      await held
    })
    let code: string | undefined
    let ms = 0
    try {
      await new Promise((r) => setTimeout(r, 300))
      const started = Date.now()
      try {
        await applyMigration(box.url, MIGRATION())
      } catch (e) {
        code = (e as { code?: string }).code
      }
      ms = Date.now() - started
    } finally {
      release()
      await locked
      await holder.end()
    }
    expect(code).toBe('55P03')
    expect(ms).toBeGreaterThan(4_000)
    expect(ms).toBeLessThan(15_000)
    console.info(`lock_timeout run: refused with 55P03 after ${ms} ms`)
    expect(await allowedCauses()).toEqual(['answer', 'decision_picked', 'handoff', 'question', 'tag'])
    expect(await digest()).toEqual(before)
  }, 30_000)

  it('takes ACCESS EXCLUSIVE on notifications and on no other table of public', async () => {
    const file = readFileSync(path.resolve(import.meta.dirname, '../../supabase/migrations', MIGRATION()), 'utf8')
    const probe = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    class Rollback extends Error {}
    let held: { relname: string; mode: string }[] = []
    try {
      await probe.begin(async (tx) => {
        await tx.unsafe(file)
        held = await tx<{ relname: string; mode: string }[]>`
          select c.relname, l.mode from pg_locks l
          join pg_class c on c.oid = l.relation
          join pg_namespace n on n.oid = c.relnamespace
          where l.pid = pg_backend_pid() and l.locktype = 'relation' and n.nspname = 'public' and c.relkind = 'r'
          order by c.relname, l.mode`
        throw new Rollback()
      })
    } catch (e) {
      if (!(e instanceof Rollback)) throw e
    } finally {
      await probe.end()
    }
    expect([...new Set(held.map((h) => h.relname))]).toEqual(['notifications'])
    expect(held.map((h) => h.mode)).toContain('AccessExclusiveLock')
    console.info(`locks of the file (public tables): ${held.map((h) => `${h.relname}:${h.mode}`).join(', ')}`)
    // Rolled back whole: the check is still the old one.
    expect(await allowedCauses()).toEqual(['answer', 'decision_picked', 'handoff', 'question', 'tag'])
  })

  it('applies to a database with an item of every old cause, changing no row of any table, to exactly six causes, validated, same name', async () => {
    const before = await digest()
    expect(Object.keys(before)).toContain('notifications')
    await applyMigration(box.url, MIGRATION())
    expect(await digest()).toEqual(before)
    expect(await allowedCauses()).toEqual(['answer', 'decision_picked', 'handoff', 'question', 'tag', 'withdrawn'])
    const checks = await admin<{ conname: string; convalidated: boolean }[]>`
      select conname, convalidated from pg_constraint where conrelid = 'public.notifications'::regclass and contype = 'c' order by conname`
    expect(checks.map((c) => c.conname)).toEqual([
      'notifications_cause_check',
      'notifications_closed_check',
      'notifications_closed_how_check',
      'notifications_handoff_via_check',
      'notifications_via_role_check',
    ])
    expect(checks.every((c) => c.convalidated)).toBe(true)
  })

  it('the previous release\'s writes still pass: one more item of every old cause, open and closed', async () => {
    for (const cause of OLD_CAUSES) {
      await insertItem(cause, { user: agentB })
      await insertItem(cause, { user: agentA, closed: true })
    }
    const [n] = await admin<{ n: number }[]>`select count(*)::int as n from public.notifications`
    expect(n!.n).toBe(20)
  })

  it('accepts withdrawn with no role, refuses it with a role (via_role_check) and refuses an unknown cause (cause_check)', async () => {
    await insertItem('withdrawn', { user: agentA, role: false })
    const refused = async (cause: string, role: string | null) => {
      try {
        await admin`
          insert into public.notifications (project_id, user_id, card_id, entry_id, cause, via_role_id)
          values (${projectId}, ${agentB}, ${cardId}, ${entries[nextEntry++]!}, ${cause}, ${role})`
      } catch (e) {
        const c = e as { code?: string; constraint_name?: string }
        return { code: c.code, constraint: c.constraint_name }
      }
      return undefined
    }
    expect(await refused('withdrawn', devRole)).toEqual({ code: '23514', constraint: 'notifications_via_role_check' })
    expect(await refused('wake', null)).toEqual({ code: '23514', constraint: 'notifications_cause_check' })
    expect(await refused('withdrawn', null)).toBeUndefined()
  })

  it('run a second time by hand it does the same again (drop, add, validate) and changes nothing', async () => {
    const before = await digest()
    await applyMigration(box.url, MIGRATION())
    expect(await digest()).toEqual(before)
    expect(await allowedCauses()).toEqual(['answer', 'decision_picked', 'handoff', 'question', 'tag', 'withdrawn'])
  })
})
