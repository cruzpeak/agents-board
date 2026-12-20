import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, createCard } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { answerQuestion, askQuestion, postComment, removeEntryText, withdrawQuestion } from '@/lib/threads/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// The thread's writes between real connections, in a throwaway database (like threads-race.test.ts): a trigger that sleeps
// in the audit insert (after the writes, before the commit) holds the first transaction open while the second one starts.
// Every thread write takes the project lock first, so the second one waits and then sees what the first one did.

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
    values ('human', ${auth}, 'Owner', 'thread-owner', true) returning id`
  owner = o!.id
}, 60_000)

afterAll(async () => {
  for (const p of pools) await p.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

type Fixture = { id: string; slug: string; number: number; qa: string; cardId: string }

/** A project with one card whose thread has a blocking question to QA as entry 2. */
async function fixture(): Promise<Fixture> {
  const slug = `t${uid()}`
  const p = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!p.ok) throw new Error('could not create project')
  const c = await createCard(adminDb, { id: owner }, slug, { title: 'Seed', type: 'feature' })
  if (!c.ok) throw new Error('could not create card')
  const [role] = await admin<{ id: string }[]>`select id from public.project_roles where project_id = ${p.value.id} and key = 'qa'`
  const asked = await askQuestion(adminDb, { id: owner }, slug, c.value.number, { body: 'Ready?', toRoleId: role!.id, blocking: 'on' })
  if (!asked.ok) throw new Error('could not ask')
  const [card] = await admin<{ id: string }[]>`select id from public.cards where project_id = ${p.value.id} and number = ${c.value.number}`
  return { id: p.value.id, slug, number: c.value.number, qa: role!.id, cardId: card!.id }
}

/** A trigger that sleeps in the audit insert for the thread actions of one project. Returns the function that removes it. */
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

type Row = { number: number; kind: string; closed_how: string | null; closed_answer_entry_id: string | null; answers_entry_id: string | null; id: string }
async function thread(f: Fixture): Promise<{ rows: Row[]; counter: number }> {
  const rows = await admin<Row[]>`select id, number, kind, closed_how, closed_answer_entry_id, answers_entry_id from public.card_entries where card_id = ${f.cardId} order by number`
  const [c] = await admin<{ last_entry_number: number }[]>`select last_entry_number from public.cards where id = ${f.cardId}`
  return { rows, counter: c!.last_entry_number }
}

/** Numbers are 1..counter with no gap and no number twice. */
function expectNoGap(t: { rows: Row[]; counter: number }) {
  expect(t.rows.map((r) => r.number)).toEqual(Array.from({ length: t.counter }, (_, i) => i + 1))
}

describe('two writers at once on one thread', () => {
  it('two answers to one question: one wins, the other is refused cleanly, and the thread holds one answer', async () => {
    for (let i = 0; i < 3; i++) {
      const f = await fixture()
      const drop = await slowAudit(f.id, ['thread.answer'])
      try {
        const answer = (db: (typeof dbs)[number], body: string) => answerQuestion(db, { id: owner }, f.slug, f.number, { question: 2, body })
        const r = await Promise.all([answer(dbs[0]!, 'first'), answer(dbs[1]!, 'second')])
        expect(r.map(outcome).sort()).toEqual(['already-closed', 'ok'])
        expect(r.find((x) => !x.ok)).toMatchObject({ reason: 'already-closed', how: 'answered' })
      } finally {
        await drop()
      }
      const t = await thread(f)
      expectNoGap(t)
      const answers = t.rows.filter((r) => r.kind === 'answer')
      expect(answers).toHaveLength(1)
      const q = t.rows.find((r) => r.number === 2)!
      expect(q).toMatchObject({ closed_how: 'answered', closed_answer_entry_id: answers[0]!.id })
      expect(answers[0]!.answers_entry_id).toBe(q.id)
      expect(t.counter).toBe(3)
      const audits = await admin`select 1 from public.audit_log where project_id = ${f.id} and action = 'thread.answer'`
      expect(audits).toHaveLength(1) // the loser left no audit row
    }
  })

  it('an answer racing a withdrawal: whichever comes first wins, the other is refused, and the question is closed once', async () => {
    for (let i = 0; i < 4; i++) {
      const f = await fixture()
      const drop = await slowAudit(f.id, ['thread.answer', 'thread.withdraw'])
      let r: { ok: boolean; reason?: string }[]
      try {
        const answer = answerQuestion(dbs[0]!, { id: owner }, f.slug, f.number, { question: 2, body: 'yes' })
        const withdraw = withdrawQuestion(dbs[1]!, { id: owner }, f.slug, f.number, 2)
        r = await Promise.all(i % 2 === 0 ? [answer, withdraw] : [withdraw, answer])
      } finally {
        await drop()
      }
      expect(r.map(outcome).sort()).toEqual(['already-closed', 'ok'])
      const t = await thread(f)
      expectNoGap(t)
      const q = t.rows.find((x) => x.number === 2)!
      const answers = t.rows.filter((x) => x.kind === 'answer')
      if (q.closed_how === 'answered') {
        expect(answers).toHaveLength(1)
        expect(q.closed_answer_entry_id).toBe(answers[0]!.id)
      } else {
        expect(q.closed_how).toBe('withdrawn')
        expect(answers).toHaveLength(0) // the answer was refused before it was written, not left behind
        expect(q.closed_answer_entry_id).toBeNull()
      }
    }
  })

  it('an answer racing the removal of the question text: the removal withdraws it, so the answer is refused, or the answer comes first and the question stays answered', async () => {
    for (let i = 0; i < 4; i++) {
      const f = await fixture()
      const drop = await slowAudit(f.id, ['thread.answer', 'thread.remove'])
      let r: { ok: boolean; reason?: string }[]
      try {
        const answer = answerQuestion(dbs[0]!, { id: owner }, f.slug, f.number, { question: 2, body: 'yes' })
        const remove = removeEntryText(dbs[1]!, { id: owner }, f.slug, f.number, 2)
        r = await Promise.all(i % 2 === 0 ? [answer, remove] : [remove, answer])
      } finally {
        await drop()
      }
      const t = await thread(f)
      expectNoGap(t)
      const q = t.rows.find((x) => x.number === 2)!
      const [row] = await admin<{ body: string | null; removed_at: string | null }[]>`select body, removed_at from public.card_entries where id = ${q.id}`
      expect(row).toMatchObject({ body: null })
      expect(row!.removed_at).not.toBeNull()
      // The removal always succeeds (the owner may remove text of a closed question too); the answer succeeds only if it came first.
      expect(r.find((x) => !x.ok && x.reason !== 'already-closed')).toBeUndefined()
      if (t.rows.some((x) => x.kind === 'answer')) expect(q.closed_how).toBe('answered')
      else expect(q.closed_how).toBe('withdrawn')
    }
  })

  it('comments and a card change at once: every entry gets its own number, none is lost', async () => {
    const f = await fixture()
    const drop = await slowAudit(f.id, ['thread.comment', 'card.archive'])
    try {
      const r = await Promise.all([
        postComment(dbs[0]!, { id: owner }, f.slug, f.number, { body: 'one' }),
        postComment(dbs[1]!, { id: owner }, f.slug, f.number, { body: 'two' }),
        archiveCard(dbs[2]!, { id: owner }, f.slug, f.number),
      ])
      // The archive and the comments are decided one after the other under the project lock: a comment that comes
      // after the archive is refused, one that comes before it is written.
      expect(r.map((x) => (x.ok ? 'ok' : x.reason)).filter((x) => x !== 'ok' && x !== 'archived')).toEqual([])
      const t = await thread(f)
      expectNoGap(t)
      const written = r.filter((x, i) => i < 2 && x.ok).length
      expect(t.rows.filter((x) => x.kind === 'comment')).toHaveLength(written)
      expect(t.rows.filter((x) => x.kind === 'event')).toHaveLength(1)
    } finally {
      await drop()
    }
  })

  it('a comment whose audit insert fails leaves nothing behind: no entry, no tag, no number used', async () => {
    const f = await fixture()
    const name = `race_fail_${uid()}`
    await admin.unsafe(`
      create function public.${name}() returns trigger language plpgsql as $$ begin raise exception 'audit refused'; end $$;
      create trigger ${name} before insert on public.audit_log for each row
        when (new.project_id = '${f.id}' and new.action = 'thread.comment') execute function public.${name}();`)
    try {
      await expect(postComment(adminDb, { id: owner }, f.slug, f.number, { body: 'hello @qa' })).rejects.toThrow()
    } finally {
      await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
    }
    const t = await thread(f)
    expect(t.rows.map((r) => r.number)).toEqual([1, 2])
    expect(t.counter).toBe(2)
    const [tags] = await admin<{ n: number }[]>`select count(*)::int as n from public.card_entry_tags where project_id = ${f.id}`
    expect(tags!.n).toBe(0)
    expect((await postComment(adminDb, { id: owner }, f.slug, f.number, { body: 'again @qa' })).ok).toBe(true)
    expect((await thread(f)).rows.map((r) => r.number)).toEqual([1, 2, 3])
  })

  it('an answer whose audit insert fails leaves the question open and no answer behind', async () => {
    const f = await fixture()
    const name = `race_fail_${uid()}`
    await admin.unsafe(`
      create function public.${name}() returns trigger language plpgsql as $$ begin raise exception 'audit refused'; end $$;
      create trigger ${name} before insert on public.audit_log for each row
        when (new.project_id = '${f.id}' and new.action = 'thread.answer') execute function public.${name}();`)
    try {
      await expect(answerQuestion(adminDb, { id: owner }, f.slug, f.number, { question: 2, body: 'yes' })).rejects.toThrow()
    } finally {
      await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
    }
    const t = await thread(f)
    expect(t.rows.map((r) => [r.number, r.kind, r.closed_how])).toEqual([[1, 'handoff', null], [2, 'question', null]])
    expect(t.counter).toBe(2)
  })
})

describe('an agent writer', () => {
  it('a comment that waited for the lock is refused when the agent was disabled meanwhile: no entry, no number used', async () => {
    const f = await fixture()
    const [u] = await admin<{ id: string }[]>`
      insert into public.users (kind, display_name, handle, agent_kind) values ('agent', 'Bot', ${`bot${uid()}`}, 'grok') returning id`
    await admin`insert into public.project_members (project_id, user_id) values (${f.id}, ${u!.id})`
    const before = await thread(f)
    let pending: ReturnType<typeof postComment> | undefined
    await admin.begin(async (t) => {
      await t`select id from public.projects where id = ${f.id} for no key update`
      pending = postComment(dbs[0]!, { id: u!.id }, f.slug, f.number, { body: 'Too late' })
      await new Promise((r) => setTimeout(r, 500))
      await t`update public.users set disabled_at = now() where id = ${u!.id}`
    })
    expect(await pending!).toEqual({ ok: false, reason: 'not-found' })
    const after = await thread(f)
    expect(after.rows).toEqual(before.rows)
    expect(after.counter).toBe(before.counter)
  })
})

