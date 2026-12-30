import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { messagesPost } from '@/lib/agent-api/handlers'
import { handleWith } from '@/lib/agent-api/frame'
import { handleMcpWith } from '@/lib/agent-api/mcp/handle'
import { authenticateToken, type AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken } from '@/lib/agent-tokens/data'
import { createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { writeRequest } from './agent-api-support'
import { mcpRequest } from './mcp-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races of the MCP write tools between real connections (task A10-2). These commit, so they run in a throwaway database made for this
// run (tests/db/throwaway.ts); the main local database is never touched. A trigger that sleeps in the audit insert, which comes after
// the checks and before the commit, holds the window the locks must close wide open. The frame is the REST write frame, so what is
// proved here is that the MCP door meets the same locks: one write for one key, whichever doors the calls came in by; the exact rate
// count; and a write that waits at the project lock while a revocation commits is refused. Tokens and keys are throwaway values made
// for the run and never printed, and no assertion puts one in its failure message.

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: DrizzleDb[] = []
let adminDb: DrizzleDb
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`
const logged: string[] = []

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 4 }, open)
  dbs = pools.map((p) => drizzle(p, { schema }))
  adminDb = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'mcp-race-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

beforeEach(() => {
  logged.length = 0
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))
})
afterEach(() => {
  // Whatever a race logged (a trimmed answer, a failure line), it holds no token and no key.
  for (const line of logged) {
    expect(/aoa_[A-Za-z0-9_-]{10,}/.test(line), 'a log line holds a token').toBe(false)
    expect(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(line), 'a log line holds a uuid-shaped key or id').toBe(false)
  }
  vi.restoreAllMocks()
})

type Bot = { slug: string; projectId: string; userId: string; memberId: string; cardNumber: number }

async function botIn(): Promise<Bot> {
  const slug = `m${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const roles = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${r.value.id} and key = 'developer'`
  const added = await addAgent(adminDb, { id: owner }, slug, { displayName: 'Bot', handle: `b${uid()}`, agentKind: 'grok', roleIds: roles.map((x) => x.id) })
  if (!added.ok) throw new Error('could not add agent')
  const [u] = await admin<{ user_id: string }[]>`select user_id from public.project_members where id = ${added.value.memberId}`
  const card = await createCard(adminDb, { id: owner }, slug, { title: 'Card', type: 'feature' })
  if (!card.ok) throw new Error('could not create card')
  return { slug, projectId: r.value.id, userId: u!.user_id, memberId: added.value.memberId, cardNumber: card.value.number }
}

async function tokenOf(bot: Bot): Promise<{ token: string; id: string }> {
  const t = await createAgentToken(adminDb, { id: owner }, bot.slug, bot.memberId, { label: 'race' })
  if (!t.ok) throw new Error(`could not create token: ${t.reason}`)
  return { token: t.value.token.reveal(), id: t.value.tokenId }
}

type Outcome = { status: number; replayed: boolean; isError: boolean; code: string | null; data: Record<string, unknown> | null } | { error: string }

const asDb = (i: number) => dbs[i]! as unknown as AuthDb & Db

/** One MCP `post_message`, through the route's own steps on connection `i`. */
async function mcpComment(i: number, bot: Bot, token: string, key: string, body = 'hello', db: AuthDb & Db = asDb(i)): Promise<Outcome> {
  try {
    const res = await handleMcpWith(db, mcpRequest('tools/call', { name: 'post_message', arguments: { card: bot.cardNumber, body, idempotencyKey: key } }, { token }))
    const text = await res.text()
    if (res.status !== 200) return { status: res.status, replayed: false, isError: true, code: (JSON.parse(text) as { error: { code: string } }).error?.code ?? null, data: null }
    const result = (JSON.parse(text) as { result: { isError?: boolean; content: { text: string }[] } }).result
    const parsed = JSON.parse(result.content[0]!.text) as Record<string, unknown>
    const isError = result.isError === true
    return {
      status: 200,
      replayed: parsed.replayed === true,
      isError,
      code: isError ? ((parsed.error as { code: string }).code ?? null) : null,
      data: parsed,
    }
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string }
    return { error: `ERR:${err.code ?? err.cause?.code ?? err.message}` }
  }
}

/** The same write through REST on connection `i`. */
async function restComment(i: number, bot: Bot, token: string, key: string, body = 'hello'): Promise<Outcome> {
  try {
    const res = await handleWith('post-comment', asDb(i), writeRequest(`/cards/${bot.cardNumber}/messages`, { token, key, body: { body } }), { number: String(bot.cardNumber) }, messagesPost)
    const data = (await res.json()) as Record<string, unknown>
    const isError = res.status >= 400
    return { status: res.status, replayed: res.headers.get('idempotent-replayed') === 'true', isError, code: isError ? ((data.error as { code: string }).code ?? null) : null, data }
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string }
    return { error: `ERR:${err.code ?? err.cause?.code ?? err.message}` }
  }
}

const isOk = (o: Outcome): o is Exclude<Outcome, { error: string }> & { isError: false } => 'status' in o && !o.isError
const codeOf = (o: Outcome) => ('error' in o ? o.error : o.code)

async function slowAudit(action: string, seconds: number) {
  const name = `race_slow_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (new.action = '${action}') execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

const logRows = async (bot: Bot) => admin<{ operation: string; status: number; via: string }[]>`select operation, status, via from public.agent_api_writes where project_id = ${bot.projectId}`
const entryCount = async (bot: Bot) => (await admin`select 1 from public.card_entries where project_id = ${bot.projectId} and kind = 'comment'`).length
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function hold(body: (tx: postgres.TransactionSql) => Promise<void>) {
  const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let ready!: () => void
  const locked = new Promise<void>((resolve) => (ready = resolve))
  const done = holder.begin(async (tx) => {
    await body(tx)
    ready()
    await held
  })
  return { locked, release: async () => (release(), await done, await holder.end()) }
}

describe('two MCP calls with one key at once', () => {
  it('with the same arguments: one write, one log row (via mcp), the same answer twice, exactly one marked replayed (10 rounds)', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.15)
    try {
      for (let round = 0; round < 10; round++) {
        const key = randomUUID()
        const before = await entryCount(bot)
        const [a, b] = await Promise.all([mcpComment(0, bot, token, key), mcpComment(1, bot, token, key)])
        expect(isOk(a) && isOk(b), `round ${round}: both answered without an error`).toBe(true)
        const both = [a, b] as { replayed: boolean; data: Record<string, unknown> }[]
        const { replayed: _a, ...first } = both[0]!.data
        const { replayed: _b, ...second } = both[1]!.data
        expect(JSON.stringify(first)).toBe(JSON.stringify(second))
        expect(both.filter((o) => o.replayed)).toHaveLength(1)
        expect(await entryCount(bot)).toBe(before + 1)
      }
    } finally {
      await drop()
    }
    const rows = await logRows(bot)
    expect(rows).toHaveLength(10)
    expect(rows.every((r) => r.via === 'mcp')).toBe(true)
  }, 60_000)

  it('with different arguments: one write and one idempotency-key-reused, one row', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.15)
    try {
      const key = randomUUID()
      const [a, b] = await Promise.all([mcpComment(0, bot, token, key, 'one'), mcpComment(1, bot, token, key, 'two')])
      expect([codeOf(a), codeOf(b)].map(String).sort()).toEqual(['idempotency-key-reused', 'null'])
      expect(await entryCount(bot)).toBe(1)
    } finally {
      await drop()
    }
    expect(await logRows(bot)).toHaveLength(1)
  })

  it('one through MCP and one through REST with one key: one write, the other a replay, whichever door came first (10 rounds)', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.15)
    try {
      for (let round = 0; round < 10; round++) {
        const key = randomUUID()
        const before = await entryCount(bot)
        const [a, b] = round % 2 === 0 ? await Promise.all([mcpComment(0, bot, token, key), restComment(1, bot, token, key)]) : await Promise.all([restComment(0, bot, token, key), mcpComment(1, bot, token, key)])
        expect(isOk(a) && isOk(b), `round ${round}: both answered without an error`).toBe(true)
        expect([a, b].filter((o) => 'replayed' in o && o.replayed)).toHaveLength(1)
        expect(await entryCount(bot)).toBe(before + 1)
      }
    } finally {
      await drop()
    }
    const rows = await logRows(bot)
    expect(rows).toHaveLength(10)
  }, 60_000)
})

describe('the rate limit under concurrency, with MCP in the mix', () => {
  it('31 concurrent writes, half through MCP and half through REST: exactly 30 succeed and exactly one is rate-limited', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const own = Array.from({ length: 31 }, () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} }))
    const drop = await slowAudit('thread.comment', 0.05)
    try {
      const results = await Promise.all(
        own.map((p, i) => {
          const db = drizzle(p, { schema }) as unknown as AuthDb & Db
          return i % 2 === 0 ? mcpComment(0, bot, token, randomUUID(), `n${i}`, db) : handleWith('post-comment', db, writeRequest(`/cards/${bot.cardNumber}/messages`, { token, key: randomUUID(), body: { body: `n${i}` } }), { number: String(bot.cardNumber) }, messagesPost).then(async (res): Promise<Outcome> => ({ status: res.status, replayed: false, isError: res.status >= 400, code: res.status === 429 ? 'rate-limited' : null, data: null }))
        }),
      )
      expect(results.filter(isOk)).toHaveLength(30)
      expect(results.filter((o) => codeOf(o) === 'rate-limited')).toHaveLength(1)
    } finally {
      await drop()
      for (const p of own) await p.end()
    }
    expect(await entryCount(bot)).toBe(30)
    expect(await logRows(bot)).toHaveLength(30)
  }, 60_000)
})

describe('revocation during an MCP write', () => {
  it('a revocation that commits first (a write waiting at the project lock) turns the write into the unauthorized tool error and writes nothing', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    const h = hold(async (tx) => {
      await tx`select id from public.projects where id = ${bot.projectId} for no key update`
      await tx`select id from public.agent_tokens where id = ${t.id} for no key update`
      await tx`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${owner} where id = ${t.id}`
    })
    await h.locked
    const write = mcpComment(0, bot, t.token, randomUUID())
    await wait(300)
    await h.release()
    const result = await write
    expect(codeOf(result)).toBe('unauthorized')
    expect(await entryCount(bot)).toBe(0)
    expect(await logRows(bot)).toHaveLength(0)
    // And the next call is refused at authentication, before any tool.
    const auth = await authenticateToken(asDb(2), t.token)
    expect(auth.ok).toBe(false)
  })

  it('a disable that commits first turns the write into the unauthorized tool error and writes nothing', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    const h = hold(async (tx) => {
      await tx`select id from public.users where id = ${bot.userId} for no key update`
      await tx`select id from public.projects where id = ${bot.projectId} for no key update`
      await tx`update public.users set disabled_at = now() where id = ${bot.userId}`
    })
    await h.locked
    const write = mcpComment(0, bot, t.token, randomUUID())
    await wait(300)
    await h.release()
    expect(codeOf(await write)).toBe('unauthorized')
    expect(await entryCount(bot)).toBe(0)
    expect(await logRows(bot)).toHaveLength(0)
  })
})
