import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { createCard } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { openDecision, pickOption, removeEntryText, withdrawDecision } from '@/lib/threads/data'
import { decisionInput } from './decisions-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Decisions between real connections, in a throwaway database that COMMITS (like threads-data-race.test.ts): a trigger that
// sleeps in the audit insert (after the writes, before the commit) holds the first transaction open while the second one starts.
// Every thread write takes the project lock first, so the second one waits and then sees what the first one did. The deferred
// shape triggers also run for real here, at commit.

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
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pools = Array.from({ length: 3 }, () => postgres(box.url, { prepare: false, max: 1, onnotice: () => {} }))
  dbs = pools.map((p) => drizzle(p, { schema }))
  adminDb = drizzle(admin, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${auth}, 'Owner', 'decision-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

type Fixture = { id: string; slug: string; number: number; cardId: string; decision: number }

/** A project with one card whose thread has an open blocking Decision as entry 2. */
async function fixture(): Promise<Fixture> {
  const slug = `d${uid()}`
  const p = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!p.ok) throw new Error('could not create project')
  const c = await createCard(adminDb, { id: owner }, slug, { title: 'Seed', type: 'feature' })
  if (!c.ok) throw new Error('could not create card')
  const asked = await openDecision(adminDb, { id: owner }, slug, c.value.number, decisionInput({ blocking: true }))
  if (!asked.ok) throw new Error(`could not ask: ${JSON.stringify(asked)}`)
  const [card] = await admin<{ id: string }[]>`select id from public.cards where project_id = ${p.value.id} and number = ${c.value.number}`
  return { id: p.value.id, slug, number: c.value.number, cardId: card!.id, decision: asked.value.entry }
}

async function slowAudit(projectId: string, actions: string[]) {
  const name = `race_trg_${uid()}`
  const list = actions.map((a) => `'${a}'`).join(', ')
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row
      when (new.project_id = '${projectId}' and new.action in (${list})) execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

const outcome = (r: { ok: boolean; reason?: string }) => (r.ok ? 'ok' : r.reason!)

const decisionRow = async (f: Fixture) => {
  const [e] = await admin<{ closed_how: string | null; closed_option_id: string | null; closed_by_user_id: string | null; removed_at: Date | null }[]>`
    select closed_how, closed_option_id, closed_by_user_id, removed_at from public.card_entries where card_id = ${f.cardId} and number = ${f.decision}`
  return e!
}

describe('two writers at once on one Decision', () => {
  it('two picks at once: one wins, the other is told it was already decided, and one audit row is written', async () => {
    for (let i = 0; i < 3; i++) {
      const f = await fixture()
      const drop = await slowAudit(f.id, ['thread.pick'])
      let r: Awaited<ReturnType<typeof pickOption>>[]
      try {
        r = await Promise.all([
          pickOption(dbs[0]!, { id: owner }, f.slug, f.number, { decision: f.decision, option: 1 }),
          pickOption(dbs[1]!, { id: owner }, f.slug, f.number, { decision: f.decision, option: 2 }),
        ])
      } finally {
        await drop()
      }
      expect(r.map(outcome).sort()).toEqual(['already-closed', 'ok'])
      expect(r.find((x) => !x.ok)).toMatchObject({ reason: 'already-closed', what: 'decision', how: 'picked' })
      const winner = r.find((x) => x.ok)!
      const e = await decisionRow(f)
      expect(e.closed_how).toBe('picked')
      const [opt] = await admin<{ position: number }[]>`select position from public.card_decision_options where id = ${e.closed_option_id!}`
      expect(opt!.position).toBe(winner.ok ? winner.value.option : -1)
      expect(await admin`select 1 from public.audit_log where project_id = ${f.id} and action = 'thread.pick'`).toHaveLength(1)
    }
  })

  it('a pick racing a withdrawal: whichever comes first wins and the Decision is closed once', async () => {
    for (let i = 0; i < 4; i++) {
      const f = await fixture()
      const drop = await slowAudit(f.id, ['thread.pick', 'thread.decision_withdraw'])
      let r: { ok: boolean; reason?: string }[]
      try {
        const pick = pickOption(dbs[0]!, { id: owner }, f.slug, f.number, { decision: f.decision, option: 2 })
        const withdraw = withdrawDecision(dbs[1]!, { id: owner }, f.slug, f.number, f.decision)
        r = await Promise.all(i % 2 === 0 ? [pick, withdraw] : [withdraw, pick])
      } finally {
        await drop()
      }
      expect(r.map(outcome).sort()).toEqual(['already-closed', 'ok'])
      const e = await decisionRow(f)
      expect(['picked', 'withdrawn']).toContain(e.closed_how)
      expect(e.closed_option_id === null).toBe(e.closed_how === 'withdrawn')
    }
  })

  it('a pick racing the removal of its text: one closing, and the options end cleared or intact together with the text', async () => {
    for (let i = 0; i < 4; i++) {
      const f = await fixture()
      const drop = await slowAudit(f.id, ['thread.pick', 'thread.remove'])
      let r: { ok: boolean; reason?: string }[]
      try {
        const pick = pickOption(dbs[0]!, { id: owner }, f.slug, f.number, { decision: f.decision, option: 1 })
        const remove = removeEntryText(dbs[1]!, { id: owner }, f.slug, f.number, f.decision)
        r = await Promise.all(i % 2 === 0 ? [pick, remove] : [remove, pick])
      } finally {
        await drop()
      }
      const e = await decisionRow(f)
      const labels = await admin<{ label: string | null }[]>`
        select o.label from public.card_decision_options o join public.card_entries e on e.id = o.entry_id where e.card_id = ${f.cardId} and e.number = ${f.decision}`
      // A removal is always accepted (the owner, any state); a pick after it is refused, a pick before it is kept.
      expect(e.removed_at).not.toBeNull()
      expect(labels.every((l) => l.label === null)).toBe(true)
      expect(r.filter((x) => x.ok).length).toBeGreaterThanOrEqual(1)
      expect(['picked', 'withdrawn']).toContain(e.closed_how)
    }
  })
})

describe('the shape of a Decision at commit (the deferred triggers, for real)', () => {
  async function insertDecision(f: Fixture, options: { position: number; recommended: boolean }[], kind = 'decision') {
    const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${f.id} and key = 'approver'`
    return admin.begin(async (tx) => {
      const [c] = await tx<{ n: number }[]>`update public.cards set last_entry_number = last_entry_number + 1 where id = ${f.cardId} returning last_entry_number as n`
      const [e] = await tx<{ id: string }[]>`
        insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, addressed_role_id)
        values (${f.id}, ${f.cardId}, ${c!.n}, ${kind}, ${owner}, 'ctx', ${kind === 'decision' ? role!.id : null}) returning id`
      for (const o of options) {
        await tx`insert into public.card_decision_options (project_id, card_id, entry_id, position, label, trade_off, recommended)
                 values (${f.id}, ${f.cardId}, ${e!.id}, ${o.position}, 'l', 't', ${o.recommended})`
      }
    })
  }
  const failure = async (p: Promise<unknown>) => {
    try {
      await p
      return undefined
    } catch (e) {
      return { code: (e as { code?: string }).code, message: (e as Error).message }
    }
  }

  it('commits a Decision with 2 to 4 options and one recommended', async () => {
    const f = await fixture()
    expect(await failure(insertDecision(f, [{ position: 1, recommended: true }, { position: 2, recommended: false }]))).toBeUndefined()
    expect(await failure(insertDecision(f, [1, 2, 3, 4].map((p) => ({ position: p, recommended: p === 4 }))))).toBeUndefined()
  })

  it('refuses at commit a Decision with no options, one option, or none recommended, and leaves nothing behind', async () => {
    const f = await fixture()
    const before = (await admin<{ n: number }[]>`select count(*)::int as n from public.card_entries where card_id = ${f.cardId}`)[0]!.n
    const MESSAGE = 'a decision has 2 to 4 options and exactly one recommended'
    for (const options of [
      [],
      [{ position: 1, recommended: true }],
      [{ position: 1, recommended: false }, { position: 2, recommended: false }],
    ]) {
      expect(await failure(insertDecision(f, options))).toMatchObject({ code: '23514', message: MESSAGE })
    }
    const after = (await admin<{ n: number }[]>`select count(*)::int as n from public.card_entries where card_id = ${f.cardId}`)[0]!.n
    expect(after).toBe(before)
    const counter = (await admin<{ n: number }[]>`select last_entry_number as n from public.cards where id = ${f.cardId}`)[0]!.n
    expect(counter).toBe(before)
  })

  it('refuses at commit an option added by a LATER transaction to a Decision that exists, and leaves its options as they were', async () => {
    const f = await fixture()
    const [e] = await admin<{ id: string }[]>`select id from public.card_entries where card_id = ${f.cardId} and number = ${f.decision}`
    const add = admin.begin(async (tx) => {
      await tx`insert into public.card_decision_options (project_id, card_id, entry_id, position, label, trade_off, recommended) values (${f.id}, ${f.cardId}, ${e!.id}, 3, 'l', 't', false)`
    })
    expect(await failure(add)).toMatchObject({ code: '23514', message: 'card_decision_options belong to a decision entry' })
    expect((await admin`select 1 from public.card_decision_options where entry_id = ${e!.id}`).length).toBe(2)
  })

  it('refuses at commit an option on an entry that is not a Decision', async () => {
    const f = await fixture()
    expect(await failure(insertDecision(f, [{ position: 1, recommended: true }, { position: 2, recommended: false }], 'comment'))).toMatchObject({
      code: '23514',
      message: 'card_decision_options belong to a decision entry',
    })
  })
})
