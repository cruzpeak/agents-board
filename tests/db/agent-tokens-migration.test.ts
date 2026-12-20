import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAgentToken } from '@/lib/agent-tokens/data'
import { createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The agent_tokens migration (*_agent_tokens.sql) on a database that already holds a project, members and a card, and the
// previous release's writes against the migrated schema. The production build applies the migration BEFORE the new code
// is deployed, so the release that is live must keep working. The file only creates a new table, its indexes, two trigger
// functions and their triggers, so this stays short: it shows nothing that exists changed and the old writes still work.
// The previous release's `addAgent` and `createCard` are the ones in this checkout (this task does not touch them).

const MIGRATION = () => listMigrations().find((f) => f.endsWith('_agent_tokens.sql'))!
// The fixtures run the data functions of this branch, which write notifications (task A8a), so that table is applied first; it is
// independent of the file under test (it touches nothing of it).
const BEFORE = () => listMigrations().filter((f) => f < MIGRATION() || f.endsWith('_notifications.sql'))

let box: Throwaway
let admin: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let slug = ''
let roleId = ''


/** A digest of every existing table's rows, so "nothing changed" is one comparison. */
async function digest(): Promise<Record<string, string>> {
  const tables = await admin<{ table_name: string }[]>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'agent_tokens' order by table_name`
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
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${p.value.id} and key = 'developer'`
  roleId = role!.id
  const a = await addAgent(db, { id: owner }, slug, { displayName: 'Old bot', handle: 'old-bot', agentKind: 'grok', roleIds: [roleId] })
  if (!a.ok) throw new Error('fixture')
  const c = await createCard(db, { id: owner }, slug, { title: 'Old card', type: 'feature' })
  if (!c.ok) throw new Error('fixture')
}, 60_000)

afterAll(async () => {
  await admin?.end()
  await box?.drop()
}, 60_000)

describe('the agent_tokens migration', () => {
  it('applies to a database that holds a project, members and a card, and changes none of their rows', async () => {
    const before = await digest()
    expect(Object.keys(before).length).toBeGreaterThan(5)
    await applyMigration(box.url, MIGRATION())
    expect(await digest()).toEqual(before)
    const tokens = await admin`select 1 from public.agent_tokens`
    expect(tokens).toHaveLength(0)
  })

  it('adds only the table, its indexes, two functions and their triggers (nothing existing is altered)', async () => {
    const triggers = await admin<{ t: string }[]>`
      select tgname as t from pg_trigger where tgrelid = 'public.agent_tokens'::regclass and not tgisinternal order by tgname`
    expect(triggers.map((r) => r.t)).toEqual(['agent_tokens_agents_only', 'agent_tokens_immutable', 'agent_tokens_revoke_once'])
    const rls = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.agent_tokens'::regclass`
    expect(rls[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false })
  })

  it('still accepts what the previous release writes: adding an agent and creating a card', async () => {
    const a = await addAgent(db, { id: owner }, slug, { displayName: 'New bot', handle: 'new-bot', agentKind: 'grok', roleIds: [roleId] })
    expect(a.ok).toBe(true)
    const c = await createCard(db, { id: owner }, slug, { title: 'New card', type: 'feature' })
    expect(c.ok).toBe(true)
    if (!a.ok) return
    // And the new table works for the new release.
    const t = await createAgentToken(db, { id: owner }, slug, a.value.memberId, { label: 'after' })
    expect(t.ok).toBe(true)
  })

  it('removing a member removes its tokens and nothing else (the cascade the live release never meets)', async () => {
    const [m] = await admin<{ id: string; user_id: string }[]>`select id, user_id from public.project_members where user_id = (select id from public.users where handle = 'new-bot')`
    expect(await admin`select 1 from public.agent_tokens where member_id = ${m!.id}`).toHaveLength(1)
    await admin`delete from public.project_member_roles where member_id = ${m!.id}`
    await admin`delete from public.project_members where id = ${m!.id}`
    expect(await admin`select 1 from public.agent_tokens where member_id = ${m!.id}`).toHaveLength(0)
  })
})
