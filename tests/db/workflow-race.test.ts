import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { addCriterion, approveCard, createCard, editCard, moveCard as moveCardRaw } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races of the workflow rules between real connections, in a throwaway database (tests/db/throwaway.ts), as
// cards-race.test.ts does. Each race is made deterministic with a trigger that sleeps in the audit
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

/** `moveCard` as a screen calls it: it says which stage it saw the card in (read here, just before). */
async function moveCard(db: typeof adminDb, actor: { id: string }, slug: string, number: number, raw: Record<string, unknown>) {
  const [current] = await admin<{ key: string }[]>`
    select s.key from public.cards c join public.projects p on p.id = c.project_id
    join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
    where p.slug = ${slug} and c.number = ${number}`
  return moveCardRaw(db, actor, slug, number, { from: current?.key ?? 'backlog', ...raw })
}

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


const COMPLETE = {
  title: 'A card',
  type: 'feature',
  priority: 'medium',
  problem: 'The problem',
  technicalApproach: 'The approach',
  testPlan: 'The tests',
  qaPlan: 'The QA',
  releaseNotes: 'The release',
}

/** A complete card waiting in awaiting-approval. Returns its number and its version. */
async function awaiting(slug: string, projectId: string) {
  const made = await createCard(adminDb, { id: owner }, slug, COMPLETE)
  if (!made.ok) throw new Error('could not create card')
  const n = made.value.number
  const ac = await addCriterion(adminDb, { id: owner }, slug, n, 1, { text: 'AC' })
  if (!ac.ok) throw new Error('could not add criterion')
  for (const to of ['refining', 'awaiting-approval']) {
    const m = await moveCard(adminDb, { id: owner }, slug, n, { to })
    if (!m.ok) throw new Error(`could not move: ${JSON.stringify(m)}`)
  }
  const [row] = await admin<{ version: number }[]>`select version from public.cards where project_id = ${projectId} and number = ${n}`
  return { number: n, version: row!.version }
}

const stageOf = async (projectId: string, number: number) => {
  const [row] = await admin<{ key: string }[]>`
    select s.key from public.cards c join public.project_stages s on s.id = c.stage_id
    where c.project_id = ${projectId} and c.number = ${number}`
  return row!.key
}

describe('workflow races between real connections', () => {
  it('two moves from Backlog into a Refining with one free place: one succeeds, the other is refining-full, the count ends at the limit', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const held = [await seedCard(p.slug), await seedCard(p.slug)]
      for (const n of held) expect((await moveCard(adminDb, { id: owner }, p.slug, n, { to: 'refining' })).ok).toBe(true)
      const a = await seedCard(p.slug)
      const b = await seedCard(p.slug)
      const drop = await slowAudit(`new.action = 'card.move' and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await Promise.all([
          moveCard(dbs[0]!, { id: owner }, p.slug, a, { to: 'refining' }),
          moveCard(dbs[1]!, { id: owner }, p.slug, b, { to: 'refining' }),
        ])
        expect(r.map(outcome).sort()).toEqual(['ok', 'refining-full'])
        expect(r.find((x) => !x.ok)).toEqual({ ok: false, reason: 'refining-full', limit: 3, count: 3 })
      } finally {
        await drop()
      }
      const [c] = await admin<{ n: number }[]>`
        select count(*)::int as n from public.cards c join public.project_stages s on s.id = c.stage_id
        where c.project_id = ${p.id} and s.key = 'refining' and c.archived_at is null`
      expect(c!.n).toBe(3)
      const [m] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.move'`
      expect(m!.n).toBe(3) // the two that filled Refining and the one that won the race
    }
  })

  it('an approval and an edit from the same base version: exactly one succeeds and the other is stale', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const c = await awaiting(p.slug, p.id)
      const drop = await slowAudit(`new.action in ('card.approve', 'card.edit') and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await Promise.all([
          approveCard(dbs[0]!, { id: owner }, p.slug, c.number, c.version),
          editCard(dbs[1]!, { id: owner }, p.slug, c.number, c.version, { ...COMPLETE, title: 'Edited' }),
        ])
        expect(r.map(outcome).sort()).toEqual(['ok', 'stale'])
        expect(r.find((x) => !x.ok)).toEqual({ ok: false, reason: 'stale', currentVersion: c.version + 1 })
      } finally {
        await drop()
      }
      const [row] = await admin<{ version: number }[]>`select version from public.cards where project_id = ${p.id} and number = ${c.number}`
      expect(row!.version).toBe(c.version + 1)
    }
  })

  it('two approvals at once: one succeeds, the other is refused, and one approval is recorded', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await proj()
      const c = await awaiting(p.slug, p.id)
      const drop = await slowAudit(`new.action = 'card.approve' and new.project_id = '${p.id}'`, 0.4)
      try {
        const r = await Promise.all([
          approveCard(dbs[0]!, { id: owner }, p.slug, c.number, c.version),
          approveCard(dbs[1]!, { id: owner }, p.slug, c.number, c.version),
        ])
        expect(r.map(outcome).sort()).toEqual(['not-allowed', 'ok'])
      } finally {
        await drop()
      }
      expect(await stageOf(p.id, c.number)).toBe('ready')
      const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.approve'`
      expect(a!.n).toBe(1)
      const [h] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes where project_id = ${p.id} and kind = 'approve'`
      expect(h!.n).toBe(1)
    }
  })

  it('an approval that waited for the lock is refused when the Approver role was removed meanwhile, and writes nothing', async () => {
    const p = await proj()
    const c = await awaiting(p.slug, p.id)
    let pending: ReturnType<typeof approveCard> | undefined
    await admin.begin(async (t) => {
      await t`select id from public.projects where id = ${p.id} for no key update`
      pending = approveCard(dbs[0]!, { id: owner }, p.slug, c.number, c.version)
      await sleep(500)
      await t`
        delete from public.project_member_roles mr using public.project_members m, public.project_roles r
        where mr.member_id = m.id and m.user_id = ${owner} and m.project_id = ${p.id} and mr.role_id = r.id and r.key = 'approver'`
    })
    expect(await pending!).toEqual({ ok: false, reason: 'not-approver' })
    expect(await stageOf(p.id, c.number)).toBe('awaiting-approval')
    const [row] = await admin<{ version: number; approved_at: Date | null }[]>`select version, approved_at from public.cards where project_id = ${p.id} and number = ${c.number}`
    expect(row).toEqual({ version: c.version, approved_at: null })
    const [a] = await admin<{ n: number }[]>`select count(*)::int as n from public.audit_log where project_id = ${p.id} and action = 'card.approve'`
    expect(a!.n).toBe(0)
  })
})
