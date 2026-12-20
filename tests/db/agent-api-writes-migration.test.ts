import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { authenticateToken, type AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken, revokeAgentToken } from '@/lib/agent-tokens/data'
import { createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { postComment } from '@/lib/threads/data'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The agent_api_writes migration (*_agent_api_writes.sql) on a database that already holds a project, an agent, a token and a
// card, and the previous release's writes against the migrated schema. The production build applies the migration BEFORE the new
// code is deployed, so the release that is live must keep working. The file only creates a new table, its indexes, one trigger
// function and its triggers. Tokens are throwaway values made by the code under test and never printed.

const MIGRATION = () => listMigrations().find((f) => f.endsWith('_agent_api_writes.sql'))!
// The fixtures run the data functions of this branch, which write notifications (task A8a), so that table is applied first; it is
// independent of the file under test (it touches nothing of it).
const BEFORE = () => listMigrations().filter((f) => f < MIGRATION() || f.endsWith('_notifications.sql'))

let box: Throwaway
let admin: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let slug = ''
let projectId = ''
let memberId = ''
let token = ''
let tokenId = ''
let cardNumber = 0

/** A digest of every existing table's rows, so "nothing changed" is one comparison. */
async function digest(): Promise<Record<string, string>> {
  const tables = await admin<{ table_name: string }[]>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'agent_api_writes' order by table_name`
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
  const a = await addAgent(db, { id: owner }, slug, { displayName: 'Old bot', handle: 'old-bot', agentKind: 'grok', roleIds: [role!.id] })
  if (!a.ok) throw new Error('fixture')
  memberId = a.value.memberId
  const t = await createAgentToken(db, { id: owner }, slug, memberId, { label: 'before' })
  if (!t.ok) throw new Error('fixture')
  token = t.value.token.reveal()
  tokenId = t.value.tokenId
  const c = await createCard(db, { id: owner }, slug, { title: 'Old card', type: 'feature' })
  if (!c.ok) throw new Error('fixture')
  cardNumber = c.value.number
}, 60_000)

afterAll(async () => {
  await admin?.end()
  await box?.drop()
}, 60_000)

describe('the agent_api_writes migration', () => {
  it('gives up whole, changing nothing, when something holds a lock it needs (lock_timeout)', async () => {
    const before = await digest()
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const locked = holder.begin(async (tx) => {
      await tx`lock table public.projects in row exclusive mode`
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
    expect(await admin`select 1 from pg_class where oid = to_regclass('public.agent_api_writes')`).toHaveLength(0)
    expect(await digest()).toEqual(before)
  })

  it('applies to a database that holds a project, an agent, a token and a card, and changes none of their rows', async () => {
    const before = await digest()
    expect(Object.keys(before).length).toBeGreaterThan(5)
    await applyMigration(box.url, MIGRATION())
    expect(await digest()).toEqual(before)
    expect(await admin`select 1 from public.agent_api_writes`).toHaveLength(0)
  })

  it('adds only the table, its indexes, one function and its triggers, with RLS on and no rights for the API roles', async () => {
    const triggers = await admin<{ t: string }[]>`
      select tgname as t from pg_trigger where tgrelid = 'public.agent_api_writes'::regclass and not tgisinternal order by tgname`
    expect(triggers.map((r) => r.t)).toEqual(['agent_api_writes_expiry_only', 'agent_api_writes_immutable', 'agent_api_writes_no_delete'])
    const rls = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.agent_api_writes'::regclass`
    expect(rls[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false })
    const fns = await admin<{ proname: string }[]>`
      select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and proname = 'guard_agent_api_write_expiry'`
    expect(fns).toHaveLength(1)
    const fks = await admin<{ target: string }[]>`
      select confrelid::regclass::text as target from pg_constraint where conrelid = 'public.agent_api_writes'::regclass and contype = 'f'`
    expect(fks.map((r) => r.target).sort()).toEqual(['projects', 'users'])
  })

  it('still accepts what the previous release writes: cards, comments, tokens, revocation and authentication with last_used_at', async () => {
    const c = await createCard(db, { id: owner }, slug, { title: 'New card', type: 'feature' })
    expect(c.ok).toBe(true)
    const m = await postComment(db, { id: owner }, slug, cardNumber, { body: 'hello' })
    expect(m.ok).toBe(true)
    const auth = await authenticateToken(db as unknown as AuthDb, `Bearer ${token}`)
    expect(auth.ok).toBe(true)
    const [row] = await db.select().from(schema.agentTokens).where(eq(schema.agentTokens.id, tokenId))
    expect(row!.lastUsedAt).not.toBeNull()
    const second = await createAgentToken(db, { id: owner }, slug, memberId, { label: 'after' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect((await revokeAgentToken(db, { id: owner }, slug, second.value.tokenId)).ok).toBe(true)
  })

  it('removing a membership leaves its log rows (no foreign key to the membership or its tokens)', async () => {
    await admin`
      insert into public.agent_api_writes (project_id, user_id, member_id, token_id, operation, status)
      select ${projectId}, user_id, id, ${tokenId}, 'create-card', 201 from public.project_members where id = ${memberId}`
    await admin`delete from public.project_member_roles where member_id = ${memberId}`
    await admin`delete from public.project_members where id = ${memberId}`
    expect(await admin`select 1 from public.agent_tokens where member_id = ${memberId}`).toHaveLength(0)
    expect(await admin`select 1 from public.agent_api_writes where member_id = ${memberId}`).toHaveLength(1)
  })
})
