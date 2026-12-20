import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { addCriterion, approveCard, createCard, moveCard as moveCardRaw } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { answerQuestion, askQuestion, withdrawQuestion } from '@/lib/threads/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The blocking check against the thread's writes, between real connections, in a throwaway database (like workflow-race.test.ts).
// Every thread write and every move takes the project lock first, so a move sees each question as of the last commit. Each race
// is made deterministic with a trigger that sleeps in the audit insert (after the checks and the writes, before the commit).

let box: Throwaway
let admin: postgres.Sql
let pools: postgres.Sql[] = []
let dbs: ReturnType<typeof drizzle<typeof schema>>[] = []
let adminDb: ReturnType<typeof drizzle<typeof schema>>
let owner = ''
let n = 0
const uid = () => `${Date.now().toString(36)}${++n}`
const me = () => ({ id: owner })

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
    values ('human', ${auth}, 'Owner', 'block-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

async function moveCard(db: typeof adminDb, slug: string, number: number, raw: Record<string, unknown>) {
  const [current] = await admin<{ key: string }[]>`
    select s.key from public.cards c join public.projects p on p.id = c.project_id
    join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
    where p.slug = ${slug} and c.number = ${number}`
  return moveCardRaw(db, me(), slug, number, { from: current?.key ?? 'backlog', ...raw })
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

type F = { id: string; slug: string; qa: string }
async function project(): Promise<F> {
  const slug = `b${uid()}`
  const p = await createProject(adminDb, me(), { name: 'Race', slug, description: '' })
  if (!p.ok) throw new Error('could not create project')
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${p.value.id} and key = 'qa'`
  return { id: p.value.id, slug, qa: role!.id }
}

/** A complete card in Refining, or in Awaiting approval. Returns its number. */
async function card(f: F, stage: 'refining' | 'awaiting-approval'): Promise<number> {
  const made = await createCard(adminDb, me(), f.slug, COMPLETE)
  if (!made.ok) throw new Error('could not create card')
  const number = made.value.number
  const ac = await addCriterion(adminDb, me(), f.slug, number, 1, { text: 'AC' })
  if (!ac.ok) throw new Error('could not add criterion')
  for (const to of stage === 'refining' ? ['refining'] : ['refining', 'awaiting-approval']) {
    const m = await moveCard(adminDb, f.slug, number, { to })
    if (!m.ok) throw new Error(`could not move: ${JSON.stringify(m)}`)
  }
  return number
}

async function blockingQuestion(f: F, number: number): Promise<number> {
  const r = await askQuestion(adminDb, me(), f.slug, number, { body: 'Ready?', toRoleId: f.qa, blocking: 'on' })
  if (!r.ok) throw new Error('could not ask')
  return r.value.entry
}

const info = async (f: F, number: number) => {
  const [c] = await admin<{ id: string; version: number; stage: string; counter: number }[]>`
    select c.id, c.version, s.key as stage, c.last_entry_number as counter from public.cards c join public.project_stages s on s.id = c.stage_id
    where c.project_id = ${f.id} and c.number = ${number}`
  const entries = await admin<{ number: number; kind: string }[]>`select number, kind from public.card_entries where card_id = ${c!.id} order by number`
  return { ...c!, entries }
}

describe('a move or an approval racing a thread write', () => {
  for (const how of ['answer', 'withdraw'] as const) {
    it(`a forward move waiting for the ${how} of the blocking question goes through, and its handoff is numbered after it`, async () => {
      const f = await project()
      const c = await card(f, 'refining')
      const q = await blockingQuestion(f, c)
      const drop = await slowAudit(`new.action = 'thread.${how}' and new.project_id = '${f.id}'`, 0.7)
      let moved: Awaited<ReturnType<typeof moveCard>>
      let closed: { ok: boolean }
      try {
        const closing = how === 'answer' ? answerQuestion(dbs[0]!, me(), f.slug, c, { question: q, body: 'Yes' }) : withdrawQuestion(dbs[0]!, me(), f.slug, c, q)
        await sleep(200)
        const started = Date.now()
        moved = await moveCard(dbs[1]!, f.slug, c, { to: 'awaiting-approval' })
        expect(Date.now() - started).toBeGreaterThan(300) // it waited for the lock
        closed = await closing
      } finally {
        await drop()
      }
      expect(closed.ok).toBe(true)
      expect(moved).toMatchObject({ ok: true })
      const i = await info(f, c)
      expect(i.stage).toBe('awaiting-approval')
      const numbers = i.entries.filter((e) => e.number >= q).map((e) => [e.number, e.kind])
      expect(numbers).toEqual(how === 'answer' ? [[q, 'question'], [q + 1, 'answer'], [q + 2, 'handoff']] : [[q, 'question'], [q + 1, 'handoff']])
      expect(i.counter).toBe(numbers.at(-1)![0])
    })
  }

  it('an approval waiting for the answer goes through', async () => {
    const f = await project()
    const c = await card(f, 'awaiting-approval')
    const q = await blockingQuestion(f, c)
    const before = await info(f, c)
    const drop = await slowAudit(`new.action = 'thread.answer' and new.project_id = '${f.id}'`, 0.7)
    let approved: Awaited<ReturnType<typeof approveCard>>
    try {
      const answering = answerQuestion(dbs[0]!, me(), f.slug, c, { question: q, body: 'Yes' })
      await sleep(200)
      approved = await approveCard(dbs[1]!, me(), f.slug, c, before.version)
      expect((await answering).ok).toBe(true)
    } finally {
      await drop()
    }
    expect(approved).toMatchObject({ ok: true })
    const i = await info(f, c)
    expect(i.stage).toBe('ready')
    expect(i.entries.filter((e) => e.number > q).map((e) => [e.number, e.kind])).toEqual([[q + 1, 'answer'], [q + 2, 'handoff']])
  })
})

describe('a move racing a new blocking question', () => {
  it('the question asked first holds the lock: the forward move that waited is refused naming it, and writes nothing', async () => {
    const f = await project()
    const c = await card(f, 'refining')
    const before = await info(f, c)
    const drop = await slowAudit(`new.action = 'thread.question' and new.project_id = '${f.id}'`, 0.7)
    let moved: Awaited<ReturnType<typeof moveCard>>
    let asked: Awaited<ReturnType<typeof askQuestion>>
    try {
      asked = await (async () => {
        const asking = askQuestion(dbs[0]!, me(), f.slug, c, { body: 'Wait', toRoleId: f.qa, blocking: 'on' })
        await sleep(200)
        moved = await moveCard(dbs[1]!, f.slug, c, { to: 'awaiting-approval' })
        return asking
      })()
    } finally {
      await drop()
    }
    expect(asked).toMatchObject({ ok: true, value: { entry: before.counter + 1 } })
    expect(moved!).toEqual({ ok: false, reason: 'blocking-open', open: [{ number: before.counter + 1, kind: 'question' }] })
    const after = await info(f, c)
    expect(after.stage).toBe('refining')
    expect(after.version).toBe(before.version)
    expect(after.entries.map((e) => e.number)).toEqual([...before.entries.map((e) => e.number), before.counter + 1])
    const [m] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes where card_id = ${after.id}`
    expect(m!.n).toBe(before.entries.filter((e) => e.kind === 'handoff').length)
  })

  it('the move asked first holds the lock: it succeeds, and the question that waited gets the next number', async () => {
    const f = await project()
    const c = await card(f, 'refining')
    const before = await info(f, c)
    const drop = await slowAudit(`new.action = 'card.move' and new.project_id = '${f.id}'`, 0.7)
    let moved: Awaited<ReturnType<typeof moveCard>>
    let asked: Awaited<ReturnType<typeof askQuestion>>
    try {
      const moving = moveCard(dbs[0]!, f.slug, c, { to: 'awaiting-approval' })
      await sleep(200)
      asked = await askQuestion(dbs[1]!, me(), f.slug, c, { body: 'Late', toRoleId: f.qa, blocking: 'on' })
      moved = await moving
    } finally {
      await drop()
    }
    expect(moved).toMatchObject({ ok: true })
    expect(asked).toMatchObject({ ok: true, value: { entry: before.counter + 2 } })
    const after = await info(f, c)
    expect(after.stage).toBe('awaiting-approval')
    expect(after.entries.slice(-2).map((e) => [e.number, e.kind])).toEqual([[before.counter + 1, 'handoff'], [before.counter + 2, 'question']])
  })
})
