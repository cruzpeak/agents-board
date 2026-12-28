import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerPost, messagesPost, questionsPost } from '@/lib/agent-api/handlers'
import { handleWith, type Op } from '@/lib/agent-api/frame'
import type { WriteOperation } from '@/lib/agent-api/write-frame'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import { createAgentToken, revokeAgentToken } from '@/lib/agent-tokens/data'
import { addCriterion, approveCard, createCard, moveCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent, disableUser, enableUser, setMemberRoles } from '@/lib/members/data'
import { dismissNotification, listInbox } from '@/lib/notifications/data'
import { createProject } from '@/lib/projects/data'
import { answerQuestion, askQuestion, openDecision, pickOption, removeEntryText, withdrawDecision, withdrawQuestion } from '@/lib/threads/data'
import { writeRequest } from './agent-api-support'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// Races of the notifications between real connections (task A8a). These commit, so they run in a throwaway database made for this
// run (tests/db/throwaway.ts); the main local database is never touched. A trigger that sleeps in the audit insert, which comes after
// the checks and before the commit, holds the window the locks must close wide open: with the sleep removed the races that need it
// do not reach the outcomes they assert (each asserts that both outcomes happened). Tokens and keys are throwaway values made for
// the run and never printed. The dismiss has no route yet (task A8b), so it runs through its data function here.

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
  pools = Array.from({ length: 10 }, open)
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

// ---------------------------------------------------------------------------------------------------------------- fixtures

type Agent = { userId: string; memberId: string; handle: string; token?: string; tokenId?: string }
type Proj = { slug: string; projectId: string; roles: Record<string, string>; card: number; agents: Record<string, Agent> }

/** A project with the named agents (each with the role keys given), the owner (Approver), and one complete card in Backlog. */
async function project(spec: Record<string, string[]>): Promise<Proj> {
  const slug = `r${uid()}`
  const r = await createProject(adminDb, { id: owner }, { name: 'Race', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  const roleRows = await admin<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${r.value.id}`
  const roles = Object.fromEntries(roleRows.map((x) => [x.key, x.id]))
  const agents: Record<string, Agent> = {}
  for (const [name, keys] of Object.entries(spec)) {
    const handle = `${name}-${uid()}`
    const added = await addAgent(adminDb, { id: owner }, slug, { displayName: name, handle, agentKind: 'grok', roleIds: keys.map((k) => roles[k]!) })
    if (!added.ok) throw new Error(`could not add ${name}: ${added.reason}`)
    agents[name] = { userId: added.value.userId, memberId: added.value.memberId, handle }
  }
  const card = await createCard(adminDb, { id: owner }, slug, {
    title: 'Card', type: 'feature', priority: 'medium', problem: 'p', technicalApproach: 't', testPlan: 'x', qaPlan: 'q', releaseNotes: 'r',
  })
  if (!card.ok) throw new Error('could not create card')
  const ac = await addCriterion(adminDb, { id: owner }, slug, card.value.number, 1, { text: 'AC' })
  if (!ac.ok) throw new Error('could not add criterion')
  return { slug, projectId: r.value.id, roles, card: card.value.number, agents }
}

async function tokenOf(p: Proj, name: string): Promise<string> {
  const a = p.agents[name]!
  const t = await createAgentToken(adminDb, { id: owner }, p.slug, a.memberId, { label: 'race' })
  if (!t.ok) throw new Error(`could not create token: ${t.reason}`)
  a.token = t.value.token.reveal()
  a.tokenId = t.value.tokenId
  return a.token
}

const postVia = <P>(db: DrizzleDb, name: WriteOperation, handler: Op<P>, path: string, params: P, token: string, body: unknown) =>
  handleWith(name, db as unknown as AuthDb & Db, writeRequest(path, { token, key: randomUUID(), body }), params, handler)
const askVia = (db: DrizzleDb, p: Proj, token: string, body: unknown) => postVia(db, 'ask-question', questionsPost, `/cards/${p.card}/questions`, { number: String(p.card) }, token, body)
const answerVia = (db: DrizzleDb, p: Proj, token: string, m: number, body: unknown) =>
  postVia(db, 'answer-question', answerPost, `/cards/${p.card}/questions/${m}/answer`, { number: String(p.card), entry: String(m) }, token, body)
const commentVia = (db: DrizzleDb, p: Proj, token: string, body: unknown) => postVia(db, 'post-comment', messagesPost, `/cards/${p.card}/messages`, { number: String(p.card) }, token, body)

type Outcome = { status: number; text: string } | { error: string }
async function outcome(pr: Promise<Response>): Promise<Outcome> {
  try {
    const res = await pr
    return { status: res.status, text: await res.text() }
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string }
    return { error: `ERR:${err.code ?? err.cause?.code ?? err.message}` }
  }
}
const statusOf = (o: Outcome) => ('status' in o ? o.status : o.error)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A settled promise as a plain value: a rejection becomes `REJECTED:<code>`, so a test can forbid it by pattern. */
const value = async <T>(pr: Promise<T>): Promise<T | string> => {
  try {
    return await pr
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string }
    return `REJECTED:${err.code ?? err.cause?.code ?? err.message}`
  }
}

/** `fn`'s value and how long it took, in milliseconds: a call that had to wait for the project lock shows it. */
async function timed<T>(fn: () => Promise<T>): Promise<{ r: T; ms: number }> {
  const started = Date.now()
  const r = await fn()
  return { r, ms: Date.now() - started }
}

async function slowAudit(action: string, seconds: number) {
  const name = `race_slow_${uid()}`
  await admin.unsafe(`
    create function public.${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger ${name} before insert on public.audit_log for each row when (new.action = '${action}') execute function public.${name}();`)
  return async () => {
    await admin.unsafe(`drop trigger ${name} on public.audit_log; drop function public.${name}();`)
  }
}

type Row = { user_id: string; cause: string; closed_how: string | null; number: number }
/** The notifications of the project, with the entry number. */
const rowsOf = (p: Proj) =>
  admin<Row[]>`
    select n.user_id, n.cause, n.closed_how, e.number from public.notifications n join public.card_entries e on e.id = n.entry_id
    where n.project_id = ${p.projectId} order by e.number, n.user_id`
const forEntry = async (p: Proj, entry: number) => (await rowsOf(p)).filter((r) => r.number === entry)
const userIdOf = (p: Proj, name: string) => p.agents[name]!.userId

/** The entry number of the newest question of the card. */
const newestQuestion = async (p: Proj) =>
  (await admin<{ n: number }[]>`select max(number) as n from public.card_entries where project_id = ${p.projectId} and kind = 'question'`)[0]!.n

// ---------------------------------------------------------------------------------------------------------------- the races

describe('the inbox is read without a lock', () => {
  it('listInbox returns while another transaction holds the project row FOR UPDATE, and writes nothing', async () => {
    const p = await project({ dev: ['developer'] })
    const asked = await askQuestion(adminDb, { id: owner }, p.slug, p.card, { body: 'Ready?', toUserId: userIdOf(p, 'dev') })
    expect(asked.ok).toBe(true)
    const holder = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let ready!: () => void
    const locked = new Promise<void>((resolve) => (ready = resolve))
    const done = holder.begin(async (tx) => {
      await tx`select id from public.projects where id = ${p.projectId} for update`
      ready()
      await held
    })
    try {
      await locked
      const before = (await rowsOf(p)).length
      const r = await Promise.race([listInbox(dbs[0]!, { id: userIdOf(p, 'dev') }, p.slug, { limit: 10 }), wait(3000).then(() => 'blocked' as const)])
      expect(r).not.toBe('blocked')
      expect(r).toMatchObject({ ok: true, value: { openCount: 1 } })
      expect((await rowsOf(p)).length).toBe(before)
    } finally {
      release()
      await done
      await holder.end()
    }
  })
})

describe('two answers to one question at once', () => {
  it('the owner (browser) and an agent (API): one wins, the question\'s items close once, acted only for the winner (10 rounds)', async () => {
    const p = await project({ devA: ['developer'], devB: ['developer'] })
    const token = await tokenOf(p, 'devA')
    const drop = await slowAudit('thread.answer', 0.05)
    const seen = { apiWon: 0, ownerWon: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const asked = await askQuestion(adminDb, { id: owner }, p.slug, p.card, { body: `Round ${round}`, toRoleId: p.roles.developer })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const ownerDelay = round % 2 === 0 ? 0 : 25
        const apiDelay = round % 2 === 0 ? 25 : 0
        const [{ r: browser, ms: browserMs }, { r: api, ms: apiMs }] = await Promise.all([
          wait(ownerDelay).then(() => timed(() => value(answerQuestion(dbs[0]!, { id: owner }, p.slug, p.card, { question: m, body: 'From the owner' })))),
          wait(apiDelay).then(() => timed(() => outcome(answerVia(dbs[1]!, p, token, m, { body: 'From devA' })))),
        ])
        // The later of the two had to wait for the project lock the first held during its sleeping audit insert (50 ms): the window
        // was really open. Without the sleep neither waits.
        expect(Math.max(browserMs, apiMs), `round ${round}: the window was not open`).toBeGreaterThanOrEqual(25)
        const browserOk = typeof browser === 'object' && browser.ok
        const apiOk = statusOf(api) === 201
        expect([browserOk, apiOk].filter(Boolean), `round ${round}: ${JSON.stringify([browser, statusOf(api)])}`).toHaveLength(1)
        if (!apiOk) expect(statusOf(api)).toBe(409)
        const rows = (await forEntry(p, m)).filter((r) => r.cause === 'question')
        expect(rows).toHaveLength(2)
        expect(rows.every((r) => r.closed_how !== null)).toBe(true)
        const acted = rows.filter((r) => r.closed_how === 'acted')
        if (apiOk) {
          seen.apiWon += 1
          expect(acted.map((r) => r.user_id)).toEqual([userIdOf(p, 'devA')])
          expect(rows.find((r) => r.user_id === userIdOf(p, 'devB'))!.closed_how).toBe('obsolete')
        } else {
          seen.ownerWon += 1
          expect(acted).toHaveLength(0)
        }
      }
    } finally {
      await drop()
    }
    process.stdout.write(`two answers over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.apiWon).toBeGreaterThan(0)
    expect(seen.ownerWon).toBeGreaterThan(0)
  }, 120_000)
})

describe('a dismiss and the answer that closes the same item at once', () => {
  it('the item ends closed once, dismissed or obsolete, and neither call fails (10 rounds)', async () => {
    const p = await project({ dev: ['developer'] })
    const dev = userIdOf(p, 'dev')
    const drops = [await slowAudit('thread.answer', 0.05), await slowAudit('notification.dismiss', 0.05)]
    const seen = { dismissedFirst: 0, answeredFirst: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const asked = await askQuestion(adminDb, { id: owner }, p.slug, p.card, { body: `Round ${round}`, toUserId: dev })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const [{ r: dismissed, ms: dismissMs }, { r: answered, ms: answerMs }] = await Promise.all([
          wait(round % 2 === 0 ? 0 : 25).then(() => timed(() => value(dismissNotification(dbs[0]!, { id: dev }, p.slug, p.card, m)))),
          wait(round % 2 === 0 ? 25 : 0).then(() => timed(() => value(answerQuestion(dbs[1]!, { id: owner }, p.slug, p.card, { question: m, body: 'Answer' })))),
        ])
        // The one that started second waited for the lock the first held (50 ms sleep): the window was open.
        expect(round % 2 === 0 ? answerMs : dismissMs, `round ${round}: the window was not open`).toBeGreaterThanOrEqual(20)
        expect(JSON.stringify([dismissed, answered]), `round ${round}`).not.toMatch(/REJECTED|40P01/)
        expect(answered).toMatchObject({ ok: true })
        expect(dismissed).toMatchObject({ ok: true })
        const rows = (await forEntry(p, m)).filter((r) => r.cause === 'question')
        expect(rows).toHaveLength(1)
        const how = rows[0]!.closed_how
        expect(['dismissed', 'obsolete']).toContain(how)
        const result = (dismissed as { value: { changed: boolean; closedHow: string } }).value
        // What the dismiss was told is what the row says.
        expect(result.closedHow).toBe(how)
        expect(result.changed).toBe(how === 'dismissed')
        if (how === 'dismissed') seen.dismissedFirst += 1
        else seen.answeredFirst += 1
      }
    } finally {
      for (const d of drops) await d()
    }
    process.stdout.write(`dismiss against answer over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.dismissedFirst).toBeGreaterThan(0)
    expect(seen.answeredFirst).toBeGreaterThan(0)
  }, 120_000)
})

describe('two comments tagging one agent at once', () => {
  it('leave one open tag item (5 rounds)', async () => {
    const p = await project({ target: ['developer'], a: ['product'], b: ['product'] })
    const [ta, tb] = [await tokenOf(p, 'a'), await tokenOf(p, 'b')]
    const target = userIdOf(p, 'target')
    const drop = await slowAudit('thread.comment', 0.1)
    try {
      for (let round = 0; round < 5; round++) {
        const [{ r: x, ms: xMs }, { r: y, ms: yMs }] = await Promise.all([
          timed(() => outcome(commentVia(dbs[0]!, p, ta, { body: `one @${p.agents.target!.handle}` }))),
          timed(() => outcome(commentVia(dbs[1]!, p, tb, { body: `two @${p.agents.target!.handle}` }))),
        ])
        expect(Math.max(xMs, yMs), `round ${round}: the window was not open`).toBeGreaterThanOrEqual(90)
        expect([statusOf(x), statusOf(y)], `round ${round}`).toEqual([201, 201])
        const open = (await rowsOf(p)).filter((r) => r.user_id === target && r.cause === 'tag' && r.closed_how === null)
        expect(open, `round ${round}`).toHaveLength(1)
        // Reset: the next round starts with no open item.
        await admin`update public.notifications set closed_at = now(), closed_how = 'dismissed' where user_id = ${target} and closed_at is null`
      }
    } finally {
      await drop()
    }
  }, 120_000)
})

describe('a question by handle against the disable of its addressee', () => {
  it('either the addressee has the item (the question came first) or the question is bad-addressee (the disable came first); no deadlock (10 rounds)', async () => {
    const p = await project({ asker: ['product'], b: ['approver'] })
    const token = await tokenOf(p, 'asker')
    const b = p.agents.b!
    const drop = await slowAudit('thread.question', 0.2)
    const seen = { item: 0, refused: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const questionFirst = round % 2 === 0
        // Question first: the question holds the project lock (the sleeping audit) when the disable arrives, which waits for it.
        // Disable first: the disable commits at once, the enable comes much later, and the question comes in between.
        let disableMs = 0
        const [asked, toggled] = await Promise.all([
          wait(questionFirst ? 0 : 150).then(() => outcome(askVia(dbs[0]!, p, token, { body: `Hello @${b.handle}`, to: { user: b.handle } }))),
          (async () => {
            await wait(questionFirst ? 80 : 0)
            const started = Date.now()
            const d = await disableUser(dbs[1]!, { id: owner }, b.userId)
            disableMs = Date.now() - started
            if (!questionFirst) await wait(900)
            const e = await enableUser(dbs[1]!, { id: owner }, b.userId)
            return [d.ok ? 'ok' : d.reason, e.ok ? 'ok' : e.reason]
          })().then((v) => value(Promise.resolve(v))),
        ])
        expect(JSON.stringify([asked, toggled]), `round ${round}`).not.toMatch(/40P01|REJECTED|ERR:/)
        const status = statusOf(asked)
        expect([201, 422], `round ${round}`).toContain(status)
        // Question first: the disable arrived while the question held the project lock (its sleeping audit insert) and waited for it.
        if (questionFirst) expect(disableMs, `round ${round}: the window was not open`).toBeGreaterThanOrEqual(60)
        const items = (await rowsOf(p)).filter((r) => r.user_id === b.userId && r.cause === 'question')
        const open = items.filter((r) => r.closed_how === null)
        if (status === 201) {
          seen.item += 1
          expect(open.length, `round ${round}`).toBeGreaterThan(0)
        } else {
          seen.refused += 1
        }
        await admin`update public.users set disabled_at = null where id = ${b.userId}`
        await admin`update public.notifications set closed_at = now(), closed_how = 'dismissed' where closed_at is null`
      }
    } finally {
      await drop()
    }
    process.stdout.write(`ask against disable over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.item).toBeGreaterThan(0)
    expect(seen.refused).toBeGreaterThan(0)
  }, 120_000)
})

describe('a question to a role against a member being given that role', () => {
  it('the member has the item only when the role change committed first; no deadlock (10 rounds)', async () => {
    const p = await project({ asker: ['product'], c: ['qa'] })
    const token = await tokenOf(p, 'asker')
    const c = p.agents.c!
    const drop = await slowAudit('thread.question', 0.25)
    const seen = { item: 0, none: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const questionFirst = round % 2 === 0
        let changeMs = 0
        const [asked, changed] = await Promise.all([
          wait(questionFirst ? 0 : 400).then(() => outcome(askVia(dbs[0]!, p, token, { body: `Round ${round}`, to: { role: 'developer' } }))),
          (async () => {
            await wait(questionFirst ? 100 : 0)
            const started = Date.now()
            const r = await setMemberRoles(dbs[1]!, { id: owner }, p.slug, c.memberId, [p.roles.qa!, p.roles.developer!])
            changeMs = Date.now() - started
            return r.ok ? 'ok' : r.reason
          })().then((v) => value(Promise.resolve(v))),
        ])
        expect(JSON.stringify([asked, changed]), `round ${round}`).not.toMatch(/40P01|REJECTED|ERR:/)
        expect(statusOf(asked), `round ${round}`).toBe(201)
        expect(changed).toBe('ok')
        // Question first: the role change arrived while the question held the project lock and waited for it.
        if (questionFirst) expect(changeMs, `round ${round}: the window was not open`).toBeGreaterThanOrEqual(80)
        const m = await newestQuestion(p)
        const has = (await forEntry(p, m)).some((r) => r.user_id === c.userId)
        // Recipients are fixed when the question is written: C has it only if it already held the role then.
        expect(has, `round ${round}`).toBe(!questionFirst)
        if (has) seen.item += 1
        else seen.none += 1
        await setMemberRoles(adminDb, { id: owner }, p.slug, c.memberId, [p.roles.qa!])
      }
    } finally {
      await drop()
    }
    process.stdout.write(`question against role change over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.item).toBeGreaterThan(0)
    expect(seen.none).toBeGreaterThan(0)
  }, 120_000)
})

describe('a move against the dismiss of the previous handoff item', () => {
  it('ends with exactly one open handoff item for the holder (10 rounds)', async () => {
    const p = await project({ dev: ['developer'] })
    const dev = userIdOf(p, 'dev')
    // Approval puts the card in Ready and tells the Developer role.
    await admin`update public.cards set stage_id = (select id from public.project_stages where project_id = ${p.projectId} and key = 'awaiting-approval') where project_id = ${p.projectId} and number = ${p.card}`
    const base = (await admin<{ version: number }[]>`select version from public.cards where project_id = ${p.projectId} and number = ${p.card}`)[0]!.version
    const approved = await approveCard(adminDb, { id: owner }, p.slug, p.card, base)
    expect(approved.ok, JSON.stringify(approved)).toBe(true)
    const drop = await slowAudit('card.move', 0.05)
    const seen = { dismissedFirst: 0, movedFirst: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const from = round % 2 === 0 ? 'ready' : 'in-development'
        const to = round % 2 === 0 ? 'in-development' : 'ready'
        const item = (await admin<{ number: number }[]>`
          select e.number from public.notifications n join public.card_entries e on e.id = n.entry_id
          where n.user_id = ${dev} and n.cause = 'handoff' and n.closed_at is null`)[0]!
        const [{ r: dismissed, ms: dismissMs }, { r: moved, ms: moveMs }] = await Promise.all([
          wait(round % 4 < 2 ? 0 : 25).then(() => timed(() => value(dismissNotification(dbs[0]!, { id: dev }, p.slug, p.card, item.number)))),
          wait(round % 4 < 2 ? 25 : 0).then(() => timed(() => value(moveCard(dbs[1]!, { id: owner }, p.slug, p.card, { from, to })))),
        ])
        // When the move starts first, the dismiss arrives while the move holds the lock (its sleeping audit insert, 50 ms) and waits.
        if (round % 4 >= 2) expect(dismissMs, `round ${round}: the window was not open`).toBeGreaterThanOrEqual(20)
        void moveMs
        expect(JSON.stringify([dismissed, moved]), `round ${round}`).not.toMatch(/REJECTED|40P01/)
        expect(moved).toMatchObject({ ok: true })
        const result = (dismissed as { value: { changed: boolean } }).value
        if (result.changed) seen.dismissedFirst += 1
        else seen.movedFirst += 1
        const open = (await rowsOf(p)).filter((r) => r.user_id === dev && r.cause === 'handoff' && r.closed_how === null)
        expect(open, `round ${round}`).toHaveLength(1)
      }
    } finally {
      await drop()
    }
    process.stdout.write(`move against dismiss over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.dismissedFirst).toBeGreaterThan(0)
    expect(seen.movedFirst).toBeGreaterThan(0)
  }, 120_000)
})

// Decision 49 (task A8e): the owner withdraws an agent's question or Decision, and the agent that asked is told. The three races
// below put that write against the writes that also close the same entry, and against the disable of the asker.
describe('a withdrawal against the answer that closes the same question (task A8e)', () => {
  it('one wins; the asker has one withdrawn item or one answer item for it, never both, never neither (10 rounds)', async () => {
    const p = await project({ asker: ['developer'], addressee: ['developer'] })
    const token = await tokenOf(p, 'addressee')
    const asker = userIdOf(p, 'asker')
    const drops = [await slowAudit('thread.withdraw', 0.05), await slowAudit('thread.answer', 0.05)]
    const seen = { withdrawn: 0, answered: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const asked = await askQuestion(adminDb, { id: asker }, p.slug, p.card, { body: `Round ${round}`, toUserId: userIdOf(p, 'addressee') })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const [{ r: withdrew, ms: withdrawMs }, { r: api, ms: apiMs }] = await Promise.all([
          wait(round % 2 === 0 ? 0 : 25).then(() => timed(() => value(withdrawQuestion(dbs[0]!, { id: owner }, p.slug, p.card, m)))),
          wait(round % 2 === 0 ? 25 : 0).then(() => timed(() => outcome(answerVia(dbs[1]!, p, token, m, { body: 'An answer' })))),
        ])
        expect(Math.max(withdrawMs, apiMs), `round ${round}: the window was not open`).toBeGreaterThanOrEqual(25)
        expect(JSON.stringify([withdrew, statusOf(api)]), `round ${round}`).not.toMatch(/REJECTED|40P01|23505|ERR:/)
        const withdrawOk = typeof withdrew === 'object' && withdrew.ok
        const apiOk = statusOf(api) === 201
        expect([withdrawOk, apiOk].filter(Boolean), `round ${round}: ${JSON.stringify([withdrew, statusOf(api)])}`).toHaveLength(1)
        if (!withdrawOk) expect(withdrew).toMatchObject({ ok: false, reason: 'already-closed' })
        if (!apiOk) expect(statusOf(api)).toBe(409)
        const [closed] = await admin<{ closed_how: string }[]>`select closed_how from public.card_entries where project_id = ${p.projectId} and number = ${m}`
        const answers = await admin`select 1 from public.card_entries where project_id = ${p.projectId} and answers_entry_id = (select id from public.card_entries where project_id = ${p.projectId} and number = ${m})`
        const mine = (await rowsOf(p)).filter((r) => r.user_id === asker && r.cause !== 'question')
        const onQuestion = mine.filter((r) => r.number === m)
        if (withdrawOk) {
          seen.withdrawn += 1
          expect(closed!.closed_how).toBe('withdrawn')
          expect(answers).toHaveLength(0)
          expect(onQuestion.map((r) => `${r.cause}:${r.closed_how}`)).toEqual(['withdrawn:null'])
          expect(mine.filter((r) => r.cause === 'answer' && r.number > m)).toHaveLength(0)
        } else {
          seen.answered += 1
          expect(closed!.closed_how).toBe('answered')
          expect(answers).toHaveLength(1)
          expect(onQuestion).toEqual([])
          const answerRows = mine.filter((r) => r.cause === 'answer' && r.number > m)
          expect(answerRows).toHaveLength(1)
          expect(answerRows[0]).toMatchObject({ cause: 'answer', closed_how: null })
        }
      }
    } finally {
      for (const d of drops) await d()
    }
    process.stdout.write(`withdrawal against answer over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.withdrawn).toBeGreaterThan(0)
    expect(seen.answered).toBeGreaterThan(0)
  }, 120_000)
})

describe('a withdrawal against the pick that closes the same Decision (task A8e)', () => {
  it('one wins; the asker has exactly one row for the Decision, decision_picked or withdrawn to match (10 rounds)', async () => {
    const p = await project({ asker: ['developer'] })
    const asker = userIdOf(p, 'asker')
    const drops = [await slowAudit('thread.pick', 0.05), await slowAudit('thread.decision_withdraw', 0.05)]
    const seen = { picked: 0, withdrawn: 0 }
    const options = [
      { label: 'Ship it now', tradeOff: 'Fast' },
      { label: 'Wait a day', tradeOff: 'Safer' },
    ]
    try {
      for (let round = 0; round < 10; round++) {
        const opened = await openDecision(adminDb, { id: asker }, p.slug, p.card, { context: `Round ${round}`, blocking: false, options, recommended: 2 })
        if (!opened.ok) throw new Error(`could not open a Decision: ${opened.reason}`)
        const m = opened.value.entry
        const [{ r: picked, ms: pickMs }, { r: withdrew, ms: withdrawMs }] = await Promise.all([
          wait(round % 2 === 0 ? 0 : 25).then(() => timed(() => value(pickOption(dbs[0]!, { id: owner }, p.slug, p.card, { decision: m, option: 1 })))),
          wait(round % 2 === 0 ? 25 : 0).then(() => timed(() => value(withdrawDecision(dbs[1]!, { id: owner }, p.slug, p.card, m)))),
        ])
        expect(Math.max(pickMs, withdrawMs), `round ${round}: the window was not open`).toBeGreaterThanOrEqual(25)
        expect(JSON.stringify([picked, withdrew]), `round ${round}`).not.toMatch(/REJECTED|40P01|23505/)
        const pickOk = typeof picked === 'object' && picked.ok
        const withdrawOk = typeof withdrew === 'object' && withdrew.ok
        expect([pickOk, withdrawOk].filter(Boolean), `round ${round}: ${JSON.stringify([picked, withdrew])}`).toHaveLength(1)
        expect(pickOk ? withdrew : picked).toMatchObject({ ok: false, reason: 'already-closed' })
        const rows = (await forEntry(p, m)).filter((r) => r.user_id === asker)
        expect(rows, `round ${round}`).toHaveLength(1)
        const [closed] = await admin<{ closed_how: string }[]>`select closed_how from public.card_entries where project_id = ${p.projectId} and number = ${m}`
        expect(closed!.closed_how).toBe(pickOk ? 'picked' : 'withdrawn')
        expect(rows[0]).toMatchObject({ cause: pickOk ? 'decision_picked' : 'withdrawn', closed_how: null })
        if (pickOk) seen.picked += 1
        else seen.withdrawn += 1
      }
    } finally {
      for (const d of drops) await d()
    }
    process.stdout.write(`withdrawal against pick over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.picked).toBeGreaterThan(0)
    expect(seen.withdrawn).toBeGreaterThan(0)
  }, 120_000)
})

describe('removing the text against the withdrawal of the same open question (decision 55)', () => {
  it('both orders: the asker ends with exactly one withdrawn item for it, open (10 rounds)', async () => {
    const p = await project({ asker: ['developer'], addressee: ['developer'] })
    const asker = userIdOf(p, 'asker')
    const drops = [await slowAudit('thread.remove', 0.05), await slowAudit('thread.withdraw', 0.05)]
    const seen = { removalFirst: 0, withdrawalFirst: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const asked = await askQuestion(adminDb, { id: asker }, p.slug, p.card, { body: `Round ${round}`, toUserId: userIdOf(p, 'addressee') })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const [{ r: removed, ms: removeMs }, { r: withdrew, ms: withdrawMs }] = await Promise.all([
          wait(round % 2 === 0 ? 0 : 25).then(() => timed(() => value(removeEntryText(dbs[0]!, { id: owner }, p.slug, p.card, m)))),
          wait(round % 2 === 0 ? 25 : 0).then(() => timed(() => value(withdrawQuestion(dbs[1]!, { id: owner }, p.slug, p.card, m)))),
        ])
        expect(Math.max(removeMs, withdrawMs), `round ${round}: the window was not open`).toBeGreaterThanOrEqual(25)
        expect(JSON.stringify([removed, withdrew]), `round ${round}`).not.toMatch(/REJECTED|40P01|23505/)
        // The removal always succeeds (it removes the text of a withdrawn question too); the withdrawal succeeds or finds it closed.
        expect(removed, `round ${round}`).toMatchObject({ ok: true })
        const withdrewOk = typeof withdrew === 'object' && withdrew.ok
        if (!withdrewOk) expect(withdrew).toMatchObject({ ok: false, reason: 'already-closed' })
        if (withdrewOk) seen.withdrawalFirst += 1
        else seen.removalFirst += 1
        const rows = (await forEntry(p, m)).filter((r) => r.user_id === asker)
        expect(rows.map((r) => `${r.cause}:${r.closed_how}`), `round ${round}`).toEqual(['withdrawn:null'])
        const [closed] = await admin<{ closed_how: string }[]>`select closed_how from public.card_entries where project_id = ${p.projectId} and number = ${m}`
        expect(closed!.closed_how).toBe('withdrawn')
      }
    } finally {
      for (const d of drops) await d()
    }
    process.stdout.write(`removal against withdrawal over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.removalFirst).toBeGreaterThan(0)
    expect(seen.withdrawalFirst).toBeGreaterThan(0)
  }, 120_000)
})

describe('removing the text against the answer that closes the same open question (decision 55)', () => {
  it('either the answer wins (no withdrawn item, the asker has its answer) or the removal wins (exactly one withdrawn item); never both, never neither (10 rounds)', async () => {
    const p = await project({ asker: ['developer'], addressee: ['developer'] })
    const token = await tokenOf(p, 'addressee')
    const asker = userIdOf(p, 'asker')
    const drops = [await slowAudit('thread.remove', 0.05), await slowAudit('thread.answer', 0.05)]
    const seen = { answered: 0, removed: 0 }
    try {
      for (let round = 0; round < 10; round++) {
        const asked = await askQuestion(adminDb, { id: asker }, p.slug, p.card, { body: `Round ${round}`, toUserId: userIdOf(p, 'addressee') })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const [{ r: removed, ms: removeMs }, { r: api, ms: apiMs }] = await Promise.all([
          wait(round % 2 === 0 ? 0 : 25).then(() => timed(() => value(removeEntryText(dbs[0]!, { id: owner }, p.slug, p.card, m)))),
          wait(round % 2 === 0 ? 25 : 0).then(() => timed(() => outcome(answerVia(dbs[1]!, p, token, m, { body: 'An answer' })))),
        ])
        expect(Math.max(removeMs, apiMs), `round ${round}: the window was not open`).toBeGreaterThanOrEqual(25)
        expect(JSON.stringify([removed, statusOf(api)]), `round ${round}`).not.toMatch(/REJECTED|40P01|23505|ERR:/)
        expect(removed, `round ${round}`).toMatchObject({ ok: true })
        const apiOk = statusOf(api) === 201
        if (!apiOk) expect(statusOf(api)).toBe(409)
        const mine = (await rowsOf(p)).filter((r) => r.user_id === asker)
        const withdrawnRows = mine.filter((r) => r.cause === 'withdrawn' && r.number === m)
        const answerRows = mine.filter((r) => r.cause === 'answer')
        const [row] = await admin<{ closed_how: string }[]>`select closed_how from public.card_entries where project_id = ${p.projectId} and number = ${m}`
        if (apiOk) {
          seen.answered += 1
          expect(row!.closed_how).toBe('answered')
          expect(withdrawnRows).toHaveLength(0)
          expect(answerRows.filter((r) => r.number > m && r.closed_how === null).length).toBeGreaterThan(0)
        } else {
          seen.removed += 1
          expect(row!.closed_how).toBe('withdrawn')
          expect(withdrawnRows.map((r) => r.closed_how)).toEqual([null])
        }
      }
    } finally {
      for (const d of drops) await d()
    }
    process.stdout.write(`removal against answer over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.answered).toBeGreaterThan(0)
    expect(seen.removed).toBeGreaterThan(0)
  }, 120_000)
})

describe('a withdrawal against the disable of the asker (task A8e)', () => {
  it('the asker has the item only when the withdrawal committed first; no deadlock (10 rounds, both orders)', async () => {
    // The asker holds Approver: that is what makes `disableUser` take the project lock (it locks the projects where the agent
    // holds the Approver role, `lib/members/data.ts`), so the two writes are ordered and the window below can be opened.
    const p = await project({ asker: ['developer', 'approver'], addressee: ['developer'] })
    const asker = p.agents.asker!
    const seen = { item: 0, none: 0 }
    // Warm up the two connections with the calls of the rounds, so a cold first round does not start later than its window.
    const warm = await askQuestion(adminDb, { id: asker.userId }, p.slug, p.card, { body: 'Warm up', toUserId: userIdOf(p, 'addressee') })
    if (!warm.ok) throw new Error('could not ask')
    expect(await withdrawQuestion(dbs[0]!, { id: owner }, p.slug, p.card, warm.value.entry)).toMatchObject({ ok: true })
    expect(await disableUser(dbs[1]!, { id: owner }, asker.userId)).toMatchObject({ ok: true })
    expect(await enableUser(dbs[1]!, { id: owner }, asker.userId)).toMatchObject({ ok: true })
    const drop = await slowAudit('thread.withdraw', 0.2)
    try {
      for (let round = 0; round < 10; round++) {
        const asked = await askQuestion(adminDb, { id: asker.userId }, p.slug, p.card, { body: `Round ${round}`, toUserId: userIdOf(p, 'addressee') })
        if (!asked.ok) throw new Error('could not ask')
        const m = asked.value.entry
        const withdrawalFirst = round % 2 === 0
        // Withdrawal first: it holds the project lock (the sleeping audit) when the disable arrives, which waits for it.
        // Disable first: the disable commits at once, the enable comes much later, and the withdrawal comes in between.
        let disableMs = 0
        const [withdrew, toggled] = await Promise.all([
          wait(withdrawalFirst ? 0 : 150).then(() => value(withdrawQuestion(dbs[0]!, { id: owner }, p.slug, p.card, m))),
          (async () => {
            await wait(withdrawalFirst ? 80 : 0)
            const started = Date.now()
            const d = await disableUser(dbs[1]!, { id: owner }, asker.userId)
            disableMs = Date.now() - started
            if (!withdrawalFirst) await wait(900)
            const e = await enableUser(dbs[1]!, { id: owner }, asker.userId)
            return [d.ok ? 'ok' : d.reason, e.ok ? 'ok' : e.reason]
          })().then((v) => value(Promise.resolve(v))),
        ])
        expect(JSON.stringify([withdrew, toggled]), `round ${round}`).not.toMatch(/40P01|REJECTED|ERR:/)
        expect(withdrew, `round ${round}`).toMatchObject({ ok: true })
        if (withdrawalFirst) expect(disableMs, `round ${round}: the window was not open`).toBeGreaterThanOrEqual(60)
        const has = (await forEntry(p, m)).some((r) => r.user_id === asker.userId && r.cause === 'withdrawn')
        expect(has, `round ${round}`).toBe(withdrawalFirst)
        if (has) seen.item += 1
        else seen.none += 1
        await admin`update public.users set disabled_at = null where id = ${asker.userId}`
      }
    } finally {
      await drop()
    }
    process.stdout.write(`withdrawal against disable over 10 rounds: ${JSON.stringify(seen)}\n`)
    expect(seen.item).toBeGreaterThan(0)
    expect(seen.none).toBeGreaterThan(0)
  }, 120_000)
})

describe('no deadlock, with notifications in the mix', () => {
  it('20 rounds: a question to a role, a comment with tags, a move, an answer, a dismiss, the disable and enable of a recipient, a role change of another, and a revocation', async () => {
    const p = await project({ asker: ['product'], tagger: ['product'], devC: ['developer'], devD: ['qa'], dev: ['developer'], victim: ['product'] })
    const asker = await tokenOf(p, 'asker')
    const tagger = await tokenOf(p, 'tagger')
    const drops = [await slowAudit('thread.question', 0.05), await slowAudit('thread.comment', 0.05), await slowAudit('thread.answer', 0.05), await slowAudit('card.move', 0.05)]
    const seen: Record<string, number> = {}
    const tally = (name: string, o: Outcome | string | { ok: boolean; reason?: string }) => {
      const key = typeof o === 'string' ? o : 'ok' in o ? (o.ok ? 'ok' : (o.reason ?? 'refused')) : String(statusOf(o))
      seen[`${name} ${key}`] = (seen[`${name} ${key}`] ?? 0) + 1
    }
    const backlog = (await admin<{ id: string }[]>`select id from public.project_stages where project_id = ${p.projectId} and key = 'backlog'`)[0]!.id
    try {
      for (let round = 0; round < 20; round++) {
        // A question to answer in the round (by the owner, in the browser) and an item to dismiss.
        const toAnswer = await askQuestion(adminDb, { id: owner }, p.slug, p.card, { body: `A ${round}`, toRoleId: p.roles.developer })
        if (!toAnswer.ok) throw new Error('could not ask')
        const victimToken = await tokenOf(p, 'victim')
        const extra = await askQuestion(adminDb, { id: owner }, p.slug, p.card, { body: `B ${round}`, toUserId: userIdOf(p, 'devC') })
        if (!extra.ok) throw new Error('could not ask')
        // An agent's question that the owner withdraws in the round (decision 49: the agent is told, unless it is disabled then).
        const byAgent = await askQuestion(adminDb, { id: userIdOf(p, 'dev') }, p.slug, p.card, { body: `C ${round}`, toUserId: userIdOf(p, 'devD') })
        if (!byAgent.ok) throw new Error('could not ask')
        await admin`update public.cards set stage_id = ${backlog} where project_id = ${p.projectId} and number = ${p.card}`
        const delay = (ms: number) => wait((round * 7) % ms)
        const settled = await Promise.all([
          outcome(askVia(dbs[0]!, p, asker, { body: `Q ${round}`, to: { role: 'developer' } })),
          outcome(commentVia(dbs[1]!, p, tagger, { body: `@developer @${p.agents.devC!.handle} @qa round ${round}` })),
          delay(60).then(() => value(moveCard(dbs[2]!, { id: owner }, p.slug, p.card, { from: 'backlog', to: 'refining' }))),
          delay(40).then(() => value(answerQuestion(dbs[3]!, { id: owner }, p.slug, p.card, { question: toAnswer.value.entry, body: 'Answer' }))),
          delay(50).then(() => value(dismissNotification(dbs[4]!, { id: userIdOf(p, 'devC') }, p.slug, p.card, extra.value.entry))),
          (async () => {
            await delay(30)
            const d = await disableUser(dbs[5]!, { id: owner }, userIdOf(p, 'devC'))
            const e = await enableUser(dbs[5]!, { id: owner }, userIdOf(p, 'devC'))
            return [d.ok ? 'ok' : d.reason, e.ok ? 'ok' : e.reason]
          })().then((v) => value(Promise.resolve(v))),
          (async () => {
            await delay(20)
            const down = await setMemberRoles(dbs[6]!, { id: owner }, p.slug, p.agents.devD!.memberId, [p.roles.qa!, p.roles.developer!])
            const up = await setMemberRoles(dbs[6]!, { id: owner }, p.slug, p.agents.devD!.memberId, [p.roles.qa!])
            return [down.ok ? 'ok' : down.reason, up.ok ? 'ok' : up.reason]
          })().then((v) => value(Promise.resolve(v))),
          value(revokeAgentToken(dbs[7]!, { id: owner }, p.slug, p.agents.victim!.tokenId!)),
          delay(35).then(() => value(withdrawQuestion(dbs[8]!, { id: owner }, p.slug, p.card, byAgent.value.entry))),
        ])
        void victimToken
        for (const v of settled) expect(JSON.stringify(v), `round ${round}`).not.toMatch(/40P01|REJECTED|ERR:/)
        const [ask, comment] = [settled[0], settled[1]] as Outcome[]
        expect([201, 401, 403, 409, 422], `ask, round ${round}`).toContain(statusOf(ask!))
        expect([201, 401, 403, 409, 422], `comment, round ${round}`).toContain(statusOf(comment!))
        tally('ask', ask!)
        tally('comment', comment!)
        tally('move', settled[2] as { ok: boolean; reason?: string })
        tally('answer', settled[3] as { ok: boolean; reason?: string })
        tally('dismiss', settled[4] as { ok: boolean; reason?: string })
        tally('withdraw', settled[8] as { ok: boolean; reason?: string })
        expect(settled[8], `withdraw, round ${round}`).toMatchObject({ ok: true })
        // The asker is told, once, unless it was disabled while the withdrawal ran (never in this mix: only devC is disabled).
        const told = (await forEntry(p, byAgent.value.entry)).filter((r) => r.user_id === userIdOf(p, 'dev') && r.cause === 'withdrawn')
        expect(told, `withdrawn item, round ${round}`).toHaveLength(1)
        // Whatever happened, everybody is enabled again and the notifications obey their invariants.
        await admin`update public.users set disabled_at = null where id = ${userIdOf(p, 'devC')}`
        await admin`update public.agent_tokens set revoked_at = now() where revoked_at is null and member_id = ${p.agents.victim!.memberId}`
        const dup = await admin`
          select user_id, card_id, cause from public.notifications where closed_at is null and cause in ('tag', 'handoff') group by user_id, card_id, cause having count(*) > 1`
        expect(dup, `round ${round}`).toHaveLength(0)
      }
    } finally {
      for (const d of drops) await d()
    }
    process.stdout.write(`notification mix over 20 rounds: ${JSON.stringify(Object.fromEntries(Object.entries(seen).sort()))}\n`)
    for (const name of ['ask 201', 'comment 201', 'move ok', 'answer ok', 'withdraw ok']) {
      expect(seen[name] ?? 0, `${name} never happened: ${JSON.stringify(seen)}`).toBeGreaterThan(0)
    }
  }, 240_000)
})
