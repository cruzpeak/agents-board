import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAgentToken } from '@/lib/agent-tokens/data'
import * as schema from '@/lib/db/schema'
import { addAgent } from '@/lib/members/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races between real connections. These commit, so they run in a throwaway database made for this run
// (tests/db/throwaway.ts); the main local database is never touched. A trigger that sleeps in the audit insert, which
// comes after the checks and the token insert and before the commit, holds the window the locks must close wide open.
// Tokens are throwaway values made by the code under test and never printed.

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: ReturnType<typeof drizzle<typeof schema>>[] = []
let adminDb: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`

beforeAll(async () => {
  box = await createThrowawayDatabase()
  const open = () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 3 }, open)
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

async function botIn(): Promise<{ slug: string; memberId: string; projectId: string }> {
  const slug = `r${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${r.value.id} and key = 'developer'`
  const added = await addAgent(adminDb, { id: owner }, slug, { displayName: 'Bot', handle: `b${uid()}`, agentKind: 'grok', roleIds: [role!.id] })
  if (!added.ok) throw new Error('could not add agent')
  return { slug, memberId: added.value.memberId, projectId: r.value.id }
}

/** Waits for every call and names each outcome: `ok`, the refusal reason, or `ERR:<sqlstate>`. */
async function outcomes(calls: Promise<unknown>[]): Promise<string[]> {
  const settled = await Promise.allSettled(calls)
  return settled.map((s) => {
    if (s.status === 'rejected') return `ERR:${(s.reason as { code?: string }).code ?? (s.reason as Error).message}`
    const v = s.value as { ok: boolean; reason?: string }
    return v.ok ? 'ok' : v.reason!
  })
}

/** A trigger that sleeps in the audit insert of `token.create`. Returns the function that removes it. */
async function slowAudit(seconds: number) {
  const name = `race_slow_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (new.action = 'token.create') execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

const activeSlots = async (memberId: string) =>
  (await admin<{ slot: number }[]>`select slot from public.agent_tokens where member_id = ${memberId} and revoked_at is null order by slot`).map((r) => r.slot)

describe('two concurrent createAgentToken calls', () => {
  it('for a member with one free place: exactly one succeeds, the other is too-many-tokens', async () => {
    for (let i = 0; i < 3; i++) {
      const bot = await botIn()
      const first = await createAgentToken(adminDb, { id: owner }, bot.slug, bot.memberId, { label: 'first' })
      expect(first.ok).toBe(true)
      const drop = await slowAudit(0.4)
      try {
        const r = await outcomes([
          createAgentToken(dbs[0]!, { id: owner }, bot.slug, bot.memberId, { label: 'a' }),
          createAgentToken(dbs[1]!, { id: owner }, bot.slug, bot.memberId, { label: 'b' }),
        ])
        expect(r.sort()).toEqual(['ok', 'too-many-tokens'])
      } finally {
        await drop()
      }
      expect(await activeSlots(bot.memberId)).toEqual([1, 2])
      const rows = await adminDb.select().from(schema.agentTokens).where(eq(schema.agentTokens.memberId, bot.memberId))
      expect(rows).toHaveLength(2)
    }
  })

  it('for a member with no token: both succeed, in places 1 and 2', async () => {
    for (let i = 0; i < 3; i++) {
      const bot = await botIn()
      const drop = await slowAudit(0.4)
      try {
        const r = await outcomes([
          createAgentToken(dbs[0]!, { id: owner }, bot.slug, bot.memberId, { label: 'a' }),
          createAgentToken(dbs[1]!, { id: owner }, bot.slug, bot.memberId, { label: 'b' }),
        ])
        expect(r).toEqual(['ok', 'ok'])
      } finally {
        await drop()
      }
      expect(await activeSlots(bot.memberId)).toEqual([1, 2])
    }
  })

  it('three at once for a member with none: two succeed and one is too-many-tokens', async () => {
    const bot = await botIn()
    const drop = await slowAudit(0.3)
    try {
      const r = await outcomes([
        createAgentToken(dbs[0]!, { id: owner }, bot.slug, bot.memberId, { label: 'a' }),
        createAgentToken(dbs[1]!, { id: owner }, bot.slug, bot.memberId, { label: 'b' }),
        createAgentToken(dbs[2]!, { id: owner }, bot.slug, bot.memberId, { label: 'c' }),
      ])
      expect(r.sort()).toEqual(['ok', 'ok', 'too-many-tokens'])
    } finally {
      await drop()
    }
    expect(await activeSlots(bot.memberId)).toEqual([1, 2])
  })
})
