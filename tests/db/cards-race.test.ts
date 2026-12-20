import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { addCriterion, createCard, editCard, setCardLinks } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races between real connections, in a throwaway database (tests/db/throwaway.ts), as
// members-race.test.ts does. Each race is made deterministic with a trigger that sleeps in the audit
// insert, which happens after the checks and before the commit, so the window the project lock
// must close is wide open.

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

async function proj() {
  const slug = `r${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  return { id: r.value.id, slug }
}

async function seedCard(slug: string) {
  const r = await createCard(adminDb, { id: owner }, slug, { title: 'Seed', type: 'feature' })
  if (!r.ok) throw new Error('could not create card')
  return r.value.number
}

/** A trigger that sleeps in the audit insert for rows matching `when`. Returns the function that removes it. */
async function slowAudit(when: string, seconds: number) {
  const name = `race_slow_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (${when}) execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const outcome = (r: { ok: boolean; reason?: string }) => (r.ok ? 'ok' : r.reason!)

describe('races between real connections', () => {
  it('two edits from the same base version: exactly one succeeds and the other is stale', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const number = await seedCard(p.slug)
      const drop = await slowAudit(`new.action = 'card.edit' and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await Promise.all([
          editCard(dbs[0]!, { id: owner }, p.slug, number, 1, { title: 'From A', type: 'feature' }),
          editCard(dbs[1]!, { id: owner }, p.slug, number, 1, { title: 'From B', type: 'feature' }),
        ])
        expect(r.map(outcome).sort()).toEqual(['ok', 'stale'])
        const stale = r.find((x) => !x.ok)!
        expect(stale).toMatchObject({ reason: 'stale', currentVersion: 2 })
      } finally {
        await drop()
      }
      const [row] = await admin<{ version: number; title: string }[]>`select version, title from public.cards where project_id = ${p.id}`
      expect(row!.version).toBe(2)
      const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.edit'`
      expect(a!.n).toBe(1)
    }
  })

  it('an edit and a links change from the same base version: one succeeds, the other is stale', async () => {
    const p = await proj()
    const number = await seedCard(p.slug)
    const drop = await slowAudit(`new.action in ('card.edit', 'card.set_links') and new.project_id = '${p.id}'`, 0.4)
    try {
      const r = await Promise.all([
        editCard(dbs[0]!, { id: owner }, p.slug, number, 1, { title: 'From A', type: 'feature' }),
        setCardLinks(dbs[1]!, { id: owner }, p.slug, number, 1, { branch: 'b' }),
      ])
      expect(r.map(outcome).sort()).toEqual(['ok', 'stale'])
    } finally {
      await drop()
    }
  })

  it('two creates at once in one project: two different consecutive numbers and two different positions', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const drop = await slowAudit(`new.action = 'card.create' and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await Promise.all([
          createCard(dbs[0]!, { id: owner }, p.slug, { title: 'A', type: 'bug' }),
          createCard(dbs[1]!, { id: owner }, p.slug, { title: 'B', type: 'bug' }),
          createCard(dbs[2]!, { id: owner }, p.slug, { title: 'C', type: 'bug' }),
        ])
        expect(r.every((x) => x.ok)).toBe(true)
      } finally {
        await drop()
      }
      const rows = await admin<{ number: number; position: number }[]>`
        select number, position from public.cards where project_id = ${p.id} order by number`
      expect(rows.map((x) => x.number)).toEqual([1, 2, 3])
      expect(rows.map((x) => x.position)).toEqual([0, 1, 2])
    }
  })

  it('two addCriterion from the same base: one succeeds, one is stale, no duplicate number', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const number = await seedCard(p.slug)
      const drop = await slowAudit(`new.action = 'card.criterion_add' and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await Promise.all([
          addCriterion(dbs[0]!, { id: owner }, p.slug, number, 1, { text: 'A' }),
          addCriterion(dbs[1]!, { id: owner }, p.slug, number, 1, { text: 'B' }),
        ])
        expect(r.map(outcome).sort()).toEqual(['ok', 'stale'])
      } finally {
        await drop()
      }
      const rows = await admin<{ number: number }[]>`
        select c.number from public.card_acceptance_criteria c join public.cards k on k.id = c.card_id where k.project_id = ${p.id}`
      expect(rows.map((x) => x.number)).toEqual([1])
    }
  })

  /**
   * Starts `run` while a second connection holds the project row lock, disables the owner in that
   * same transaction and commits. `run` passed its first look at the actor (it was still active) and
   * waited for the lock; it must look again once it holds the lock. The owner is enabled again after.
   */
  async function ownerDisabledWhileWaiting(projectId: string, run: () => Promise<{ ok: boolean; reason?: string }>) {
    let pending: Promise<{ ok: boolean; reason?: string }> | undefined
    try {
      await admin.begin(async (t) => {
        await t`select id from public.projects where id = ${projectId} for no key update`
        pending = run()
        await sleep(500)
        await t`update public.users set disabled_at = now() where id = ${owner}`
      })
      return await pending!
    } finally {
      await admin`update public.users set disabled_at = null where id = ${owner}`
    }
  }

  it('an edit that waited for the lock is refused when the actor was disabled meanwhile, and writes nothing', async () => {
    const p = await proj()
    const number = await seedCard(p.slug)
    const r = await ownerDisabledWhileWaiting(p.id, () => editCard(dbs[0]!, { id: owner }, p.slug, number, 1, { title: 'Too late', type: 'feature' }))
    expect(r).toEqual({ ok: false, reason: 'not-found' })
    const [row] = await admin<{ version: number; title: string }[]>`select version, title from public.cards where project_id = ${p.id}`
    expect(row).toEqual({ version: 1, title: 'Seed' })
    const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.edit'`
    expect(a!.n).toBe(0)
  })

  it('a create that waited for the lock is refused when the actor was disabled meanwhile: no card, no number burned', async () => {
    const p = await proj()
    const r = await ownerDisabledWhileWaiting(p.id, () => createCard(dbs[0]!, { id: owner }, p.slug, { title: 'Too late', type: 'bug' }))
    expect(r).toEqual({ ok: false, reason: 'not-found' })
    const [c] = await admin<{ n: number }[]>`select count(*)::int as n from public.cards where project_id = ${p.id}`
    expect(c!.n).toBe(0)
    const [row] = await admin<{ last_card_number: number }[]>`select last_card_number from public.projects where id = ${p.id}`
    expect(row!.last_card_number).toBe(0)
    const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.create'`
    expect(a!.n).toBe(0)
  })

  /** An enabled agent that is a member of the project. */
  async function agentIn(projectId: string) {
    const [u] = await admin<{ id: string }[]>`
      insert into public.users (kind, display_name, handle, agent_kind) values ('agent', 'Bot', ${`bot${uid()}`}, 'grok') returning id`
    await admin`insert into public.project_members (project_id, user_id) values (${projectId}, ${u!.id})`
    return u!.id
  }

  /** `run` passed its first look at the actor and waits for the lock; `change` commits with the lock released, then `run` looks again. */
  async function changedWhileWaiting(projectId: string, change: (t: postgres.TransactionSql) => Promise<unknown>, run: () => Promise<{ ok: boolean; reason?: string }>) {
    let pending: Promise<{ ok: boolean; reason?: string }> | undefined
    await admin.begin(async (t) => {
      await t`select id from public.projects where id = ${projectId} for no key update`
      pending = run()
      await sleep(500)
      await change(t)
    })
    return pending!
  }

  it('an agent’s edit that waited for the lock is refused when the agent was disabled meanwhile, and writes nothing', async () => {
    const p = await proj()
    const number = await seedCard(p.slug)
    const agent = await agentIn(p.id)
    const r = await changedWhileWaiting(
      p.id,
      (t) => t`update public.users set disabled_at = now() where id = ${agent}`,
      () => editCard(dbs[0]!, { id: agent }, p.slug, number, 1, { title: 'Too late', type: 'feature' }),
    )
    expect(r).toEqual({ ok: false, reason: 'not-found' })
    const [row] = await admin<{ version: number; title: string }[]>`select version, title from public.cards where project_id = ${p.id}`
    expect(row).toEqual({ version: 1, title: 'Seed' })
    const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.edit'`
    expect(a!.n).toBe(0)
  })

  it('an agent’s edit that waited for the lock is refused when its membership was deleted meanwhile, and writes nothing', async () => {
    const p = await proj()
    const number = await seedCard(p.slug)
    const agent = await agentIn(p.id)
    const r = await changedWhileWaiting(
      p.id,
      (t) => t`delete from public.project_members where project_id = ${p.id} and user_id = ${agent}`,
      () => editCard(dbs[0]!, { id: agent }, p.slug, number, 1, { title: 'Too late', type: 'feature' }),
    )
    expect(r).toEqual({ ok: false, reason: 'not-found' })
    const [row] = await admin<{ version: number; title: string }[]>`select version, title from public.cards where project_id = ${p.id}`
    expect(row).toEqual({ version: 1, title: 'Seed' })
    const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.edit'`
    expect(a!.n).toBe(0)
  })
})
