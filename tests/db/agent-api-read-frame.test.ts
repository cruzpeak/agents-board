import { randomUUID } from 'node:crypto'
import { sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The idle limit of a read, as the write-frame timeout tests do with theirs: 300 ms here, so no test sleeps 10 s. Every other value is real.
vi.mock('@/lib/agent-api/read-limits', async (original) => ({
  ...(await original<typeof import('@/lib/agent-api/read-limits')>()),
  READ_IDLE_IN_TRANSACTION_MS: 300,
}))
import { isDbTimeout } from '@/lib/agent-api/calls'
import { handleWith, inReadTransaction, planRead, readOp } from '@/lib/agent-api/frame'
import { cardsGet } from '@/lib/agent-api/handlers'
import { READ_IDLE_IN_TRANSACTION_MS, READ_STATEMENT_TIMEOUT_MS } from '@/lib/agent-api/read-limits'
import { meResponse } from '@/lib/agent-auth/me'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken } from '@/lib/agent-tokens/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { captureLogs, request } from './agent-api-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The frame of the reads (task A8d): a read runs in a READ ONLY transaction whose statement and lock waits are bounded, local to it.
// Real connections, so this runs in a throwaway database made for the run (tests/db/throwaway.ts); nothing is written to the main one.

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

const logs = captureLogs()
let box: Throwaway
let admin: postgres.Sql
let holder: postgres.Sql
let pool: postgres.Sql // ONE connection, so "the next use of the connection" is the same connection
let db: DrizzleDb
let token = ''
let slug = ''

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = (max: number) => postgres(box.url, { prepare: false, max, onnotice: () => {} })
  admin = open(2)
  holder = open(1)
  pool = open(1)
  db = drizzle(pool, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'frame-owner', true) returning id`
  const owner = { id: o!.id }
  slug = `fr${Date.now().toString(36)}`
  const made = await createProject(db, owner, { name: 'Frame', slug, description: '' })
  if (!made.ok) throw new Error('could not create project')
  const roles = await admin<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${made.value.id}`
  const added = await addAgent(db, owner, slug, { displayName: 'Dev', handle: 'frame-dev', agentKind: 'grok', roleIds: [roles.find((r) => r.key === 'developer')!.id] })
  if (!added.ok) throw new Error('could not add the agent')
  const t = await createAgentToken(db, owner, slug, added.value.memberId, { label: 'frame' })
  if (!t.ok) throw new Error('could not create a token')
  token = logs.track(t.value.token.reveal())
}, 60_000)

afterAll(async () => {
  await holder?.end()
  await pool?.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

const show = async (name: string) => (await pool.unsafe(`show ${name}`))[0]![name] as string

describe('inReadTransaction', () => {
  it('bounds a statement and a lock wait by READ_STATEMENT_TIMEOUT_MS, in that transaction only, and the connection keeps neither afterwards', async () => {
    const settings = async () => ({
      statement: await show('statement_timeout'),
      lock: await show('lock_timeout'),
      idle: await show('idle_in_transaction_session_timeout'),
      isolation: await show('default_transaction_isolation'),
    })
    const before = await settings()
    const inside = await inReadTransaction(db as unknown as Db, async (tx) => {
      const rows = await tx.execute<{ s: string; l: string; i: string; iso: string; ro: string }>(
        dsql`select current_setting('statement_timeout') s, current_setting('lock_timeout') l, current_setting('idle_in_transaction_session_timeout') i, current_setting('transaction_isolation') iso, current_setting('transaction_read_only') ro`,
      )
      return rows[0]!
    })
    expect(inside).toEqual({
      s: `${READ_STATEMENT_TIMEOUT_MS / 1000}s`,
      l: `${READ_STATEMENT_TIMEOUT_MS / 1000}s`,
      i: `${READ_IDLE_IN_TRANSACTION_MS}ms`, // the file mocks it to 300 ms; Postgres shows it as given
      iso: 'repeatable read',
      ro: 'on',
    })
    // The same connection, next use: the settings did not stay.
    expect(await settings()).toEqual(before)
    expect(await show('transaction_isolation')).toBe('read committed')
    // Nor after a read that failed (here a runaway statement, cancelled by the database).
    await expect(inReadTransaction(db as unknown as Db, (tx) => tx.execute(dsql`select pg_sleep(${READ_STATEMENT_TIMEOUT_MS / 1000 + 5})`))).rejects.toMatchObject({ cause: { code: '57014' } })
    expect(await settings()).toEqual(before)
    // And the connection works: no transaction is left open.
    expect((await pool`select 1 as one`)[0]!.one).toBe(1)
    expect((await pool`select txid_current_if_assigned() as id`)[0]!.id).toBeNull()
  }, 30_000)

  it('is READ ONLY: the database itself refuses a write, whatever the code does', async () => {
    const attempt = inReadTransaction(db as unknown as Db, (tx) => tx.execute(dsql`insert into public.audit_log (actor_user_id, action, target_type) select id, 'x', 'x' from public.users limit 1`))
    await expect(attempt).rejects.toMatchObject({ cause: { code: '25006' } })
    expect((await admin`select count(*)::int as n from public.audit_log where action = 'x'`)[0]!.n).toBe(0)
  })

  it('writes nothing and commits nothing: what a read returns is what it read', async () => {
    const [{ n: before }] = (await admin`select count(*)::int as n from public.cards`) as unknown as [{ n: number }]
    const out = await inReadTransaction(db as unknown as Db, async (tx) => (await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.cards`))[0]!.n)
    expect(out).toBe(before)
  })

  it('gives up on a lock wait after READ_STATEMENT_TIMEOUT_MS (a migration holding the table), as a lock timeout', async () => {
    let held!: () => void
    let release!: () => void
    const isHeld = new Promise<void>((r) => (held = r))
    const mayRelease = new Promise<void>((r) => (release = r))
    const locker = holder.begin(async (t) => {
      await t`lock table public.cards in access exclusive mode`
      held()
      await mayRelease
    })
    try {
      await isHeld
      const started = Date.now()
      // The lock wait and the statement run out together (the same 3 s): the database says whichever it noticed first, and both are
      // a timeout the frame answers as 503.
      const error = await inReadTransaction(db as unknown as Db, (tx) => tx.execute(dsql`select count(*) from public.cards`)).then(
        () => null,
        (e: unknown) => e as { cause?: { code?: string } },
      )
      expect(['55P03', '57014']).toContain(error?.cause?.code)
      expect(isDbTimeout(error)).toBe(true)
      const took = Date.now() - started
      expect(took).toBeGreaterThan(READ_STATEMENT_TIMEOUT_MS - 500)
      expect(took).toBeLessThan(READ_STATEMENT_TIMEOUT_MS + 2_500)
    } finally {
      release()
      await locker
    }
    expect((await pool`select count(*)::int as n from public.cards`)[0]!.n).toBeGreaterThanOrEqual(0)
  }, 30_000)
})

describe('a read through the frame', () => {
  const slow = readOp<Record<string, never>>(() => planRead(async (tx) => {
    await tx.execute(dsql`select pg_sleep(${READ_STATEMENT_TIMEOUT_MS / 1000 + 5})`)
    return Response.json({ never: true })
  }))

  it('that runs over the bound answers 503 unavailable, logs the name and code only, and leaves the connection as it was', async () => {
    const before = await show('statement_timeout')
    const started = Date.now()
    const res = await handleWith('list-cards', db as unknown as AuthDb & Db, request('/cards', { token }), {}, slow)
    const took = Date.now() - started
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('unavailable')
    expect(took).toBeGreaterThan(READ_STATEMENT_TIMEOUT_MS - 500)
    expect(took).toBeLessThan(READ_STATEMENT_TIMEOUT_MS + 2_500)
    // One line, the operation, the error's name and its code: not the database's message, not the query.
    const lines = logs.logged.filter((l) => l.startsWith('agent api list-cards failed'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^agent api list-cards failed: name=\w+ code=57014$/)
    expect(JSON.stringify(logs.logged)).not.toContain('pg_sleep')
    expect(JSON.stringify(logs.logged)).not.toContain('canceling statement')
    expect(await show('statement_timeout')).toBe(before)
    // The very next request on the same connection is served.
    const next = await handleWith('list-cards', db as unknown as AuthDb & Db, request('/cards', { token }), {}, cardsGet)
    expect(next.status).toBe(200)
  }, 30_000)

  it.each([
    ['between two statements', true],
    ['after the last statement (only the ROLLBACK is left)', false],
  ])('a read the database closes for sitting idle %s answers 503 unavailable, logs the name and code only, and the next request is served', async (_when, between) => {
    const idle = readOp<Record<string, never>>(() =>
      planRead(async (tx) => {
        await tx.execute(dsql`select 1`)
        await new Promise((r) => setTimeout(r, 900)) // past the 300 ms idle limit
        if (between) await tx.execute(dsql`select 2`)
        return Response.json({ never: true })
      }),
    )
    logs.logged.length = 0
    const res = await handleWith('list-cards', db as unknown as AuthDb & Db, request('/cards', { token }), {}, idle)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unavailable')
    const lines = logs.logged.filter((l) => l.startsWith('agent api list-cards failed'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^agent api list-cards failed: name=\w+ code=(25P03|CONNECTION_CLOSED|CONNECTION_ENDED)$/)
    expect(JSON.stringify(logs.logged)).not.toContain('idle-in-transaction')
    expect(JSON.stringify(logs.logged)).not.toContain('terminating connection')
    // The next request on the same pool is served, with the default settings.
    const next = await handleWith('list-cards', db as unknown as AuthDb & Db, request('/cards', { token }), {}, cardsGet)
    expect(next.status).toBe(200)
    expect(await show('idle_in_transaction_session_timeout')).toBe('0')
    expect(await show('statement_timeout')).toBe('0')
  }, 30_000)

  it('GET /me that runs over the bound answers 503 and logs the name and code only, like every other read', async () => {
    const secret = 'LEAKY-DATABASE-MESSAGE-0123456789'
    const timedOut = Object.assign(new Error(secret), { code: '57014' })
    // `me`'s own read, with a database whose every select is cancelled by the timeout.
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'select') {
          return () => {
            throw timedOut
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const me = readOp<Record<string, never>>((agent, req) => planRead(() => meResponse(failing as unknown as Db, agent, req.headers.get('authorization'))))
    logs.logged.length = 0
    const res = await handleWith('me', db as unknown as AuthDb & Db, request('/me', { token }), {}, me)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unavailable')
    // The read frame logs it (`agent api me failed`), and `meResponse` no longer does (`agent me failed`).
    const lines = logs.logged.filter((l) => l.startsWith('agent api me failed'))
    expect(lines).toEqual(['agent api me failed: name=Error code=57014'])
    expect(logs.logged.filter((l) => l.startsWith('agent me failed'))).toEqual([])
    expect(JSON.stringify(logs.logged)).not.toContain(secret)
  })

  it('refuses a bad query before it opens a transaction: no statement runs for it', async () => {
    const seen: string[] = []
    const spy = drizzle(pool, { schema, logger: { logQuery: (q: string) => void seen.push(q) } })
    // Authentication runs on the handle, so it logs its own statements; a refused query adds none after that.
    const ok = await handleWith('list-cards', spy as unknown as AuthDb & Db, request('/cards?limit=0', { token }), {}, cardsGet)
    expect(ok.status).toBe(400)
    expect(seen.some((q) => /begin|set_config|"cards"/i.test(q))).toBe(false)
    const good = await handleWith('list-cards', spy as unknown as AuthDb & Db, request('/cards?limit=1', { token }), {}, cardsGet)
    expect(good.status).toBe(200)
    expect(seen.some((q) => /set_config/i.test(q))).toBe(true)
  })
})
