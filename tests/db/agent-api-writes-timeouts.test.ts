import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cardsPost } from '@/lib/agent-api/handlers'
import { handleWith } from '@/lib/agent-api/frame'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken } from '@/lib/agent-tokens/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { writeRequest } from './agent-api-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The timeouts of the write transaction (a lock wait, a statement), with short values instead of the real 5 s and 10 s: the limits
// module is replaced for this file only (the frame reads its constants from `./limits`). The real values are in
// lib/agent-api/limits.ts and unit tested to be the ones the frame sets. Runs in a throwaway database. Tokens and keys are
// throwaway values and never printed.

vi.mock('@/lib/agent-api/limits', async (original) => ({
  ...(await original<typeof import('@/lib/agent-api/limits')>()),
  WRITE_LOCK_TIMEOUT_MS: 600,
  WRITE_STATEMENT_TIMEOUT_MS: 1_500,
}))

let box: Throwaway
let admin: postgres.Sql
let pool: postgres.Sql
let db: ReturnType<typeof drizzle<typeof schema>>
let adminDb: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`
const logged: string[] = []

beforeAll(async () => {
  box = await createThrowawayDatabase()
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pool = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  db = drizzle(pool, { schema })
  adminDb = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'timeout-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  await pool?.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

beforeEach(() => {
  logged.length = 0
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

async function botIn() {
  const slug = `t${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Timeouts', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${r.value.id} and key = 'developer'`
  const added = await addAgent(adminDb, { id: owner }, slug, { displayName: 'Bot', handle: `b${uid()}`, agentKind: 'grok', roleIds: [role!.id] })
  if (!added.ok) throw new Error('could not add agent')
  const t = await createAgentToken(adminDb, { id: owner }, slug, added.value.memberId, { label: 'timeouts' })
  if (!t.ok) throw new Error('could not create token')
  return { projectId: r.value.id, token: t.value.token.reveal() }
}

const create = (token: string, key: string, title: string) =>
  handleWith('create-card', db as unknown as AuthDb & Db, writeRequest('/cards', { token, key, body: { title, type: 'bug' } }), {}, cardsPost)

const counts = async (projectId: string) => ({
  cards: (await admin`select 1 from public.cards where project_id = ${projectId}`).length,
  audits: (await admin`select 1 from public.audit_log where project_id = ${projectId}`).length,
  log: (await admin`select 1 from public.agent_api_writes where project_id = ${projectId}`).length,
})

describe('the timeouts of the write transaction', () => {
  it('a lock wait that runs out answers 503 unavailable, writes and stores nothing, and the same key is then a first use', async () => {
    const bot = await botIn()
    const key = randomUUID()
    const title = `PRIVATE-${randomUUID()}`
    const before = await counts(bot.projectId)

    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let ready!: () => void
    const locked = new Promise<void>((resolve) => (ready = resolve))
    const done = holder.begin(async (tx) => {
      await tx`select id from public.projects where id = ${bot.projectId} for no key update`
      ready()
      await held
    })
    try {
      await locked
      const started = Date.now()
      const res = await create(bot.token, key, title)
      const waited = Date.now() - started
      expect(res.status).toBe(503)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unavailable')
      expect(waited).toBeGreaterThanOrEqual(500) // it did wait for the lock
      expect(waited).toBeLessThan(4_000) // and gave up at the (short) lock timeout
    } finally {
      release()
      await done
      await holder.end()
    }
    expect(await counts(bot.projectId)).toEqual(before)
    for (const line of logged) for (const secret of [key, title, bot.token.slice(4)]) expect(line).not.toContain(secret)

    const again = await create(bot.token, key, title)
    expect(again.status).toBe(201)
    expect(again.headers.get('idempotent-replayed')).toBeNull()
    expect((await counts(bot.projectId)).cards).toBe(before.cards + 1)
    expect((await counts(bot.projectId)).log).toBe(1)
  })

  it('a statement that runs out answers 503 unavailable, writes and stores nothing, and the same key is then a first use', async () => {
    const bot = await botIn()
    const key = randomUUID()
    const before = await counts(bot.projectId)
    const name = `timeout_slow_${uid()}`
    // The audit insert of the card sleeps longer than the (short) statement timeout.
    await admin.unsafe(`
      create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(2.5); return new; end $$;
      create trigger ${name} before insert on public.audit_log for each row when (new.action = 'card.create') execute function public.${name}();`)
    try {
      const res = await create(bot.token, key, 'slow')
      expect(res.status).toBe(503)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unavailable')
    } finally {
      await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
    }
    expect(await counts(bot.projectId)).toEqual(before)
    const again = await create(bot.token, key, 'slow')
    expect(again.status).toBe(201)
    expect((await counts(bot.projectId)).cards).toBe(before.cards + 1)
  }, 30_000)

  it('sets the three timeouts local to the transaction (and not on the connection afterwards)', async () => {
    const bot = await botIn()
    const probe = `timeout_probe_${uid()}`
    // A trigger that records what the session settings are while the card is written.
    await admin.unsafe(`
      create table public.${probe} (lock_timeout text, statement_timeout text, idle text);
      create function public.${probe}() returns trigger language plpgsql as $$ begin
        insert into public.${probe} values (current_setting('lock_timeout'), current_setting('statement_timeout'), current_setting('idle_in_transaction_session_timeout')); return new; end $$;
      create trigger ${probe} before insert on public.audit_log for each row when (new.action = 'card.create') execute function public.${probe}();`)
    try {
      expect((await create(bot.token, randomUUID(), 'probe')).status).toBe(201)
      const rows = await admin.unsafe(`select * from public.${probe}`)
      expect(rows).toHaveLength(1)
      // The mocked values of this file: 600 ms and 1.5 s, and the real 15 s.
      expect(rows[0]).toEqual({ lock_timeout: '600ms', statement_timeout: '1500ms', idle: '15s' })
      const [after] = await pool`select current_setting('lock_timeout') as l, current_setting('statement_timeout') as s, current_setting('idle_in_transaction_session_timeout') as i`
      expect(after).toEqual({ l: '0', s: '0', i: '0' })
    } finally {
      await admin.unsafe(`drop trigger ${probe} on public.audit_log; drop function public.${probe}(); drop table public.${probe};`)
    }
  })
})
