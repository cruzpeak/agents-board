import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerPost, cardPatch, cardsPost, decisionsPost, messagesPost, questionWithdrawPost, questionsPost } from '@/lib/agent-api/handlers'
import { handleWith, type Op } from '@/lib/agent-api/frame'
import type { WriteOperation } from '@/lib/agent-api/write-frame'
import { authenticateToken, type AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken, revokeAgentToken } from '@/lib/agent-tokens/data'
import { createCard, editCard, moveCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent, disableUser, enableUser, setMemberRoles } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { answerQuestion, askQuestion } from '@/lib/threads/data'
import { writeRequest } from './agent-api-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races of the agent API's writes between real connections. These commit, so they run in a throwaway database made for this run
// (tests/db/throwaway.ts); the main local database is never touched. A trigger that sleeps in the audit insert, which comes
// after the checks and before the commit, holds the window the locks must close wide open. Tokens and keys are throwaway
// values made for the run and never printed.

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
  pools = Array.from({ length: 8 }, open)
  dbs = pools.map((p) => drizzle(p, { schema }))
  adminDb = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'race-owner', true) returning id`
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
afterEach(() => vi.restoreAllMocks())

type Bot = { slug: string; projectId: string; userId: string; memberId: string; cardNumber: number }

/** A project with an agent holding Developer (and Approver when asked), one card, and the owner. */
async function botIn(opts: { approver?: boolean } = {}): Promise<Bot> {
  const slug = `r${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const keys = opts.approver ? ['developer', 'approver'] : ['developer']
  const roles = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${r.value.id} and key = any(${keys})`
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

const commentVia = (i: number, bot: Bot, token: string, key: string, body = 'hello') =>
  handleWith('post-comment', dbs[i]! as unknown as AuthDb & Db, writeRequest(`/cards/${bot.cardNumber}/messages`, { token, key, body: { body } }), { number: String(bot.cardNumber) }, messagesPost)
const createVia = (i: number, token: string, key: string, title = 'T') =>
  handleWith('create-card', dbs[i]! as unknown as AuthDb & Db, writeRequest('/cards', { token, key, body: { title, type: 'bug' } }), {}, cardsPost)

type Outcome = { status: number; replayed: boolean; text: string } | { error: string }
async function outcome(p: Promise<Response>): Promise<Outcome> {
  try {
    const res = await p
    return { status: res.status, replayed: res.headers.get('idempotent-replayed') === 'true', text: await res.text() }
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string }
    return { error: `ERR:${err.code ?? err.cause?.code ?? err.message}` }
  }
}
const statusOf = (o: Outcome) => ('status' in o ? o.status : o.error)

async function slowAudit(action: string, seconds: number) {
  const name = `race_slow_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (new.action = '${action}') execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

const logRows = async (bot: Bot) => admin<{ operation: string; status: number }[]>`select operation, status from public.agent_api_writes where project_id = ${bot.projectId}`
const entryCount = async (bot: Bot) => (await admin`select 1 from public.card_entries where project_id = ${bot.projectId} and kind = 'comment'`).length
const cardCount = async (bot: Bot) => (await admin`select 1 from public.cards where project_id = ${bot.projectId}`).length
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Holds a transaction open on its own connection until `release()`; `body` takes the locks. */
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

// What this block proves, and what it does not. Two calls with one key at once end as one write and one replay (or one write and a
// 422), which is what a caller needs. It does NOT by itself prove that the project lock is what serializes them: the unique index
// `agent_api_writes_member_key_key` and the one retry on a key race (`isKeyRace`) would give the same outcome if the lock were
// missing. The lock is pinned by the guard-removal runs and by the lock-order tests below (the revocation, the disable and the
// 20-round mix), not by this block.
describe('two calls with one key at once', () => {
  it('with the same body: one write, one log row, the same answer twice, exactly one marked as a replay (10 rounds)', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.15)
    try {
      for (let round = 0; round < 10; round++) {
        const key = randomUUID()
        const before = await entryCount(bot)
        const [a, b] = await Promise.all([outcome(commentVia(0, bot, token, key)), outcome(commentVia(1, bot, token, key))])
        expect([statusOf(a), statusOf(b)]).toEqual([201, 201])
        const both = [a, b] as { replayed: boolean; text: string }[]
        expect(both[0]!.text).toBe(both[1]!.text)
        expect(both.filter((o) => o.replayed)).toHaveLength(1)
        expect(await entryCount(bot)).toBe(before + 1)
      }
    } finally {
      await drop()
    }
    expect((await logRows(bot)).length).toBe(10)
  })

  it('with different bodies: one 201 and one 422 idempotency-key-reused, one row', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.15)
    try {
      const key = randomUUID()
      const [a, b] = await Promise.all([outcome(commentVia(0, bot, token, key, 'one')), outcome(commentVia(1, bot, token, key, 'two'))])
      expect([statusOf(a), statusOf(b)].sort()).toEqual([201, 422])
      expect(await entryCount(bot)).toBe(1)
    } finally {
      await drop()
    }
    expect(await logRows(bot)).toHaveLength(1)
  })
})

describe('the rate limit under concurrency', () => {
  it('31 concurrent writes with 31 keys: exactly 30 are 201 and exactly one is 429', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    // One connection per call, and a write that takes a moment (the sleeping audit trigger), so all 31 calls pass the unlocked
    // pre-check (nothing is committed yet) and meet at the project lock: only the exact count inside the transaction can stop the 31st.
    const own = Array.from({ length: 31 }, () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} }))
    const drop = await slowAudit('thread.comment', 0.05)
    try {
      const results = await Promise.all(
        own.map((p, i) =>
          outcome(
            handleWith('post-comment', drizzle(p, { schema }) as unknown as AuthDb & Db, writeRequest(`/cards/${bot.cardNumber}/messages`, { token, key: randomUUID(), body: { body: `n${i}` } }), { number: String(bot.cardNumber) }, messagesPost),
          ),
        ),
      )
      const statuses = results.map(statusOf)
      expect(statuses.filter((s) => s === 201)).toHaveLength(30)
      expect(statuses.filter((s) => s === 429)).toHaveLength(1)
    } finally {
      await drop()
      for (const p of own) await p.end()
    }
    expect(await entryCount(bot)).toBe(30)
    expect(await logRows(bot)).toHaveLength(30)
  }, 60_000)
})

describe('revocation and disable during a write', () => {
  it('a revocation that starts while a write holds its locks waits for the write; the next write is 401', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.6)
    try {
      const write = outcome(commentVia(0, bot, t.token, randomUUID()))
      await wait(250)
      const revoke = revokeAgentToken(dbs[1]!, { id: owner }, bot.slug, t.id)
      expect(statusOf(await write)).toBe(201)
      expect((await revoke).ok).toBe(true)
    } finally {
      await drop()
    }
    expect(statusOf(await outcome(commentVia(0, bot, t.token, randomUUID())))).toBe(401)
    expect(await entryCount(bot)).toBe(1)
  })

  it('a revocation that commits first (a write waiting at the project lock) turns the write into a 401 and writes nothing', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    const h = hold(async (tx) => {
      await tx`select id from public.projects where id = ${bot.projectId} for no key update`
      await tx`select id from public.agent_tokens where id = ${t.id} for no key update`
      await tx`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${owner} where id = ${t.id}`
    })
    await h.locked
    const write = outcome(commentVia(0, bot, t.token, randomUUID()))
    await wait(300)
    await h.release()
    expect(statusOf(await write)).toBe(401)
    expect(await entryCount(bot)).toBe(0)
    expect(await logRows(bot)).toHaveLength(0)
  })

  it('a revocation that holds the project and then wants the token never deadlocks with a write that arrives in between', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    try {
      const revoke = holder.begin(async (tx) => {
        await tx`select id from public.projects where id = ${bot.projectId} for no key update`
        await wait(500) // the write arrives and meets the project lock
        await tx`select id from public.agent_tokens where id = ${t.id} for no key update`
        await tx`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${owner} where id = ${t.id}`
      })
      await wait(150)
      const write = outcome(commentVia(0, bot, t.token, randomUUID()))
      const [r, w] = await Promise.allSettled([revoke, write])
      expect(r.status).toBe('fulfilled')
      expect(w.status === 'fulfilled' && statusOf(w.value)).toBe(401)
    } finally {
      await holder.end()
    }
    expect(await entryCount(bot)).toBe(0)
  })

  it('a token that expires while the write waits on the project lock is refused 401 and writes nothing', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    // Valid for another second: authentication and the start of the write transaction both see it as valid.
    // expires_at is immutable by trigger (nothing sets it yet), so the triggers are off for this one transaction (test only).
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`
      await tx`update public.agent_tokens set expires_at = clock_timestamp() + interval '1 second' where id = ${t.id}`
    })
    const h = hold(async (tx) => {
      await tx`select id from public.projects where id = ${bot.projectId} for no key update`
    })
    await h.locked
    const write = outcome(commentVia(0, bot, t.token, randomUUID()))
    await wait(1500) // the write is now waiting at the project lock, and the token has expired
    await h.release()
    expect(statusOf(await write)).toBe(401)
    expect(await entryCount(bot)).toBe(0)
    expect(await logRows(bot)).toHaveLength(0)
  })

  it('a disable that starts while a write holds its locks waits for the write', async () => {
    const bot = await botIn({ approver: true })
    const t = await tokenOf(bot)
    const drop = await slowAudit('thread.comment', 0.6)
    try {
      const write = outcome(commentVia(0, bot, t.token, randomUUID()))
      await wait(250)
      const disable = disableUser(dbs[1]!, { id: owner }, bot.userId)
      expect(statusOf(await write)).toBe(201)
      expect((await disable).ok).toBe(true)
    } finally {
      await drop()
    }
    expect(statusOf(await outcome(commentVia(0, bot, t.token, randomUUID())))).toBe(401)
    expect(await entryCount(bot)).toBe(1)
    // Decision 56: the disable revoked every token of the agent, so enabling it again brings nothing back.
    const unrevoked = await admin<{ n: number }[]>`
      select count(*)::int as n from public.agent_tokens where member_id = ${bot.memberId} and revoked_at is null`
    expect(unrevoked[0]!.n).toBe(0)
    expect((await enableUser(dbs[1]!, { id: owner }, bot.userId)).ok).toBe(true)
    expect(statusOf(await outcome(commentVia(0, bot, t.token, randomUUID())))).toBe(401)
    expect(await entryCount(bot)).toBe(1)
  })

  it('a disable that commits first (the user row held, the project not) turns the write into a 401 and writes nothing', async () => {
    const bot = await botIn()
    const t = await tokenOf(bot)
    const h = hold(async (tx) => {
      await tx`select id from public.users where id = ${bot.userId} for no key update`
      await tx`update public.users set disabled_at = now() where id = ${bot.userId}`
    })
    await h.locked
    const write = outcome(commentVia(0, bot, t.token, randomUUID()))
    await wait(300)
    await h.release()
    expect(statusOf(await write)).toBe(401)
    expect(await entryCount(bot)).toBe(0)
    expect(await logRows(bot)).toHaveLength(0)
  })
})

describe('no deadlock', () => {
  it('20 rounds of four writes, a revocation, a disable and enable, an owner createCard and an authentication, all at once', async () => {
    const bot = await botIn({ approver: true })
    const drop = await slowAudit('thread.comment', 0.05)
    let longestAuthWait = 0
    try {
      for (let round = 0; round < 20; round++) {
        const a = await tokenOf(bot)
        const b = await tokenOf(bot)
        await admin`update public.agent_tokens set last_used_at = null where id = ${a.id}`
        const timedAuth = async () => {
          const started = Date.now()
          const r = await authenticateToken(dbs[7]! as unknown as AuthDb, `Bearer ${a.token}`)
          longestAuthWait = Math.max(longestAuthWait, Date.now() - started)
          return r.ok ? 'ok' : 'unauthorized'
        }
        const settled = await Promise.allSettled([
          outcome(commentVia(0, bot, a.token, randomUUID())),
          outcome(commentVia(1, bot, a.token, randomUUID())),
          outcome(createVia(2, a.token, randomUUID())),
          outcome(commentVia(3, bot, a.token, randomUUID())),
          revokeAgentToken(dbs[4]!, { id: owner }, bot.slug, b.id),
          (async () => {
            const d = await disableUser(dbs[5]!, { id: owner }, bot.userId)
            const e = await enableUser(dbs[5]!, { id: owner }, bot.userId)
            return [d.ok ? 'ok' : d.reason, e.ok ? 'ok' : e.reason]
          })(),
          // The owner's browser write, then the revocation of the very token the writes use (a write holding the token and wanting the
          // project would deadlock with it if the project were locked after the token).
          (async () => {
            const made = await createCard(dbs[6]!, { id: owner }, bot.slug, { title: `browser ${round}`, type: 'feature' })
            const gone = await revokeAgentToken(dbs[6]!, { id: owner }, bot.slug, a.id)
            return [made.ok ? 'ok' : made.reason, gone.ok ? 'ok' : gone.reason]
          })(),
          timedAuth(),
        ])
        const values = settled.map((s) => (s.status === 'fulfilled' ? s.value : `REJECTED:${String((s.reason as { code?: string }).code ?? (s.reason as { cause?: { code?: string } }).cause?.code ?? (s.reason as Error).message)}`))
        for (const v of values) expect(JSON.stringify(v), `round ${round}`).not.toMatch(/40P01|REJECTED|ERR:/)
        for (const w of [values[0], values[1], values[2], values[3]] as Outcome[]) expect([201, 401], `round ${round}`).toContain(statusOf(w))
        const revoked = await revokeAgentToken(adminDb, { id: owner }, bot.slug, a.id)
        expect(revoked.ok).toBe(true)
      }
    } finally {
      await drop()
    }
    // Reported by the test run: the longest wait of the `last_used_at` update's request.
    process.stdout.write(`longest authentication wait over 20 rounds: ${longestAuthWait} ms\n`)
    expect(longestAuthWait).toBeLessThan(10_000)
  }, 120_000)
})

describe('a crash in the middle of the transaction', () => {
  it('answers 500, writes nothing and logs nothing of the request; the same key then runs as a first use', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const key = `crash-${randomUUID()}`
    const text = `PRIVATE-${randomUUID()}`
    await admin.unsafe(`
      create function public.race_crash() returns trigger language plpgsql as $$ begin
        if new.idempotency_key = '${key}' then raise exception 'forced failure'; end if;
        return new; end $$;
      create trigger race_crash before insert on public.agent_api_writes for each row execute function public.race_crash();`)
    try {
      const cardsBefore = await cardCount(bot)
      const auditsBefore = (await admin`select 1 from public.audit_log where project_id = ${bot.projectId}`).length
      const first = await outcome(createVia(0, token, key, text))
      expect(statusOf(first)).toBe(500)
      expect(await cardCount(bot)).toBe(cardsBefore)
      expect((await admin`select 1 from public.audit_log where project_id = ${bot.projectId}`).length).toBe(auditsBefore)
      expect(await logRows(bot)).toHaveLength(0)
      for (const line of logged) for (const secret of [key, text, token.slice(4)]) expect(line).not.toContain(secret)
    } finally {
      await admin.unsafe('drop trigger race_crash on public.agent_api_writes; drop function public.race_crash();')
    }
    const again = await outcome(createVia(0, token, key, text))
    expect(statusOf(again)).toBe(201)
    expect((again as { replayed: boolean }).replayed).toBe(false)
    expect(await logRows(bot)).toHaveLength(1)
    const rows = await adminDb.select().from(schema.cards).where(eq(schema.cards.projectId, bot.projectId))
    expect(rows.filter((c) => c.title === text)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------- the card writes (task A7b1)

const patchVia = (i: number, bot: Bot, token: string, key: string, body: Record<string, unknown>) =>
  handleWith('edit-card', dbs[i]! as unknown as AuthDb & Db, writeRequest(`/cards/${bot.cardNumber}`, { method: 'PATCH', token, key, body }), { number: String(bot.cardNumber) }, cardPatch)
const versionOf = async (bot: Bot) => (await admin<{ version: number }[]>`select version from public.cards where project_id = ${bot.projectId} and number = ${bot.cardNumber}`)[0]!.version
const cardOf = async (bot: Bot) => (await admin<{ title: string; problem: string; version: number }[]>`select title, problem, version from public.cards where project_id = ${bot.projectId} and number = ${bot.cardNumber}`)[0]!

describe('PATCH /cards/{n} at once', () => {
  it('two patches on one base version with different fields: exactly one 200 and one 409 stale naming the winner\'s version, the loser\'s field unchanged (10 rounds)', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('card.edit', 0.15)
    try {
      for (let round = 0; round < 10; round++) {
        const base = await versionOf(bot)
        const [a, b] = await Promise.all([
          outcome(patchVia(0, bot, token, randomUUID(), { baseVersion: base, title: `A${round}` })),
          outcome(patchVia(1, bot, token, randomUUID(), { baseVersion: base, problem: `B${round}` })),
        ])
        const statuses = [statusOf(a), statusOf(b)].sort()
        expect(statuses, `round ${round}`).toEqual([200, 409])
        const winner = statusOf(a) === 200 ? a : b
        const loser = statusOf(a) === 200 ? b : a
        const stale = JSON.parse((loser as { text: string }).text) as { error: { code: string; currentVersion: number } }
        expect(stale.error.code).toBe('stale')
        expect(stale.error.currentVersion).toBe(base + 1)
        expect(JSON.parse((winner as { text: string }).text).card.version).toBe(base + 1)
        const now = await cardOf(bot)
        expect(now.version).toBe(base + 1)
        // Only the winner's field changed.
        if (winner === a) expect(now).toMatchObject({ title: `A${round}`, problem: '' })
        else expect(now.problem).toBe(`B${round}`)
        // Put both fields back for the next round (the owner's edit, no race).
        const reset = await editCard(adminDb, { id: owner }, bot.slug, bot.cardNumber, now.version, { title: 'Card', type: 'feature' })
        expect(reset.ok).toBe(true)
      }
    } finally {
      await drop()
    }
  }, 120_000)

  it('a patch and the owner\'s editCard on one base version: one succeeds, the other is stale', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('card.edit', 0.2)
    try {
      for (let round = 0; round < 5; round++) {
        const base = await versionOf(bot)
        const [api, browser] = await Promise.all([
          outcome(patchVia(0, bot, token, randomUUID(), { baseVersion: base, problem: `API ${round}` })),
          editCard(dbs[1]!, { id: owner }, bot.slug, bot.cardNumber, base, { title: `Owner ${round}`, type: 'feature' }),
        ])
        const results = [statusOf(api) === 200, browser.ok]
        expect(results.filter(Boolean), `round ${round}`).toHaveLength(1)
        if (!browser.ok) expect(browser.reason).toBe('stale')
        if (statusOf(api) !== 200) expect(statusOf(api)).toBe(409)
      }
    } finally {
      await drop()
    }
  }, 120_000)

  it('a patch and a move at once: the patch is 200 only when it came first, and 409 stale when the move committed first', async () => {
    const seen = { patchFirst: 0, moveFirst: 0 }
    for (const order of ['patch-first', 'move-first'] as const) {
      const bot = await botIn()
      const { token } = await tokenOf(bot)
      const drop = await slowAudit(order === 'patch-first' ? 'card.edit' : 'card.move', 0.4)
      try {
        const base = await versionOf(bot)
        const patch = () => outcome(patchVia(0, bot, token, randomUUID(), { baseVersion: base, title: 'Patched' }))
        const move = () => moveCard(dbs[1]!, { id: owner }, bot.slug, bot.cardNumber, { from: 'backlog', to: 'refining' })
        const started = order === 'patch-first' ? [patch(), wait(120).then(move)] : [move(), wait(120).then(patch)]
        const [x, y] = await Promise.all(started)
        const patched = (order === 'patch-first' ? x : y) as Outcome
        const moved = (order === 'patch-first' ? y : x) as Awaited<ReturnType<typeof move>>
        expect(moved.ok, order).toBe(true)
        if (statusOf(patched) === 200) {
          seen.patchFirst += 1
          expect(order).toBe('patch-first')
          expect((await cardOf(bot)).title).toBe('Patched')
          expect(await versionOf(bot)).toBe(base + 2)
        } else {
          seen.moveFirst += 1
          expect(statusOf(patched)).toBe(409)
          expect(order).toBe('move-first')
          expect((await cardOf(bot)).title).toBe('Card')
          expect(await versionOf(bot)).toBe(base + 1)
        }
      } finally {
        await drop()
      }
    }
    process.stdout.write(`patch and move: patch first ${seen.patchFirst}, move first ${seen.moveFirst}\n`)
    expect(seen).toEqual({ patchFirst: 1, moveFirst: 1 })
  }, 120_000)
})

// ---------------------------------------------------------------- the question and Decision writes (task A7b2)

const postVia = <P>(db: DrizzleDb, name: WriteOperation, handler: Op<P>, path: string, params: P, token: string, body: unknown, key: string = randomUUID()) =>
  handleWith(name, db as unknown as AuthDb & Db, writeRequest(path, { token, key, body }), params, handler)

const askVia = (db: DrizzleDb, bot: Bot, token: string, body: unknown, key?: string) =>
  postVia(db, 'ask-question', questionsPost, `/cards/${bot.cardNumber}/questions`, { number: String(bot.cardNumber) }, token, body, key)
const answerVia = (db: DrizzleDb, bot: Bot, token: string, m: number, body: unknown, key?: string) =>
  postVia(db, 'answer-question', answerPost, `/cards/${bot.cardNumber}/questions/${m}/answer`, { number: String(bot.cardNumber), entry: String(m) }, token, body, key)
const withdrawQuestionVia = (db: DrizzleDb, bot: Bot, token: string, m: number, key?: string) =>
  postVia(db, 'withdraw-question', questionWithdrawPost, `/cards/${bot.cardNumber}/questions/${m}/withdraw`, { number: String(bot.cardNumber), entry: String(m) }, token, {}, key)
const decideVia = (db: DrizzleDb, bot: Bot, token: string, body: unknown, key?: string) =>
  postVia(db, 'ask-decision', decisionsPost, `/cards/${bot.cardNumber}/decisions`, { number: String(bot.cardNumber) }, token, body, key)
const patchOn = (db: DrizzleDb, bot: Bot, token: string, body: Record<string, unknown>) =>
  handleWith('edit-card', db as unknown as AuthDb & Db, writeRequest(`/cards/${bot.cardNumber}`, { method: 'PATCH', token, key: randomUUID(), body }), { number: String(bot.cardNumber) }, cardPatch)

const roleId = async (bot: Bot, key: string) => (await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${bot.projectId} and key = ${key}`)[0]!.id
const questionState = async (bot: Bot, m: number) =>
  (await admin<{ closed_how: string | null }[]>`select closed_how from public.card_entries where project_id = ${bot.projectId} and kind = 'question' and number = ${m}`)[0]!
const answerCount = async (bot: Bot) => (await admin`select 1 from public.card_entries where project_id = ${bot.projectId} and kind = 'answer'`).length
const askedBy = async (bot: Bot, who: { id: string }, toUserId: string) => {
  const q = await askQuestion(adminDb, who, bot.slug, bot.cardNumber, { body: 'Question', toUserId })
  if (!q.ok) throw new Error(`could not ask: ${q.reason}`)
  return q.value.entry
}

describe('answers and withdrawals at once (task A7b2)', () => {
  it('two answers to one question, the agent\'s through the API and the owner\'s through answerQuestion: one succeeds, the other is already-closed, one answer entry (10 rounds)', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.answer', 0.2)
    try {
      for (let round = 0; round < 10; round++) {
        const m = await askedBy(bot, { id: owner }, bot.userId)
        const answers = await answerCount(bot)
        const [api, browser] = await Promise.all([
          outcome(answerVia(dbs[0]!, bot, token, m, { body: `API ${round}` })),
          answerQuestion(dbs[1]!, { id: owner }, bot.slug, bot.cardNumber, { question: m, body: `Owner ${round}` }),
        ])
        expect([statusOf(api) === 201, browser.ok].filter(Boolean), `round ${round}`).toHaveLength(1)
        if (statusOf(api) !== 201) expect(statusOf(api)).toBe(409)
        if (!browser.ok) expect(browser.reason).toBe('already-closed')
        expect(await answerCount(bot), `round ${round}`).toBe(answers + 1)
        expect((await questionState(bot, m)).closed_how).toBe('answered')
      }
    } finally {
      await drop()
    }
  }, 120_000)

  it('a withdrawal and an answer at once: one wins, the question is closed once, and an answer entry exists only when the answer won (10 rounds)', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const drop = await slowAudit('thread.withdraw', 0.2)
    const dropAnswer = await slowAudit('thread.answer', 0.2)
    const wins = { withdraw: 0, answer: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        // The agent asks (the owner answers, which the owner may for any question); the agent then withdraws.
        const m = await askedBy(bot, { id: bot.userId }, owner)
        const answers = await answerCount(bot)
        const answer = () => answerQuestion(dbs[1]!, { id: owner }, bot.slug, bot.cardNumber, { question: m, body: `Owner ${round}` })
        const withdraw = () => outcome(withdrawQuestionVia(dbs[0]!, bot, token, m))
        const [w, a] = round % 2 === 0 ? await Promise.all([withdraw(), answer()]) : await Promise.all([withdraw(), wait(80).then(answer)])
        expect([statusOf(w) === 200, a.ok].filter(Boolean), `round ${round}`).toHaveLength(1)
        if (!a.ok) expect(a.reason).toBe('already-closed')
        if (statusOf(w) !== 200) expect(statusOf(w)).toBe(409)
        const state = (await questionState(bot, m)).closed_how
        if (a.ok) {
          wins.answer += 1
          expect(state).toBe('answered')
          expect(await answerCount(bot)).toBe(answers + 1)
        } else {
          wins.withdraw += 1
          expect(state).toBe('withdrawn')
          expect(await answerCount(bot)).toBe(answers)
        }
      }
    } finally {
      await dropAnswer()
      await drop()
    }
    process.stdout.write(`withdraw and answer: withdraw won ${wins.withdraw}, answer won ${wins.answer}\n`)
  }, 120_000)
})

describe('the deferred Decision-shape trigger through the API (task A7b2)', () => {
  const entryKinds = async (bot: Bot) => (await admin<{ kind: string }[]>`select kind from public.card_entries where project_id = ${bot.projectId} and kind = 'decision'`).length
  const optionCount = async (bot: Bot) => (await admin`select 1 from public.card_decision_options where project_id = ${bot.projectId}`).length
  const auditCount = async (bot: Bot) => (await admin`select 1 from public.audit_log where project_id = ${bot.projectId} and action = 'thread.decision'`).length
  const counterOf = async (bot: Bot) => (await admin<{ n: number }[]>`select last_entry_number as n from public.cards where project_id = ${bot.projectId} and number = ${bot.cardNumber}`)[0]!.n

  it('answers 500 with nothing written and no log row when the shape check fires at commit, logs name and code only, and the same key then runs as a first use', async () => {
    const bot = await botIn()
    const { token } = await tokenOf(bot)
    const key = `deferred-${randomUUID()}`
    const marker = `DEFERRED-TEST-${randomUUID()}`
    // The context tags a member (the owner), so the Decision would notify him: the 500 must leave no notification either (task A8a).
    const notificationCount = async () => (await admin`select 1 from public.notifications where project_id = ${bot.projectId}`).length
    const body = { context: `${marker} @race-owner`, blocking: false, options: [{ label: 'First', tradeOff: 'one' }, { label: 'Second', tradeOff: 'two' }, { label: 'Third', tradeOff: 'three' }], recommended: 1 }
    // Only the first option of a Decision whose context starts with the marker is stored, so the Decision has one option at commit:
    // the data function's own savepoint returns, and the deferred shape trigger (2 to 4 options) fires at the OUTER commit.
    const name = `race_shape_${uid()}`
    await admin.unsafe(`
      create function public.${name}() returns trigger language plpgsql as $$ begin
        if new.position >= 2 and exists (select 1 from public.card_entries e where e.id = new.entry_id and e.body like 'DEFERRED-TEST-%') then return null; end if;
        return new; end $$;
      create trigger ${name} before insert on public.card_decision_options for each row execute function public.${name}();`)
    let dropped = false
    const dropTrigger = async () => {
      if (dropped) return
      dropped = true
      await admin.unsafe(`drop trigger ${name} on public.card_decision_options; drop function public.${name}();`)
    }
    try {
      const counter = await counterOf(bot)
      const first = await outcome(decideVia(dbs[0]!, bot, token, body, key))
      expect(statusOf(first)).toBe(500)
      expect(JSON.parse((first as { text: string }).text).error.code).toBe('internal')
      expect(await entryKinds(bot)).toBe(0)
      expect(await optionCount(bot)).toBe(0)
      expect(await auditCount(bot)).toBe(0)
      expect(await notificationCount()).toBe(0)
      expect(await logRows(bot)).toHaveLength(0)
      expect(await counterOf(bot)).toBe(counter)
      // The log line is the operation's name, the error's name and the SQLSTATE: nothing of the request or the database's message.
      const lines = logged.filter((l) => l.includes('ask-decision'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/^agent api ask-decision failed: name=[A-Za-z]{1,40} code=23514$/)
      for (const line of logged) for (const secret of [key, marker, token.slice(4)]) expect(line).not.toContain(secret)
    } finally {
      await dropTrigger()
    }
    const again = await outcome(decideVia(dbs[0]!, bot, token, body, key))
    expect(statusOf(again)).toBe(201)
    expect((again as { replayed: boolean }).replayed).toBe(false)
    expect(await entryKinds(bot)).toBe(1)
    expect(await optionCount(bot)).toBe(3)
    expect(await notificationCount()).toBe(1)
    expect(await logRows(bot)).toHaveLength(1)
  })
})

describe('no deadlock, with the thread writes and a patch (task A7b2)', () => {
  it('20 rounds of the A7a mix plus an ask by handle against the disable of the addressee, an answer through a role against setMemberRoles of the answerer, and a patch', async () => {
    const bot = await botIn({ approver: true })
    const developer = await roleId(bot, 'developer')
    const approver = await roleId(bot, 'approver')
    // The addressee of the asks: a second agent that holds Approver, so its disable takes the project lock as well.
    const secondHandle = `s${uid()}`
    const second = await addAgent(adminDb, { id: owner }, bot.slug, { displayName: 'Second', handle: secondHandle, agentKind: 'grok', roleIds: [approver] })
    if (!second.ok) throw new Error('could not add the second agent')
    const [secondUser] = await admin<{ user_id: string }[]>`select user_id from public.project_members where id = ${second.value.memberId}`
    const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    const extraPools = Array.from({ length: 5 }, open)
    const extra = extraPools.map((p) => drizzle(p, { schema }))
    const drops = [await slowAudit('thread.comment', 0.05), await slowAudit('thread.question', 0.05), await slowAudit('thread.answer', 0.05), await slowAudit('card.edit', 0.05)]
    const seen: Record<string, number> = {}
    const tally = (name: string, o: Outcome) => (seen[`${name} ${statusOf(o)}`] = (seen[`${name} ${statusOf(o)}`] ?? 0) + 1)
    try {
      for (let round = 0; round < 20; round++) {
        // Two tokens at most are active at a time: `a` carries A7a's writes (and is revoked in the round), `c` the new ones.
        const a = await tokenOf(bot)
        const c = await tokenOf(bot)
        await admin`update public.agent_tokens set last_used_at = null where id = ${a.id}`
        const asked = await askQuestion(adminDb, { id: owner }, bot.slug, bot.cardNumber, { body: `Round ${round}`, toRoleId: developer })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const base = await versionOf(bot)
        // The schedule of the round, so that every outcome below is reached on some rounds and not left to chance. Each delay is far
        // longer than the 50 ms the sleeping audit triggers hold the project lock, so "after" means after.
        //   - the owner's browser edit comes late on odd rounds, so the agent's patch (same base) commits first: patch 200;
        //   - the bot's own disable comes at once (round % 4 = 0), a little later (1), or after everything (2 and 3);
        //   - on rounds divisible by 3 the second agent is disabled at once and enabled again only later, and the ask comes in
        //     between: bad-addressee 422;
        //   - on rounds with round % 4 = 2 the answerer's Developer role is taken away at once and given back later, and the answer
        //     comes in between: 403.
        const ownerDelay = round % 2 === 1 ? 600 : 0
        const botDisableDelay = [0, 40, 1500, 1500][round % 4]!
        const askBetween = round % 3 === 0
        const roleBetween = round % 4 === 2
        const settled = await Promise.allSettled([
          // A7a's set.
          outcome(commentVia(0, bot, a.token, randomUUID())),
          outcome(commentVia(1, bot, a.token, randomUUID())),
          outcome(createVia(2, a.token, randomUUID())),
          outcome(commentVia(3, bot, a.token, randomUUID())),
          // (A7a also revokes a second token here; a member holds two at most, so the owner's browser edit takes its place.)
          wait(ownerDelay).then(() => editCard(dbs[4]!, { id: owner }, bot.slug, bot.cardNumber, base, { title: `Owner ${round}`, type: 'feature' })).then((r) => (r.ok ? 'ok' : r.reason)),
          (async () => {
            await wait(botDisableDelay)
            const d = await disableUser(dbs[5]!, { id: owner }, bot.userId)
            const e = await enableUser(dbs[5]!, { id: owner }, bot.userId)
            return [d.ok ? 'ok' : d.reason, e.ok ? 'ok' : e.reason]
          })(),
          (async () => {
            const made = await createCard(dbs[6]!, { id: owner }, bot.slug, { title: `browser ${round}`, type: 'feature' })
            const gone = await revokeAgentToken(dbs[6]!, { id: owner }, bot.slug, a.id)
            return [made.ok ? 'ok' : made.reason, gone.ok ? 'ok' : gone.reason]
          })(),
          // Task A7b2: an ask by handle against the disable (then the enable) of its addressee ...
          wait(askBetween ? 700 : 0).then(() => outcome(askVia(extra[0]!, bot, c.token, { body: `Hello @${secondHandle}`, to: { user: secondHandle } }))),
          (async () => {
            const d = await disableUser(extra[1]!, { id: owner }, secondUser!.user_id)
            if (askBetween) await wait(1500)
            const e = await enableUser(extra[1]!, { id: owner }, secondUser!.user_id)
            return [d.ok ? 'ok' : d.reason, e.ok ? 'ok' : e.reason]
          })(),
          // ... an answer through the Developer role against setMemberRoles of the answerer ...
          wait(roleBetween ? 700 : 0).then(() => outcome(answerVia(extra[2]!, bot, c.token, m, { body: 'Answered' }))),
          (async () => {
            const down = await setMemberRoles(extra[3]!, { id: owner }, bot.slug, bot.memberId, roleBetween ? [approver] : [developer])
            if (roleBetween) await wait(1500)
            const up = await setMemberRoles(extra[3]!, { id: owner }, bot.slug, bot.memberId, [developer, approver])
            return [down.ok ? 'ok' : down.reason, up.ok ? 'ok' : up.reason]
          })(),
          // ... and a patch.
          outcome(patchOn(extra[4]!, bot, c.token, { baseVersion: base, title: `Patched ${round}` })),
        ])
        const values = settled.map((s) => (s.status === 'fulfilled' ? s.value : `REJECTED:${String((s.reason as { code?: string }).code ?? (s.reason as { cause?: { code?: string } }).cause?.code ?? (s.reason as Error).message)}`))
        for (const v of values) expect(JSON.stringify(v), `round ${round}`).not.toMatch(/40P01|REJECTED|ERR:/)
        for (const w of [values[0], values[1], values[2], values[3]] as Outcome[]) expect([201, 401], `round ${round}`).toContain(statusOf(w))
        for (const v of [values[4]]) expect(['ok', 'stale'], `owner edit, round ${round}`).toContain(v)
        const [ask, answer, patch] = [values[7], values[9], values[11]] as Outcome[]
        expect([201, 401, 422], `ask, round ${round}`).toContain(statusOf(ask!))
        expect([201, 401, 403, 409], `answer, round ${round}`).toContain(statusOf(answer!))
        expect([200, 401, 403, 409, 422], `patch, round ${round}`).toContain(statusOf(patch!))
        tally('ask', ask!)
        tally('answer', answer!)
        tally('patch', patch!)
        // Whatever happened, the second agent is enabled again and the bot holds what it held.
        await admin`update public.users set disabled_at = null where id = ${secondUser!.user_id}`
        await admin`update public.users set disabled_at = null where id = ${bot.userId}`
        for (const t of [a, c]) await revokeAgentToken(adminDb, { id: owner }, bot.slug, t.id)
      }
    } finally {
      for (const d of drops) await d()
      for (const p of extraPools) await p.end()
    }
    process.stdout.write(`thread mix over 20 rounds: ${JSON.stringify(Object.fromEntries(Object.entries(seen).sort()))}\n`)
    // What the schedule is for: each of these must have happened at least once, or the mix claims more than it reaches.
    // Not reached on purpose: a 409 `already-closed` on the answer (each round asks a fresh question nobody else answers; two
    // answers at once are the race above), and a 401 for the patch on its own (it needs the bot's disable first, which round % 4 = 0 does).
    for (const outcomeName of ['patch 200', 'ask 201', 'ask 422', 'answer 201', 'answer 403']) {
      expect(seen[outcomeName] ?? 0, `${outcomeName} never happened: ${JSON.stringify(seen)}`).toBeGreaterThan(0)
    }
  }, 180_000)
})
