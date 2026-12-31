import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lockForWrite } from '@/lib/agent-api/calls'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { createAgentToken } from '@/lib/agent-tokens/data'
import * as schema from '@/lib/db/schema'
import { addAgent, disableUser, enableUser } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The owner's disable against an agent's writes, between real connections (these commit, so they run in a throwaway database,
// tests/db/throwaway.ts). A write holds the agent's user row for the length of its transaction; a disable queued on that row must
// win over every write that starts after it (specs/features/agents.md, "The call log and the lock order"). Tokens are throwaway
// values and no assertion prints one.

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: DrizzleDb[] = []
let adminDb: DrizzleDb
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 5 }, open)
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

type Bot = { userId: string; context: AgentContext }

/** A project with one agent (Developer) that holds one live token. */
async function botWithToken(): Promise<Bot> {
  const slug = `d${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Disable', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const roles = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${r.value.id} and key = 'developer'`
  const added = await addAgent(adminDb, { id: owner }, slug, { displayName: 'Bot', handle: `b${uid()}`, agentKind: 'grok', roleIds: roles.map((x) => x.id) })
  if (!added.ok) throw new Error('could not add agent')
  const [u] = await admin<{ user_id: string }[]>`select user_id from public.project_members where id = ${added.value.memberId}`
  const t = await createAgentToken(adminDb, { id: owner }, slug, added.value.memberId, { label: 'race' })
  if (!t.ok) throw new Error(`could not create token: ${t.reason}`)
  return { userId: u!.user_id, context: { actor: { id: u!.user_id }, projectId: r.value.id, slug, tokenId: t.value.tokenId, memberId: added.value.memberId } }
}

/** A transaction on connection `i` that runs `fn` and stays open until `release()` is called. */
function holdOpen(i: number, fn: (tx: Parameters<Parameters<DrizzleDb['transaction']>[0]>[0]) => Promise<unknown>) {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let entered!: () => void
  const inside = new Promise<void>((r) => (entered = r))
  const done = dbs[i]!.transaction(async (tx) => {
    const value = await fn(tx)
    entered()
    await gate
    return value
  })
  return { release, inside, done }
}

const counts = async (bot: Bot) => {
  const [a] = await admin<{ c: string }[]>`select count(*)::text as c from public.audit_log`
  const [t] = await admin<{ c: string }[]>`select count(*)::text as c from public.agent_tokens where member_id = ${bot.context.memberId} and revoked_at is null`
  const [u] = await admin<{ disabled: boolean }[]>`select disabled_at is not null as disabled from public.users where id = ${bot.userId}`
  return { audit: Number(a!.c), liveTokens: Number(t!.c), disabled: u!.disabled }
}

describe('the owner\'s disable against an agent\'s writes', () => {
  it('a write that starts after a disable queued waits for it and is then refused', async () => {
    const bot = await botWithToken()
    const w1 = holdOpen(0, (tx) => lockForWrite(tx, bot.context))
    let release = w1.release
    try {
      await w1.inside
      const disable = disableUser(dbs[1]!, { id: owner }, bot.userId)
      await sleep(300) // the disable is now queued behind W1 on the user row

      let w2Done = false
      const w2 = dbs[2]!.transaction((tx) => lockForWrite(tx, bot.context)).then((ok) => ((w2Done = true), ok))
      await sleep(300)
      expect(w2Done, 'a write that began after the queued disable must wait for it, not pass it').toBe(false)

      release()
      release = () => {}
      await w1.done
      const disabled = await disable
      expect(disabled.ok && disabled.value.changed, 'the disable commits').toBe(true)
      expect(await w2, 'the late write is refused: the agent is disabled').toBe(false)
    } finally {
      release()
      await w1.done.catch(() => {})
    }
  }, 30_000)

  it('a disable gives up with busy when the agent\'s row stays held, and a busy disable writes nothing', async () => {
    const bot = await botWithToken()
    const before = await counts(bot)
    const held = holdOpen(0, (tx) => lockForWrite(tx, bot.context))
    try {
      await held.inside
      const started = Date.now()
      const r = await disableUser(dbs[1]!, { id: owner }, bot.userId)
      const took = Date.now() - started
      expect(r.ok === false && r.reason === 'busy', 'the disable answers busy').toBe(true)
      expect(took, 'the disable gave up within the lock timeout plus slack').toBeLessThan(6_500)
      expect(took, 'it did wait for the timeout and did not refuse at once').toBeGreaterThan(4_000)
    } finally {
      held.release()
      await held.done.catch(() => {})
    }
    expect(await counts(bot), 'nothing changed: no audit row, no token revoked, not disabled').toEqual(before)
  }, 15_000)

  it('an enable gives up with busy when the agent\'s row stays held, and writes nothing', async () => {
    const bot = await botWithToken()
    const first = await disableUser(adminDb, { id: owner }, bot.userId)
    expect(first.ok && first.value.changed).toBe(true)
    const before = await counts(bot)
    const held = holdOpen(0, async (tx) => {
      await tx.execute(sql`select 1 from public.users where id = ${bot.userId} for no key update`)
    })
    try {
      await held.inside
      const started = Date.now()
      const r = await enableUser(dbs[1]!, { id: owner }, bot.userId)
      const took = Date.now() - started
      expect(r.ok === false && r.reason === 'busy', 'the enable answers busy').toBe(true)
      expect(took, 'the enable gave up within the lock timeout plus slack').toBeLessThan(6_500)
    } finally {
      held.release()
      await held.done.catch(() => {})
    }
    expect(await counts(bot), 'nothing changed').toEqual(before)
  }, 15_000)
})
