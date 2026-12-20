import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The Decisions migration (*_decisions.sql) on a database that already holds a thread, and the PREVIOUS release's statements against
// the migrated schema (both files: *_decisions.sql and *_decision_options_fixed.sql). The previous release writes comments, questions, answers, handoffs and events, closes questions as answered or
// withdrawn, removes the text of entries, and reads named columns; it knows no Decision, no option and no `closed_option_id`. The
// production build applies the migration first, so every one of those statements must still be accepted. The statements below are
// the ones of lib/threads/data.ts, lib/cards/entries.ts and lib/cards/data.ts at the previous release, written as plain SQL.

const MIGRATION = () => listMigrations().find((f) => f.endsWith('_decisions.sql'))!
const FIXED = () => listMigrations().find((f) => f.endsWith('_decision_options_fixed.sql'))!
const BEFORE = () => listMigrations().filter((f) => f < MIGRATION())

let box: Throwaway
let db: postgres.Sql
const ids = {
  user: randomUUID(),
  project: randomUUID(),
  stage: randomUUID(),
  stage2: randomUUID(),
  card: randomUUID(),
  role: randomUUID(),
  change: randomUUID(),
}
let counter = 0

beforeAll(async () => {
  box = await createThrowawayDatabase(BEFORE())
  db = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  const auth = randomUUID()
  await db`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'o@example.test')`
  await db`insert into public.users (id, kind, auth_user_id, display_name, handle, is_owner) values (${ids.user}, 'human', ${auth}, 'Owner', 'mig-owner', true)`
  await db`insert into public.projects (id, slug, name) values (${ids.project}, 'mig', 'Mig')`
  await db`insert into public.project_roles (id, project_id, key, name, kind) values (${ids.role}, ${ids.project}, 'approver', 'Approver', 'reviewer')`
  await db`insert into public.project_stages (id, project_id, key, name) values (${ids.stage}, ${ids.project}, 'backlog', 'Backlog'), (${ids.stage2}, ${ids.project}, 'refining', 'Refining')`
  await db`insert into public.cards (id, project_id, number, title, type, stage_id, created_by_user_id) values (${ids.card}, ${ids.project}, 1, 'c', 'feature', ${ids.stage}, ${ids.user})`
  await db`insert into public.card_stage_changes (id, card_id, project_id, to_stage_id, actor_user_id, kind, note, card_version) values (${ids.change}, ${ids.card}, ${ids.project}, ${ids.stage}, ${ids.user}, 'create', 'summary', 1)`
  // The thread the previous release left: one entry of every kind it writes, in every state it reaches.
  await entry({ kind: 'handoff', body: null, stage_change_id: ids.change })
  await entry({ kind: 'comment', body: 'a comment' })
  await entry({ kind: 'question', body: 'open', addressed_role_id: ids.role, blocking: true })
  const answered = await entry({ kind: 'question', body: 'answered', addressed_role_id: ids.role })
  const answer = await entry({ kind: 'answer', body: 'yes', answers_entry_id: answered })
  await db`update public.card_entries set closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'answered', closed_answer_entry_id = ${answer} where id = ${answered}`
  const withdrawn = await entry({ kind: 'question', body: 'withdrawn', addressed_role_id: ids.role })
  await db`update public.card_entries set closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'withdrawn' where id = ${withdrawn}`
  const removed = await entry({ kind: 'question', body: 'removed', addressed_role_id: ids.role })
  await db`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${ids.user}, closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'withdrawn' where id = ${removed}`
  await entry({ kind: 'event', body: 'why', event_type: 'blocked' })
  await entry({ kind: 'event', body: null, event_type: 'card_changed', card_version: 2 })
  await db`update public.card_entries set removed_at = now(), removed_by_user_id = ${ids.user}, body = null where id = ${(await db<{ id: string }[]>`select id from public.card_entries where kind = 'comment'`)[0]!.id}`
}, 60_000)

afterAll(async () => {
  await db?.end()
  await box?.drop()
}, 60_000)

type Row = Record<string, unknown>
async function entry(row: Row): Promise<string> {
  const values: Row = { project_id: ids.project, card_id: ids.card, number: ++counter, author_user_id: ids.user, ...row }
  const [r] = await db<{ id: string }[]>`insert into public.card_entries ${db(values as never, Object.keys(values) as never)} returning id`
  return r!.id
}

const failure = async (fn: () => Promise<unknown>) => {
  try {
    await fn()
    return undefined
  } catch (e) {
    return { code: (e as { code?: string }).code, message: (e as Error).message }
  }
}

const entries = () => db`select * from public.card_entries order by number`
const withoutNewColumn = (rows: Row[]) => rows.map(({ closed_option_id: _ignored, ...rest }) => rest)

describe('the Decisions migration', () => {
  let before: Row[]
  let others: string

  it('gives up whole, changing nothing, when something holds a lock it needs (lock_timeout)', async () => {
    before = await entries()
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const locked = holder.begin(async (tx) => {
      await tx`select count(*) from public.card_entries`
      await held
    })
    try {
      await new Promise((r) => setTimeout(r, 300))
      const r = await failure(() => applyMigration(box.url, MIGRATION()))
      expect(r?.code).toBe('55P03')
    } finally {
      release()
      await locked
      await holder.end()
    }
    const [t] = await db`select to_regclass('public.card_decision_options') as t`
    expect(t!.t).toBeNull()
    const [c] = await db`select count(*)::int as n from information_schema.columns where table_schema = 'public' and table_name = 'card_entries' and column_name = 'closed_option_id'`
    expect(c!.n).toBe(0)
    expect(await entries()).toEqual(before)
  }, 30_000)

  it('applies on a database that holds a thread, and changes no row', async () => {
    others = JSON.stringify([await db`select * from public.cards`, await db`select * from public.card_stage_changes`, await db`select * from public.audit_log`])
    await applyMigration(box.url, MIGRATION())
    expect(withoutNewColumn(await entries())).toEqual(before)
    expect((await entries()).every((r) => r.closed_option_id === null)).toBe(true)
    expect(JSON.stringify([await db`select * from public.cards`, await db`select * from public.card_stage_changes`, await db`select * from public.audit_log`])).toBe(others)
  })

  it('the second file (options fixed at asking) applies on top, changes no row, and is only a new function body', async () => {
    const snapshot = JSON.stringify([await entries(), await db`select * from public.card_decision_options`])
    expect(FIXED() > MIGRATION()).toBe(true)
    await applyMigration(box.url, FIXED())
    expect(JSON.stringify([await entries(), await db`select * from public.card_decision_options`])).toBe(snapshot)
    const triggers = await db<{ n: string }[]>`select tgname as n from pg_trigger where tgrelid = 'public.card_decision_options'::regclass and not tgisinternal order by tgname`
    expect(triggers.map((r) => r.n)).toEqual(['card_decision_options_no_delete', 'card_decision_options_no_truncate', 'card_decision_options_shape', 'guard_card_decision_option_update'])
  })

  it('cannot be run again by hand: it fails on its first statement, and changes nothing', async () => {
    const r = await failure(() => applyMigration(box.url, MIGRATION()))
    expect(r?.code).toBe('42701')
    expect(withoutNewColumn(await entries())).toEqual(before)
  })

  it('leaves every new constraint, index and trigger by its name, validated', async () => {
    const names = async (q: Promise<{ n: string }[]>) => (await q).map((r) => r.n).sort()
    expect(await names(db`select conname as n from pg_constraint where conrelid = 'public.card_decision_options'::regclass`)).toEqual(
      [
        'card_decision_options_card_fkey',
        'card_decision_options_entry_fkey',
        'card_decision_options_entry_id_id_key',
        'card_decision_options_entry_position_key',
        'card_decision_options_label_check',
        'card_decision_options_pkey',
        'card_decision_options_position_check',
        'card_decision_options_removed_check',
        // A constraint trigger is listed with the constraints.
        'card_decision_options_shape',
        'card_decision_options_trade_off_check',
      ].sort(),
    )
    const onEntries = await names(db`select conname as n from pg_constraint where conrelid = 'public.card_entries'::regclass and not convalidated`)
    expect(onEntries).toEqual([])
    const wanted = [
      'card_entries_body_required_check',
      'card_entries_closed_how_check',
      'card_entries_closed_how_kind_check',
      'card_entries_closed_kind_check',
      'card_entries_closed_option_check',
      'card_entries_closed_option_fkey',
      'card_entries_decision_addressee_check',
      'card_entries_decision_body_check',
      'card_entries_removed_question_check',
    ]
    expect(await names(db`select conname as n from pg_constraint where conrelid = 'public.card_entries'::regclass and conname = any(${wanted})`)).toEqual(wanted)
    expect(await names(db`select indexname as n from pg_indexes where schemaname = 'public' and tablename in ('card_entries', 'card_decision_options') and indexname like any (array['%decision%', '%closed_option%'])`)).toEqual(
      ['card_decision_options_card_entry_idx', 'card_decision_options_card_idx', 'card_decision_options_entry_id_id_key', 'card_decision_options_entry_position_key', 'card_decision_options_one_recommended_idx', 'card_decision_options_pkey', 'card_entries_closed_option_idx', 'card_entries_open_decisions_idx'].sort(),
    )
    expect(await names(db`select tgname as n from pg_trigger where tgrelid in ('public.card_decision_options'::regclass, 'public.card_entries'::regclass) and not tgisinternal`)).toEqual(
      [
        'card_decision_options_no_delete',
        'card_decision_options_no_truncate',
        'card_decision_options_shape',
        'card_entries_decision_shape',
        'card_entries_guard_update',
        'card_entries_no_delete',
        'card_entries_no_truncate',
        'guard_card_decision_option_update',
      ].sort(),
    )
    const [rls] = await db`select relrowsecurity as on from pg_class where oid = 'public.card_decision_options'::regclass`
    expect(rls!.on).toBe(true)
    expect(await db`select 1 from pg_policies where tablename = 'card_decision_options'`).toHaveLength(0)
    const grants = await db`select 1 from information_schema.role_table_grants where table_name = 'card_decision_options' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')`
    expect(grants).toHaveLength(0)
  })

  it('the previous release still works: it writes every kind of entry it wrote, with none of the new columns', async () => {
    const q = await entry({ kind: 'question', body: 'new question', addressed_role_id: ids.role, blocking: true })
    expect(await failure(() => entry({ kind: 'comment', body: 'new comment' }))).toBeUndefined()
    expect(await failure(() => entry({ kind: 'event', body: null, event_type: 'archived' }))).toBeUndefined()
    const change = randomUUID()
    expect(
      await failure(
        () => db`insert into public.card_stage_changes (id, card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, card_version) values (${change}, ${ids.card}, ${ids.project}, ${ids.stage}, ${ids.stage2}, ${ids.user}, 'move', 2)`,
      ),
    ).toBeUndefined()
    expect(await failure(() => entry({ kind: 'handoff', body: null, stage_change_id: change }))).toBeUndefined()
    // An answer, and the question closed as answered with the statement the old code runs (it names no new column).
    const a = await entry({ kind: 'answer', body: 'ok', answers_entry_id: q })
    expect(
      await failure(
        () => db`update public.card_entries set closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'answered', closed_answer_entry_id = ${a} where id = ${q} and closed_at is null`,
      ),
    ).toBeUndefined()
    // Withdrawal, and the removal of text of an open question (closing it in the same statement).
    const w = await entry({ kind: 'question', body: 'w', addressed_role_id: ids.role })
    expect(await failure(() => db`update public.card_entries set closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'withdrawn', closed_answer_entry_id = null where id = ${w} and closed_at is null`)).toBeUndefined()
    const r = await entry({ kind: 'question', body: 'r', addressed_role_id: ids.role })
    expect(
      await failure(
        () => db`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${ids.user}, closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'withdrawn' where id = ${r}`,
      ),
    ).toBeUndefined()
    const c = await entry({ kind: 'comment', body: 'to remove' })
    expect(await failure(() => db`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${ids.user} where id = ${c}`)).toBeUndefined()
    // The counter of the card and the reads by name.
    expect(await failure(() => db`update public.cards set last_entry_number = last_entry_number + 1 where id = ${ids.card}`)).toBeUndefined()
    expect(await db`select id, number, kind, closed_at, closed_how, removed_at from public.card_entries where card_id = ${ids.card} order by number`).not.toHaveLength(0)
    expect(await failure(() => db`select count(closed_at) + count(removed_at) from public.card_entries where card_id = ${ids.card}`)).toBeUndefined()
  })

  it('the old release is still refused what it was always refused', async () => {
    const q = await entry({ kind: 'question', body: 'again', addressed_role_id: ids.role })
    await db`update public.card_entries set closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'withdrawn' where id = ${q}`
    expect(await failure(() => db`update public.card_entries set closed_how = 'answered' where id = ${q}`)).toMatchObject({ code: '23001', message: 'card_entries closing fields are set once' })
    expect(await failure(() => db`update public.card_entries set body = 'rewritten' where id = ${q}`)).toMatchObject({ code: '23001' })
    expect(await failure(() => db`delete from public.card_entries where id = ${q}`)).toMatchObject({ code: '23001' })
    expect(await failure(() => entry({ kind: 'comment', body: null }))).toMatchObject({ code: '23514' })
    // Closing a comment is still refused (only a question or a Decision closes).
    const c = await entry({ kind: 'comment', body: 'x' })
    expect(await failure(() => db`update public.card_entries set closed_at = now(), closed_by_user_id = ${ids.user}, closed_how = 'withdrawn' where id = ${c}`)).toMatchObject({ code: '23514' })
  })
})
