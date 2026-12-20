import { randomUUID } from 'node:crypto'
import { eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { answerPost, decisionWithdrawPost, decisionsPost, messagesPost, questionWithdrawPost, questionsPost } from '@/lib/agent-api/handlers'
import type { Op } from '@/lib/agent-api/frame'
import type { WriteOperation } from '@/lib/agent-api/write-frame'
import { authenticateWith, type AuthDb } from '@/lib/agent-auth/authenticate'
import { archiveCard, createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { setMemberRoles } from '@/lib/members/data'
import { askQuestion, answerQuestion, pickOption, postComment, withdrawQuestion } from '@/lib/threads/data'
import {
  auditsOf,
  bytesOf,
  captureLogs,
  expectRefused,
  json,
  logCount,
  logIds,
  newLogRow,
  refusing,
  seedRows,
  snap,
  tokenFor,
  tokenRowOf,
  write,
  writeRequest,
  type WriteInit,
} from './agent-api-support'
import { decide, decisionInput, entryRow, grantRole } from './decisions-support'
import { sql } from './helpers'
import { O, agentMember, cardRow, entriesOf, inRollback, world, type Tx, type World } from './threads-support'

// The question and Decision writes of the REST API (task A7b2): ask a question, answer one, withdraw one, ask a Decision and withdraw
// one, each through the write frame (`handleWith`, then the frame's own transaction, a savepoint here) against real rows. Every test
// runs in a transaction that is rolled back; the commit-time cases (the deferred Decision-shape trigger, the lock mix) are in
// `agent-api-writes-race.test.ts`. Tokens are throwaway values made by the code under test and kept in memory; keys are random
// UUIDs; neither is ever printed.

afterAll(async () => {
  await sql.end()
})

const logs = captureLogs()
const uuid = () => logs.forbid(randomUUID())

// --------------------------------------------------------------------------------------------------------------- the routes

type Params = Record<string, string>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Op<any>

type Route = {
  name: string
  op: WriteOperation
  handler: AnyOp
  /** The route has an `{m}`. */
  entryRoute: boolean
  /** What `{m}` is, for the 422 a malformed or foreign number gets. */
  notA?: 'not-a-question' | 'not-a-decision'
  path: (n: number | string, m?: number | string) => string
  params: (n: number | string, m?: number | string) => Params
  body: (w: World) => Record<string, unknown>
  status: number
  action: string
  /** Puts the thread in the state the route needs and returns the `{m}` (the entry it acts on). */
  prepare?: (tx: Tx, w: World) => Promise<number>
  /** The success body for the entry `entry` (null when the route writes none) on `{m}`. */
  answer: (m: number, entry: number | null) => Record<string, unknown>
}

const NONE = { users: [], roles: [] }
const AGENT = (w: World) => ({ id: w.agent.id })

const ROUTES: Route[] = [
  {
    name: 'ask-question',
    op: 'ask-question',
    handler: questionsPost,
    entryRoute: false,
    path: (n) => `/cards/${n}/questions`,
    params: (n) => ({ number: String(n) }),
    body: () => ({ body: 'Is this ready?', to: { role: 'developer' } }),
    status: 201,
    action: 'thread.question',
    answer: (_m, entry) => ({ entry: { number: entry }, tagged: NONE }),
  },
  {
    name: 'answer-question',
    op: 'answer-question',
    handler: answerPost,
    entryRoute: true,
    notA: 'not-a-question',
    path: (n, m = 1) => `/cards/${n}/questions/${m}/answer`,
    params: (n, m = 1) => ({ number: String(n), entry: String(m) }),
    body: () => ({ body: 'Yes, it is.' }),
    status: 201,
    action: 'thread.answer',
    prepare: async (tx, w) => {
      const q = await askQuestion(tx, O(w), w.slug, w.card, { body: 'Is it ready?', toUserId: w.agent.id })
      if (!q.ok) throw new Error('could not ask')
      return q.value.entry
    },
    answer: (m, entry) => ({ entry: { number: entry }, question: { number: m }, tagged: NONE }),
  },
  {
    name: 'withdraw-question',
    op: 'withdraw-question',
    handler: questionWithdrawPost,
    entryRoute: true,
    notA: 'not-a-question',
    path: (n, m = 1) => `/cards/${n}/questions/${m}/withdraw`,
    params: (n, m = 1) => ({ number: String(n), entry: String(m) }),
    body: () => ({}),
    status: 200,
    action: 'thread.withdraw',
    prepare: async (tx, w) => {
      const q = await askQuestion(tx, AGENT(w), w.slug, w.card, { body: 'Can you check?', toUserId: w.reader })
      if (!q.ok) throw new Error('could not ask')
      return q.value.entry
    },
    answer: (m) => ({ question: { number: m } }),
  },
  {
    name: 'ask-decision',
    op: 'ask-decision',
    handler: decisionsPost,
    entryRoute: false,
    path: (n) => `/cards/${n}/decisions`,
    params: (n) => ({ number: String(n) }),
    body: () => ({ context: 'Which way do we go?', blocking: true, options: decisionInput().options, recommended: 2 }),
    status: 201,
    action: 'thread.decision',
    answer: (_m, entry) => ({ entry: { number: entry }, tagged: NONE }),
  },
  {
    name: 'withdraw-decision',
    op: 'withdraw-decision',
    handler: decisionWithdrawPost,
    entryRoute: true,
    notA: 'not-a-decision',
    path: (n, m = 1) => `/cards/${n}/decisions/${m}/withdraw`,
    params: (n, m = 1) => ({ number: String(n), entry: String(m) }),
    body: () => ({}),
    status: 200,
    action: 'thread.decision_withdraw',
    prepare: (tx, w) => decide(tx, w, w.card, {}, AGENT(w)),
    answer: (m) => ({ decision: { number: m } }),
  },
]

const byName = (name: string) => ROUTES.find((r) => r.name === name)!
const [ASK, ANSWER, WITHDRAW_Q, DECIDE, WITHDRAW_D] = ROUTES as [Route, Route, Route, Route, Route]

// ------------------------------------------------------------------------------------------------------------------ helpers

async function setup(tx: Tx) {
  const w = await world(tx)
  // The agent has NO role: an agent member writes cards and threads without one (decision 33; specs/features/agents.md). A test that needs a
  // role grants it.
  const token = logs.track(await tokenFor(tx, w, w.agent.id))
  return { w, token }
}

type Send = { n?: number | string; m?: number | string; body?: unknown; key?: string | null; extra?: WriteInit }
function send(tx: Tx, token: string | undefined, r: Route, a: Send = {}) {
  const n = a.n ?? 1
  const init: WriteInit = { method: 'POST', token, key: a.key === null ? undefined : (a.key ?? uuid()), body: a.body, ...a.extra }
  return write(tx, r.op, r.handler, r.path(n, a.m), r.params(n, a.m), init)
}
const comment = (tx: Tx, token: string | undefined, n: number | string, body: unknown, key: string = uuid()) =>
  write(tx, 'post-comment', messagesPost, `/cards/${n}/messages`, { number: String(n) }, { token, key, body })

const handleOf = async (tx: Tx, userId: string) => {
  const [u] = await tx.select({ handle: schema.users.handle }).from(schema.users).where(eq(schema.users.id, userId))
  return u!.handle
}

/** The `response` of the newest call-log row, as the database sizes it. */
async function storedSize(tx: Tx, w: World) {
  const [r] = await tx.execute<{ size: number }>(dsql`select octet_length(response::text)::int as size from public.agent_api_writes where project_id = ${w.id} order by created_at desc limit 1`)
  return r!.size
}

/** Gives the agent a role by the code under test: the owner's `setMemberRoles`. */
async function giveRoles(tx: Tx, w: World, keys: string[]) {
  const { member } = await tokenRowOf(tx, w, w.agent.id)
  const r = await setMemberRoles(tx, O(w), w.slug, member.id, keys.map((k) => w.roles[k]!))
  if (!r.ok) throw new Error(`could not grant roles: ${r.reason}`)
}

const kindsOf = async (tx: Tx, w: World) => (await entriesOf(tx, w, w.card)).map((e) => `${e.number}:${e.kind}`)

// -------------------------------------------------------------------------------------------------------- every route, the same checks

describe.each(ROUTES)('$name', (r) => {
  it('succeeds as the agent: the exact answer, the change, one audit row, one log row, and the entry it wrote', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      const key = uuid()
      const before = await logCount(tx, w)
      const idsBefore = await logIds(tx, w.id)
      const counterBefore = (await cardRow(tx, w, w.card)).lastEntryNumber
      const res = await send(tx, token, r, { n: w.card, m, key, body: r.body(w) })
      const body = await json(res)
      expect(res.status, JSON.stringify(body)).toBe(r.status)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('idempotent-replayed')).toBeNull()
      const entry = (body.entry?.number as number | undefined) ?? null
      expect(body).toEqual(r.answer(m ?? 0, entry))

      // A write that makes an entry says its number, and it is the card's newest, by the agent; a withdrawal makes none.
      const c = await cardRow(tx, w, w.card)
      if (entry === null) expect(c.lastEntryNumber).toBe(counterBefore)
      else {
        expect(c.lastEntryNumber).toBe(entry)
        expect((await entriesOf(tx, w, w.card)).find((e) => e.number === entry)?.authorUserId).toBe(w.agent.id)
      }
      // The shape of a Decision is checked at commit; check it now (a rolled-back test never commits).
      await tx.execute(dsql`set constraints all immediate`)

      const audits = await auditsOf(tx, w, r.action)
      expect(audits.filter((a) => a.actorUserId === w.agent.id)).toHaveLength(1)
      expect(await logCount(tx, w)).toBe(before + 1)
      const written = await newLogRow(tx, w.id, idsBefore)
      expect(written).toMatchObject({ operation: r.op, status: r.status, cardNumber: w.card, entryNumber: entry, userId: w.agent.id, via: 'rest', idempotencyKey: key, response: body })
      expect(written.requestHash).toMatch(/^[0-9a-f]{64}$/)
    })
  })

  it('answers 404 with the same bytes for a missing card, a malformed number and another project\'s card, and writes nothing in either', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      // Card 3 exists only in the other project.
      for (const title of ['a', 'b', 'c']) await createCard(tx, O(w), w.other.slug, { title, type: 'feature' })
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const missing = await bytesOf(await send(tx, token, r, { n: 99, m, body: r.body(w) }))
      const foreign = await bytesOf(await send(tx, token, r, { n: 3, m, body: r.body(w) }))
      const malformed = await bytesOf(await send(tx, token, r, { n: '007', m, body: r.body(w) }))
      expect(JSON.parse(missing).status).toBe(404)
      expect(foreign).toBe(missing)
      expect(malformed).toBe(missing)
      expect(await snap(tx, w)).toEqual(before)
      // The two real misses are stored; the malformed number answered before the transaction.
      expect(await logCount(tx, w)).toBe(rowsBefore + 2)
    })
  })

  it('answers 422 archived for an archived card and writes nothing but the log row', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      const rowsBefore = await logCount(tx, w)
      const idsBefore = await logIds(tx, w.id)
      await refusing(tx, w, () => send(tx, token, r, { n: w.card, m, body: r.body(w) }), 422, 'archived')
      expect(await logCount(tx, w)).toBe(rowsBefore + 1)
      expect(await newLogRow(tx, w.id, idsBefore)).toMatchObject({ operation: r.op, status: 422, cardNumber: w.card, entryNumber: null })
    })
  })

  it.each([
    ['the token is revoked', (tx: Tx, w: World) => tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id}`)],
    ['the agent is disabled', (tx: Tx, w: World) => tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)],
  ])('answers the exact 401 and writes nothing when %s after authentication', async (_name, change) => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      const plain = await bytesOf(await send(tx, undefined, r, { n: w.card, m, body: r.body(w) }))
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const req = writeRequest(r.path(w.card, m), { token, key: uuid(), body: r.body(w) })
      const auth = await authenticateWith(tx as unknown as AuthDb, req)
      if (!auth.ok) throw new Error('should authenticate')
      await change(tx, w)
      const res = await r.handler(tx as unknown as Db, auth.context, writeRequest(r.path(w.card, m), { token, key: uuid(), body: r.body(w) }), r.params(w.card, m))
      expect(res.status).toBe(401)
      expect(await bytesOf(res)).toBe(plain)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(rowsBefore)
    })
  })

  it('replays one key: one change, one log row, byte-identical second answer with Idempotent-Replayed', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      const key = uuid()
      const first = await send(tx, token, r, { n: w.card, m, key, body: r.body(w) })
      expect(first.status).toBe(r.status)
      const afterFirst = await snap(tx, w)
      const firstBytes = await first.text()
      const rowsAfter = await logCount(tx, w)
      const second = await send(tx, token, r, { n: w.card, m, key, body: r.body(w) })
      expect(second.headers.get('idempotent-replayed')).toBe('true')
      expect(second.status).toBe(r.status)
      expect(await second.text()).toBe(firstBytes)
      expect(await snap(tx, w)).toEqual(afterFirst)
      expect(await logCount(tx, w)).toBe(rowsAfter)
    })
  })

  it('answers 422 idempotency-key-reused for the same key with another body, another route, or another number', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      const key = uuid()
      expect((await send(tx, token, r, { n: w.card, m, key, body: r.body(w) })).status).toBe(r.status)
      const afterFirst = await snap(tx, w)
      // Another body: only where the route takes one (a withdrawal's body is exactly `{}`).
      const other: Record<string, Record<string, unknown>> = {
        'ask-question': { body: 'Is this really ready?', to: { role: 'developer' } },
        'answer-question': { body: 'No, it is not.' },
        'ask-decision': { ...r.body(w), recommended: 1 },
      }
      if (other[r.name]) await expectRefused(tx, w, await send(tx, token, r, { n: w.card, m, key, body: other[r.name] }), 422, 'idempotency-key-reused')
      // Another route of the same card, with the same key.
      await expectRefused(tx, w, await comment(tx, token, w.card, { body: 'hello' }, key), 422, 'idempotency-key-reused')
      // Another `{m}` of the same route, or another `{n}`.
      if (r.entryRoute) await expectRefused(tx, w, await send(tx, token, r, { n: w.card, m: (m ?? 1) + 1, key, body: r.body(w) }), 422, 'idempotency-key-reused')
      else await expectRefused(tx, w, await send(tx, token, r, { n: w.card + 1, key, body: r.body(w) }), 422, 'idempotency-key-reused')
      expect(await snap(tx, w)).toEqual(afterFirst)
    })
  })

  it('answers 429 with Retry-After at 30 writes a minute, writes nothing and stores nothing; a refusal adds exactly one row', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      // A refusal counts: an unknown card gives one stored row.
      const first = await send(tx, token, r, { n: 99, m, body: r.body(w) })
      expect(first.status).toBe(404)
      expect(await logCount(tx, w)).toBe(1)
      await seedRows(tx, w, w.agent.id, 29)
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const res = await send(tx, token, r, { n: w.card, m, body: r.body(w) })
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toMatch(/^([1-9]|[1-5][0-9]|60)$/)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(rowsBefore)
    })
  })

  it('refuses a missing or empty body, the wrong type, and a body that names another project, before anything is written', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = r.prepare ? await r.prepare(tx, w) : undefined
      const before = await snap(tx, w)
      const a = { n: w.card, m }
      expect((await send(tx, token, r, { ...a, extra: { contentType: null }, body: JSON.stringify(r.body(w)) })).status).toBe(415)
      expect((await send(tx, token, r, { ...a, body: '' })).status).toBe(400)
      expect((await send(tx, token, r, { ...a, body: { ...r.body(w), project: 'x' } })).status).toBe(400)
      expect((await send(tx, token, r, { ...a, body: { ...r.body(w), slug: w.other.slug } })).status).toBe(400)
      expect((await send(tx, token, r, { ...a, body: { ...r.body(w), replyTo: 1 } })).status).toBe(400)
      expect((await send(tx, token, r, { ...a, key: null, body: r.body(w) })).status).toBe(400)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(0)
    })
  })

  if (r.entryRoute) {
    it('answers a malformed {m} with the data layer\'s 422 before the body (no Content-Type needed, no row), and a comment\'s number with the same bytes from the data layer (one row)', async () => {
      await inRollback(async (tx) => {
        const { w, token } = await setup(tx)
        // A comment: an entry of this card that is neither a question nor a Decision.
        const c = await postComment(tx, O(w), w.slug, w.card, { body: 'just a comment' })
        if (!c.ok) throw new Error('could not comment')
        const code = r.notA!
        let first: string | null = null
        for (const bad of ['0', '07', 'x', '99999999999', '-1', '1.0']) {
          const res = await send(tx, token, r, { n: w.card, m: bad, extra: { contentType: null }, body: undefined })
          expect(res.status, bad).toBe(422)
          const bytes = await bytesOf(res)
          expect(JSON.parse(bytes).body).toContain(`"${code}"`)
          first ??= bytes
          expect(bytes, bad).toBe(first)
        }
        expect(await logCount(tx, w)).toBe(0)
        // The same bytes from the data layer for a number that is a comment, and for one that is nothing.
        // Each is a stored refusal: nothing written but exactly one log row.
        for (const m of [c.value.entry, 4_000]) {
          await refusing(
            tx,
            w,
            async () => {
              const sent = await send(tx, token, r, { n: w.card, m, body: r.body(w) })
              expect(await bytesOf(sent.clone())).toBe(first)
              return sent
            },
            422,
            code,
          )
        }
        expect(await logCount(tx, w)).toBe(2)
      })
    })
  }
})

// ------------------------------------------------------------------------------------------------------------- ask a question

describe('POST /cards/{n}/questions', () => {
  it('asks a member by handle, a role by key (the Developer and the Approver role), tags what the text tags, and addresses exactly one', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const reader = await handleOf(tx, w.reader)
      const byHandle = await send(tx, token, ASK, { n: w.card, body: { body: `Can @${reader} look at this?`, to: { user: reader }, blocking: true } })
      expect(byHandle.status).toBe(201)
      const b1 = await json(byHandle)
      expect(b1.tagged).toEqual({ users: [reader], roles: [] })
      const q1 = (await entriesOf(tx, w, w.card)).find((e) => e.number === b1.entry.number)!
      expect([q1.kind, q1.blocking, q1.addressedUserId, q1.addressedRoleId, q1.authorUserId]).toEqual(['question', true, w.reader, null, w.agent.id])

      for (const key of ['developer', 'approver']) {
        const res = await send(tx, token, ASK, { n: w.card, body: { body: `For @${key}`, to: { role: key } } })
        expect(res.status, key).toBe(201)
        const b = await json(res)
        expect(b.tagged).toEqual({ users: [], roles: [key] })
        const q = (await entriesOf(tx, w, w.card)).find((e) => e.number === b.entry.number)!
        expect([q.addressedUserId, q.addressedRoleId, q.blocking]).toEqual([null, w.roles[key], false])
      }
      // The audit row names who it was for, by kind.
      const audits = await auditsOf(tx, w, 'thread.question')
      expect(audits).toHaveLength(3)
      expect(audits.every((a) => a.actorUserId === w.agent.id)).toBe(true)
    })
  })

  it('answers the SAME bytes bad-addressee for an unknown handle, a person who is not a member, a disabled member, an agent of another project, an unknown role and an archived role', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const stranger = await handleOf(tx, w.stranger)
      // A person with a handle that belongs to no member of this project at all.
      const cases: Record<string, unknown> = {
        'an unknown handle': { user: `nobody-${Date.now().toString(36)}` },
        'a user who is not a member': { user: stranger },
        'a disabled member': { user: w.gone.handle },
        'an agent of the other project only': { user: w.elsewhere.handle },
        'an unknown role key': { role: 'no-such-role' },
        'an archived role': { role: 'qa' },
      }
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.qa!))
      let first: string | null = null
      for (const [name, to] of Object.entries(cases)) {
        const before = await snap(tx, w)
        const rowsBefore = await logCount(tx, w)
        const res = await send(tx, token, ASK, { n: w.card, body: { body: 'Hello?', to } })
        expect(res.status, name).toBe(422)
        const bytes = await bytesOf(res)
        expect(JSON.parse(bytes).body, name).toContain('"bad-addressee"')
        first ??= bytes
        expect(bytes, name).toBe(first)
        // Nothing written, and exactly one stored row each.
        expect(await snap(tx, w), name).toEqual(before)
        expect(await logCount(tx, w), name).toBe(rowsBefore + 1)
      }
    })
  })

  it('answers 400 fields.to for something that could not be a handle or a key at all, before the transaction (no row)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const before = await snap(tx, w)
      for (const to of [{ user: 'Grok' }, { user: 'a' }, { user: '@grok' }, { user: 'gr ok' }, { role: 'QA' }, { role: 'a'.repeat(41) }, { user: 'grok', role: 'qa' }, {}, 'grok', null]) {
        const res = await send(tx, token, ASK, { n: w.card, body: { body: 'Hi', to } })
        expect(res.status).toBe(400)
        expect(Object.keys((await json(res)).error.fields)).toEqual(['to'])
      }
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(0)
    })
  })

  it('answers 400 invalid with the data layer\'s field name for an empty or too long text, stored with one row and nothing written', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (const body of ['   ', 'x'.repeat(10_001)]) {
        const res = await refusing(tx, w, () => send(tx, token, ASK, { n: w.card, body: { body, to: { role: 'developer' } } }), 400, 'invalid')
        expect(Object.keys(res.error.fields)).toEqual(['body'])
      }
    })
  })

  it('keeps the answer of a question that tags 60 members to 50 handles and says truncated, under 8,192 bytes', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const handles: string[] = []
      for (let i = 0; i < 60; i++) {
        const handle = `t${i}x${Date.now().toString(36)}${i}`
        handles.push(handle)
        await agentMember(tx, w.id, handle)
      }
      const res = await send(tx, token, ASK, { n: w.card, body: { body: handles.map((h) => `@${h}`).join(' '), to: { role: 'developer' } } })
      expect(res.status).toBe(201)
      const body = await json(res)
      expect(body.tagged.users).toHaveLength(50)
      expect(body.tagged.truncated).toBe(true)
      expect(await storedSize(tx, w)).toBeLessThan(8192)
    })
  })
})

// ---------------------------------------------------------------------------------------------------------- answer a question

describe('POST /cards/{n}/questions/{m}/answer', () => {
  const owner = (tx: Tx, w: World, o: { toUserId?: string; toRoleId?: string; blocking?: boolean } = {}) =>
    askQuestion(tx, O(w), w.slug, w.card, { body: 'A question', ...(o.toUserId ? { toUserId: o.toUserId } : { toRoleId: o.toRoleId ?? w.roles.developer }), ...(o.blocking ? { blocking: 'on' } : {}) }).then((r) => {
      if (!r.ok) throw new Error('could not ask')
      return r.value.entry
    })

  it('the Approver-question 403: an agent holding Approver is refused, nothing is written but the log row, and the same key replays the 403', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await giveRoles(tx, w, ['approver'])
      const m = await owner(tx, w, { toRoleId: w.roles.approver, blocking: true })
      const counter = (await cardRow(tx, w, w.card)).lastEntryNumber
      const kinds = await kindsOf(tx, w)
      const answers = (await auditsOf(tx, w, 'thread.answer')).length
      const key = uuid()
      const idsBefore = await logIds(tx, w.id)
      const body = await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m, key, body: { body: 'I approve.' } }), 403, 'forbidden')
      expect(body.error.message).toBe('Only the member or role the question is addressed to, or the owner, can answer it.')
      const q = await entryRow(tx, w, m)
      expect(q.closedAt).toBeNull()
      expect(await kindsOf(tx, w)).toEqual(kinds)
      expect((await cardRow(tx, w, w.card)).lastEntryNumber).toBe(counter)
      expect((await auditsOf(tx, w, 'thread.answer')).length).toBe(answers)
      expect(await newLogRow(tx, w.id, idsBefore)).toMatchObject({ operation: 'answer-question', status: 403, entryNumber: null })
      // The same key: the same 403, replayed, with no new row.
      const rowsBefore = await logCount(tx, w)
      const again = await send(tx, token, ANSWER, { n: w.card, m, key, body: { body: 'I approve.' } })
      expect(again.status).toBe(403)
      expect(again.headers.get('idempotent-replayed')).toBe('true')
      expect(await logCount(tx, w)).toBe(rowsBefore)
    })
  })

  it('answers a question addressed to the agent, to a role it holds and to nobody it is: 201, 201, 403', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await grantRole(tx, w, w.agent.id, 'developer')
      const toAgent = await owner(tx, w, { toUserId: w.agent.id })
      const toDeveloper = await owner(tx, w, { toRoleId: w.roles.developer })
      const toReader = await owner(tx, w, { toUserId: w.reader })
      expect((await send(tx, token, ANSWER, { n: w.card, m: toAgent, body: { body: 'Yes' } })).status).toBe(201)
      expect((await send(tx, token, ANSWER, { n: w.card, m: toDeveloper, body: { body: 'Yes' } })).status).toBe(201)
      const body = await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m: toReader, body: { body: 'Yes' } }), 403, 'forbidden')
      expect(body.error.message).toMatch(/addressed to/)
      expect((await entryRow(tx, w, toReader)).closedAt).toBeNull()
    })
  })

  it('answers a question addressed to a role the agent does NOT hold with 403', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = await owner(tx, w, { toRoleId: w.roles.qa })
      await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m, body: { body: 'Yes' } }), 403, 'forbidden')
    })
  })

  it('closes the question as answered, writes the answer entry, and answers 409 already-closed (answered, then withdrawn) on a new key', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = await owner(tx, w, { toUserId: w.agent.id })
      const res = await send(tx, token, ANSWER, { n: w.card, m, body: { body: 'Done' } })
      const b = await json(res)
      const q = await entryRow(tx, w, m)
      expect([q.closedHow, q.closedByUserId]).toEqual(['answered', w.agent.id])
      expect((await entriesOf(tx, w, w.card)).find((e) => e.number === b.entry.number)?.kind).toBe('answer')
      const closed = await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m, body: { body: 'Again' } }), 409, 'already-closed')
      expect(closed.error).toMatchObject({ what: 'question', how: 'answered' })

      const m2 = await owner(tx, w, { toUserId: w.agent.id })
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, m2)).ok).toBe(true)
      const withdrawn = await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m: m2, body: { body: 'Late' } }), 409, 'already-closed')
      expect(withdrawn.error).toMatchObject({ what: 'question', how: 'withdrawn' })
    })
  })

  it('answers 422 not-a-question for a Decision, a comment and an unknown number, with nothing written but the row', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const decision = await decide(tx, w, w.card)
      const c = await postComment(tx, O(w), w.slug, w.card, { body: 'a comment' })
      if (!c.ok) throw new Error('could not comment')
      for (const m of [decision, c.value.entry, 400]) await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m, body: { body: 'x' } }), 422, 'not-a-question')
    })
  })

  it('answers 400 invalid for an empty answer, stored, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = await owner(tx, w, { toUserId: w.agent.id })
      const res = await refusing(tx, w, () => send(tx, token, ANSWER, { n: w.card, m, body: { body: '  ' } }), 400, 'invalid')
      expect(Object.keys(res.error.fields)).toEqual(['body'])
      expect((await entryRow(tx, w, m)).closedAt).toBeNull()
    })
  })

  it('answers with the question number and what the answer tagged', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = await owner(tx, w, { toUserId: w.agent.id })
      const reader = await handleOf(tx, w.reader)
      const res = await send(tx, token, ANSWER, { n: w.card, m, body: { body: `Over to @${reader} and @qa` } })
      expect(await json(res)).toMatchObject({ question: { number: m }, tagged: { users: [reader], roles: ['qa'] } })
    })
  })
})

// --------------------------------------------------------------------------------------------------------------- the withdrawals

describe('the withdrawals', () => {
  it('withdraw a question the agent asked: 200; one the owner asked: 403; twice: 409 with a new key and the 200 replayed with the same key', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const mine = await WITHDRAW_Q.prepare!(tx, w)
      const key = uuid()
      const res = await send(tx, token, WITHDRAW_Q, { n: w.card, m: mine, key, body: {} })
      expect(res.status).toBe(200)
      expect((await entryRow(tx, w, mine)).closedHow).toBe('withdrawn')
      const rowsBefore = await logCount(tx, w)
      const replay = await send(tx, token, WITHDRAW_Q, { n: w.card, m: mine, key, body: {} })
      expect([replay.status, replay.headers.get('idempotent-replayed')]).toEqual([200, 'true'])
      expect(await logCount(tx, w)).toBe(rowsBefore)
      const twice = await refusing(tx, w, () => send(tx, token, WITHDRAW_Q, { n: w.card, m: mine, body: {} }), 409, 'already-closed')
      expect(twice.error).toMatchObject({ what: 'question', how: 'withdrawn' })

      const theirs = await askQuestion(tx, O(w), w.slug, w.card, { body: 'Owner question', toRoleId: w.roles.qa })
      if (!theirs.ok) throw new Error('could not ask')
      const forbidden = await refusing(tx, w, () => send(tx, token, WITHDRAW_Q, { n: w.card, m: theirs.value.entry, body: {} }), 403, 'forbidden')
      expect(forbidden.error.message).toBe('Only whoever asked this question, or the owner, can withdraw it.')
      expect((await entryRow(tx, w, theirs.value.entry)).closedAt).toBeNull()
    })
  })

  it('withdraw a Decision the agent asked: 200; one the owner asked: 403; one the owner picked: 409 picked; a question: 422 not-a-decision', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const mine = await WITHDRAW_D.prepare!(tx, w)
      expect((await send(tx, token, WITHDRAW_D, { n: w.card, m: mine, body: {} })).status).toBe(200)
      const twice = await refusing(tx, w, () => send(tx, token, WITHDRAW_D, { n: w.card, m: mine, body: {} }), 409, 'already-closed')
      expect(twice.error).toMatchObject({ what: 'decision', how: 'withdrawn' })

      const theirs = await decide(tx, w, w.card)
      const forbidden = await refusing(tx, w, () => send(tx, token, WITHDRAW_D, { n: w.card, m: theirs, body: {} }), 403, 'forbidden')
      expect(forbidden.error.message).toBe('Only whoever asked this Decision, or the owner, can withdraw it.')
      expect((await entryRow(tx, w, theirs)).closedAt).toBeNull()

      const picked = await WITHDRAW_D.prepare!(tx, w)
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: picked, option: 1 })).ok).toBe(true)
      const closed = await refusing(tx, w, () => send(tx, token, WITHDRAW_D, { n: w.card, m: picked, body: {} }), 409, 'already-closed')
      expect(closed.error).toMatchObject({ what: 'decision', how: 'picked' })

      const q = await WITHDRAW_Q.prepare!(tx, w)
      await refusing(tx, w, () => send(tx, token, WITHDRAW_D, { n: w.card, m: q, body: {} }), 422, 'not-a-decision')
    })
  })

  it('withdraw-question then withdraw-decision with one key, the same {m} and {}: 422 idempotency-key-reused, nothing written', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = await WITHDRAW_Q.prepare!(tx, w)
      const key = uuid()
      expect((await send(tx, token, WITHDRAW_Q, { n: w.card, m, key, body: {} })).status).toBe(200)
      const after = await snap(tx, w)
      await expectRefused(tx, w, await send(tx, token, WITHDRAW_D, { n: w.card, m, key, body: {} }), 422, 'idempotency-key-reused')
      expect(await snap(tx, w)).toEqual(after)
    })
  })

  it('a withdrawal takes exactly {}', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const m = await WITHDRAW_Q.prepare!(tx, w)
      for (const body of [{ x: 1 }, { reason: 'because' }, [], '[]']) expect((await send(tx, token, WITHDRAW_Q, { n: w.card, m, body })).status).toBe(400)
      expect((await entryRow(tx, w, m)).closedAt).toBeNull()
      expect(await logCount(tx, w)).toBe(0)
    })
  })
})

// ----------------------------------------------------------------------------------------------------------------- a Decision

describe('POST /cards/{n}/decisions', () => {
  it('writes the options in the order given, with the recommended one at its position, addressed to the Approver role', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const options = [
        { label: 'One', tradeOff: 'first' },
        { label: 'Two', tradeOff: 'second' },
        { label: 'Three', tradeOff: 'third' },
      ]
      const res = await send(tx, token, DECIDE, { n: w.card, body: { context: 'Pick', options, recommended: 3 } })
      expect(res.status).toBe(201)
      const b = await json(res)
      const e = await entryRow(tx, w, b.entry.number)
      expect([e.kind, e.blocking, e.addressedRoleId, e.authorUserId]).toEqual(['decision', false, w.roles.approver, w.agent.id])
      const opts = await tx.select().from(schema.cardDecisionOptions).where(eq(schema.cardDecisionOptions.entryId, e.id)).orderBy(schema.cardDecisionOptions.position)
      expect(opts.map((o) => [o.position, o.label, o.tradeOff, o.recommended])).toEqual([
        [1, 'One', 'first', false],
        [2, 'Two', 'second', false],
        [3, 'Three', 'third', true],
      ])
      await tx.execute(dsql`set constraints all immediate`)
    })
  })

  it('answers 422 no-approver-role when the project has no Approver role, writing nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      await refusing(tx, w, () => send(tx, token, DECIDE, { n: w.card, body: DECIDE.body(w) }), 422, 'no-approver-role')
    })
  })

  it('answers 400 invalid with the data layer\'s names (option1, option2TradeOff, context, recommended), stored, nothing written', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const good = decisionInput().options
      const bad = await refusing(
        tx,
        w,
        () => send(tx, token, DECIDE, { n: w.card, body: { context: '   ', options: [{ label: '  ', tradeOff: 'x' }, { label: 'B', tradeOff: '' }], recommended: 3 } }),
        400,
        'invalid',
      )
      expect(Object.keys(bad.error.fields).sort()).toEqual(['context', 'option1', 'option2TradeOff', 'recommended'])
      const long = await refusing(tx, w, () => send(tx, token, DECIDE, { n: w.card, body: { context: 'x'.repeat(2_001), options: good, recommended: 1 } }), 400, 'invalid')
      expect(Object.keys(long.error.fields)).toEqual(['context'])
    })
  })

  it('stores a refusal with every option field invalid in under 8,192 bytes', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const options = Array.from({ length: 4 }, () => ({ label: '⠀', tradeOff: 'ㅤ' }))
      const res = await send(tx, token, DECIDE, { n: w.card, body: { context: '⠀', options, recommended: 4 } })
      expect(res.status).toBe(400)
      expect(Object.keys((await json(res)).error.fields).length).toBeGreaterThanOrEqual(9)
      const size = await storedSize(tx, w)
      process.stdout.write(`stored size of the all-invalid Decision refusal: ${size} bytes\n`)
      expect(size).toBeLessThan(8192)
    })
  })

  it('answers 400 fields.options and fields.recommended at the edge for the wrong number of options or a position outside 1 to 4 (no row)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const one = [{ label: 'A', tradeOff: 'a' }]
      const five = Array.from({ length: 5 }, () => ({ label: 'A', tradeOff: 'a' }))
      for (const [options, recommended, field] of [[one, 1, 'options'], [five, 1, 'options'], [decisionInput().options, 0, 'recommended'], [decisionInput().options, 5, 'recommended']] as const) {
        const res = await send(tx, token, DECIDE, { n: w.card, body: { context: 'x', options, recommended } })
        expect(res.status).toBe(400)
        expect(Object.keys((await json(res)).error.fields)).toEqual([field])
      }
      // A position past the number of options is the data layer's refusal: stored.
      const res = await refusing(tx, w, () => send(tx, token, DECIDE, { n: w.card, body: { context: 'x', options: decisionInput().options, recommended: 3 } }), 400, 'invalid')
      expect(Object.keys(res.error.fields)).toEqual(['recommended'])
      expect(await logCount(tx, w)).toBe(1)
    })
  })
})

// ----------------------------------------------------------------------------------------------------------------- the rest

describe('the routes of the thread are exactly the thread writes of this task', () => {
  it('has a test row for each of the five routes, each with its own operation name', () => {
    expect(ROUTES.map((r) => r.op).sort()).toEqual(['answer-question', 'ask-decision', 'ask-question', 'withdraw-decision', 'withdraw-question'])
    expect(byName('ask-question')).toBe(ASK)
    expect(ANSWER.entryRoute && WITHDRAW_Q.entryRoute && WITHDRAW_D.entryRoute && !ASK.entryRoute && !DECIDE.entryRoute).toBe(true)
  })

  it('the owner answers, through the browser\'s data function, a question the API asked of someone else (the owner may answer any)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const asked = await json(await send(tx, token, ASK, { n: w.card, body: { body: 'Please check', to: { user: await handleOf(tx, w.reader) } } }))
      const answered = await answerQuestion(tx, O(w), w.slug, w.card, { question: asked.entry.number, body: 'Checked' })
      expect(answered.ok).toBe(true)
      expect((await entryRow(tx, w, asked.entry.number)).closedHow).toBe('answered')
    })
  })
})

describe('logs', () => {
  it('hold no token, key or request text after every kind of call above', () => {
    logs.assertClean()
  })
})
