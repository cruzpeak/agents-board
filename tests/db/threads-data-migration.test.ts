import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The thread data migration (*_thread_data.sql) on a database that already holds rows, and the previous release's
// statements against it. It only replaces the trigger of card_stage_changes, so a release that never updates or deletes
// that table (the previous one only inserts) cannot tell the difference.

const DATA = () => listMigrations().find((f) => f.endsWith('_thread_data.sql'))!
const BEFORE = () => listMigrations().filter((f) => f < DATA())

let box: Throwaway
let db: postgres.Sql
const ids = { user: randomUUID(), project: randomUUID(), stage: randomUUID(), stage2: randomUUID(), card: randomUUID(), change: randomUUID() }

beforeAll(async () => {
  box = await createThrowawayDatabase(BEFORE())
  db = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  const auth = randomUUID()
  await db`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'o@example.test')`
  await db`insert into public.users (id, kind, auth_user_id, display_name, handle, is_owner) values (${ids.user}, 'human', ${auth}, 'Owner', 'mig-owner', true)`
  await db`insert into public.projects (id, slug, name) values (${ids.project}, 'mig', 'Mig')`
  await db`insert into public.project_stages (id, project_id, key, name) values (${ids.stage}, ${ids.project}, 'backlog', 'Backlog'), (${ids.stage2}, ${ids.project}, 'refining', 'Refining')`
  await db`insert into public.cards (id, project_id, number, title, type, stage_id, created_by_user_id) values (${ids.card}, ${ids.project}, 1, 'c', 'feature', ${ids.stage}, ${ids.user})`
  await db`insert into public.card_stage_changes (id, card_id, project_id, to_stage_id, actor_user_id, kind, note, card_version, verified)
           values (${ids.change}, ${ids.card}, ${ids.project}, ${ids.stage}, ${ids.user}, 'create', 'summary', 1, 'checked')`
}, 60_000)

afterAll(async () => {
  await db?.end()
  await box?.drop()
}, 60_000)

const code = async (fn: () => Promise<unknown>) => {
  try {
    await fn()
    return undefined
  } catch (e) {
    return { code: (e as { code?: string }).code, message: (e as Error).message }
  }
}

describe('the thread data migration', () => {
  it('before it: any update of a stage change is refused as append-only', async () => {
    expect(await code(() => db`update public.card_stage_changes set note = null where id = ${ids.change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes is append-only' })
  })

  it('applies on a database that holds stage changes, and keeps every row as it was', async () => {
    const before = JSON.stringify(await db`select * from public.card_stage_changes order by id`)
    await applyMigration(box.url, DATA())
    expect(JSON.stringify(await db`select * from public.card_stage_changes order by id`)).toBe(before)
  })

  it('after it: the five texts can be cleared, nothing else can change, and a delete is refused as before', async () => {
    expect(await code(() => db`update public.card_stage_changes set kind = 'move' where id = ${ids.change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes.kind cannot be changed' })
    expect(await code(() => db`update public.card_stage_changes set verified = 'rewritten' where id = ${ids.change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes.verified can only be cleared' })
    expect(await code(() => db`update public.card_stage_changes set note = null, verified = null where id = ${ids.change}`)).toBeUndefined()
    expect(await code(() => db`delete from public.card_stage_changes where id = ${ids.change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes is append-only' })
    const [row] = await db`select note, verified, kind from public.card_stage_changes where id = ${ids.change}`
    expect(row).toEqual({ note: null, verified: null, kind: 'create' })
  })

  it('after it: filling a null text is refused, and a role column cannot be changed or cleared', async () => {
    // `verified` was cleared by the test above, so it is null now.
    expect(await code(() => db`update public.card_stage_changes set verified = 'back again' where id = ${ids.change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes.verified can only be cleared' })
    const role = randomUUID()
    const change = randomUUID()
    await db`insert into public.project_roles (id, project_id, key, name, kind) values (${role}, ${ids.project}, 'mig-role', 'Mig role', 'participant')`
    await db`insert into public.card_stage_changes (id, card_id, project_id, to_stage_id, actor_user_id, kind, card_version, from_role_id, to_role_id)
             values (${change}, ${ids.card}, ${ids.project}, ${ids.stage}, ${ids.user}, 'create', 1, ${role}, ${role})`
    expect(await code(() => db`update public.card_stage_changes set from_role_id = null where id = ${change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes.from_role_id cannot be changed' })
    expect(await code(() => db`update public.card_stage_changes set to_role_id = null where id = ${change}`)).toMatchObject({ code: '23001', message: 'card_stage_changes.to_role_id cannot be changed' })
    const [row] = await db`select from_role_id, to_role_id from public.card_stage_changes where id = ${change}`
    expect(row).toEqual({ from_role_id: role, to_role_id: role })
  })

  it('the previous release still works: it only inserts stage changes, with none of the new columns', async () => {
    const id = randomUUID()
    expect(
      await code(
        () => db`insert into public.card_stage_changes (id, card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, card_version)
                 values (${id}, ${ids.card}, ${ids.project}, ${ids.stage}, ${ids.stage2}, ${ids.user}, 'move', 2)`,
      ),
    ).toBeUndefined()
    // And the statements it runs on cards (a bump with a stage change) are untouched by it.
    expect(await code(() => db`update public.cards set version = version + 1, stage_id = ${ids.stage2} where id = ${ids.card}`)).toBeUndefined()
  })

  it('leaves exactly the intended triggers on the table, and the old name is gone', async () => {
    const rows = await db<{ tgname: string }[]>`select tgname from pg_trigger where tgrelid = 'public.card_stage_changes'::regclass and not tgisinternal order by tgname`
    expect(rows.map((r) => r.tgname)).toEqual(['card_stage_changes_guard_update', 'card_stage_changes_no_delete', 'card_stage_changes_no_truncate'])
  })
})
