import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { postComment } from '@/lib/threads/data'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The notifications migration (*_notifications.sql) on a database that already holds a project, members, cards, questions, tags and
// a Decision, and the previous release's writes against the migrated schema (task A8a). The production build applies the migration
// BEFORE the new code is deployed, so the release that is live must keep working. The file only creates a new table, its indexes,
// one trigger function and its triggers.
//
// "The previous release's writes" are raw SQL here, statement for statement what the data functions did before A8a (the data
// functions of this branch would write notifications, which is the point of the new release): a comment with a tag, a question to a
// role, its answer and closing, a stage change with its handoff entry, and a new card.

const MIGRATION = () => listMigrations().find((f) => f.endsWith('_notifications.sql'))!
const BEFORE = () => listMigrations().filter((f) => f < MIGRATION())

let box: Throwaway
let admin: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let slug = ''
let projectId = ''
let devRole = ''
let agent = ''
let cardNumber = 0

/** A digest of every existing table's rows, so "nothing changed" is one comparison. */
async function digest(): Promise<Record<string, string>> {
  const tables = await admin<{ table_name: string }[]>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'notifications' order by table_name`
  const out: Record<string, string> = {}
  for (const { table_name } of tables) {
    const [row] = await admin.unsafe<{ d: string }[]>(
      `select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as d from public."${table_name}" t`,
    )
    out[table_name] = row!.d
  }
  return out
}

beforeAll(async () => {
  box = await createThrowawayDatabase(BEFORE())
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  db = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'o@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'mig-owner', true) returning id`
  owner = o!.id
  slug = 'mig'
  const p = await createProject(db, { id: owner }, { name: 'Mig', slug, description: '' })
  if (!p.ok) throw new Error('fixture')
  projectId = p.value.id
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${projectId} and key = 'developer'`
  devRole = role!.id
  const a = await addAgent(db, { id: owner }, slug, { displayName: 'Old bot', handle: 'old-bot', agentKind: 'grok', roleIds: [devRole] })
  if (!a.ok) throw new Error('fixture')
  const [u] = await admin<{ id: string }[]>`select id from public.users where handle = 'old-bot'`
  agent = u!.id
  cardNumber = await createCardOld('Old card')
}, 60_000)

afterAll(async () => {
  await admin?.end()
  await box?.drop()
}, 60_000)

/** What the previous release's `createCard` did, in raw SQL. */
async function createCardOld(title: string): Promise<number> {
  return admin.begin(async (tx) => {
    const [n] = await tx<{ n: number }[]>`update public.projects set last_card_number = last_card_number + 1 where id = ${projectId} returning last_card_number as n`
    const [stage] = await tx<{ id: string }[]>`select id from public.project_stages where project_id = ${projectId} and key = 'backlog'`
    const [card] = await tx<{ id: string }[]>`
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id)
      values (${projectId}, ${n!.n}, ${title}, 'feature', ${stage!.id}, ${owner}) returning id`
    await stageChangeOld(tx, card!.id, null, stage!.id, 'create', owner)
    return n!.n
  })
}

type Sql = postgres.TransactionSql

async function roleOfStage(tx: Sql, stageId: string | null): Promise<string | null> {
  if (stageId === null) return null
  const [s] = await tx<{ r: string | null }[]>`select acting_role_id as r from public.project_stages where id = ${stageId}`
  return s!.r
}

/** `recordStageChange` before A8a: the stage change row and its handoff entry, nothing else. */
async function stageChangeOld(tx: Sql, cardId: string, from: string | null, to: string, kind: string, actor: string): Promise<number> {
  const [sc] = await tx<{ id: string }[]>`
    insert into public.card_stage_changes (card_id, project_id, from_stage_id, to_stage_id, from_role_id, to_role_id, actor_user_id, kind, card_version)
    values (${cardId}, ${projectId}, ${from}, ${to}, ${await roleOfStage(tx, from)}, ${await roleOfStage(tx, to)}, ${actor}, ${kind}, 1) returning id`
  return entryOld(tx, cardId, 'handoff', actor, { stage_change_id: sc!.id })
}

async function entryOld(tx: Sql, cardId: string, kind: string, author: string, extra: Record<string, unknown> = {}): Promise<number> {
  const [c] = await tx<{ n: number }[]>`update public.cards set last_entry_number = last_entry_number + 1 where id = ${cardId} returning last_entry_number as n`
  const cols = { project_id: projectId, card_id: cardId, number: c!.n, kind, author_user_id: author, ...extra }
  const names = Object.keys(cols)
  await tx.unsafe(
    `insert into public.card_entries (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(cols) as never[],
  )
  return c!.n
}

/** A comment tagging the agent, a question to the Developer role, one left open, and the first one answered and closed (old release, raw). */
async function oldThread(number: number): Promise<void> {
  await admin.begin(async (tx) => {
    const [card] = await tx<{ id: string }[]>`select id from public.cards where project_id = ${projectId} and number = ${number}`
    const idOf = async (n: number) => (await tx<{ id: string }[]>`select id from public.card_entries where card_id = ${card!.id} and number = ${n}`)[0]!.id
    const comment = await entryOld(tx, card!.id, 'comment', owner, { body: 'hello @old-bot' })
    await tx`insert into public.card_entry_tags (project_id, entry_id, tagged_user_id) values (${projectId}, ${await idOf(comment)}, ${agent})`
    const q = await entryOld(tx, card!.id, 'question', owner, { body: 'Ready?', addressed_role_id: devRole })
    await entryOld(tx, card!.id, 'question', owner, { body: 'Still open?', addressed_role_id: devRole })
    const a = await entryOld(tx, card!.id, 'answer', agent, { body: 'Yes', answers_entry_id: await idOf(q) })
    await tx`
      update public.card_entries set closed_at = now(), closed_by_user_id = ${agent}, closed_how = 'answered', closed_answer_entry_id = ${await idOf(a)}
      where id = ${await idOf(q)}`
  })
}

describe('the notifications migration', () => {
  it('gives up whole, changing nothing, when something holds a lock it needs (lock_timeout)', async () => {
    const before = await digest()
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const locked = holder.begin(async (tx) => {
      await tx`lock table public.card_entries in row exclusive mode`
      await held
    })
    try {
      await new Promise((r) => setTimeout(r, 300))
      let code: string | undefined
      try {
        await applyMigration(box.url, MIGRATION())
      } catch (e) {
        code = (e as { code?: string }).code
      }
      expect(code).toBe('55P03')
    } finally {
      release()
      await locked
      await holder.end()
    }
    expect(await admin`select 1 from pg_class where oid = to_regclass('public.notifications')`).toHaveLength(0)
    expect(await admin`select 1 from pg_proc where proname = 'guard_notification_close'`).toHaveLength(0)
    expect(await digest()).toEqual(before)
  })

  it('applies to a database that holds a project, members, a card, tags, a question and its answer, and changes none of their rows', async () => {
    // The existing rows: a comment with a tag, a question to a role, another left open, its answer and closing (raw, as the old
    // release wrote them: the code of this branch needs the table).
    await oldThread(cardNumber)
    const before = await digest()
    expect(Object.keys(before).length).toBeGreaterThan(5)
    await applyMigration(box.url, MIGRATION())
    expect(await digest()).toEqual(before)
    expect(await admin`select 1 from public.notifications`).toHaveLength(0)
  })

  it('adds only the table, its indexes, one function and its triggers, with RLS on and no rights for the API roles', async () => {
    const triggers = await admin<{ t: string }[]>`
      select tgname as t from pg_trigger where tgrelid = 'public.notifications'::regclass and not tgisinternal order by tgname`
    expect(triggers.map((r) => r.t)).toEqual(['notifications_close_once', 'notifications_immutable'])
    const rls = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.notifications'::regclass`
    expect(rls[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false })
    expect(await admin`select 1 from pg_policy where polrelid = 'public.notifications'::regclass`).toHaveLength(0)
    const grants = await admin`
      select 1 from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'notifications' and grantee in ('anon', 'authenticated', 'service_role', 'public')`
    expect(grants).toHaveLength(0)
    const fns = await admin<{ proname: string }[]>`
      select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and proname = 'guard_notification_close'`
    expect(fns).toHaveLength(1)
    const fks = await admin<{ target: string }[]>`
      select confrelid::regclass::text as target from pg_constraint where conrelid = 'public.notifications'::regclass and contype = 'f'`
    expect(fks.map((r) => r.target).sort()).toEqual(['card_entries', 'cards', 'project_members', 'project_roles'])
  })

  it('still accepts what the previous release writes and writes no notification for any of it', async () => {
    const number = await createCardOld('New card')
    expect(number).toBeGreaterThan(cardNumber)
    await oldThread(number)
    // A move: the stage change, its handoff entry and the card's new stage.
    await admin.begin(async (tx) => {
      const [card] = await tx<{ id: string }[]>`select id from public.cards where project_id = ${projectId} and number = ${number}`
      const [from] = await tx<{ id: string }[]>`select stage_id as id from public.cards where id = ${card!.id}`
      const [to] = await tx<{ id: string }[]>`select id from public.project_stages where project_id = ${projectId} and key = 'refining'`
      await stageChangeOld(tx, card!.id, from!.id, to!.id, 'move', owner)
      await tx`update public.cards set stage_id = ${to!.id}, version = version + 1 where id = ${card!.id}`
    })
    expect(await admin`select 1 from public.notifications`).toHaveLength(0)
  })

  it('the new release writes against the migrated schema: a comment tagging the agent notifies it, once', async () => {
    const number = await createCardOld('Card for the new release')
    const posted = await postComment(db, { id: owner }, slug, number, { body: 'look @old-bot' })
    expect(posted.ok).toBe(true)
    const rows = await admin<{ user_id: string; cause: string }[]>`select user_id, cause from public.notifications`
    expect(rows).toEqual([{ user_id: agent, cause: 'tag' }])
    const c = await createCard(db, { id: owner }, slug, { title: 'Created by the new release', type: 'feature' })
    expect(c.ok).toBe(true)
  })

  it('removing a membership deletes its notifications by cascade and nothing else', async () => {
    const before = (await admin`select 1 from public.notifications`).length
    expect(before).toBeGreaterThan(0)
    await admin`delete from public.project_member_roles where project_id = ${projectId} and member_id in (select id from public.project_members where user_id = ${agent})`
    await admin`delete from public.project_members where project_id = ${projectId} and user_id = ${agent}`
    expect(await admin`select 1 from public.notifications where user_id = ${agent}`).toHaveLength(0)
    expect(await admin`select 1 from public.card_entries where card_id is not null`).not.toHaveLength(0)
  })
})
