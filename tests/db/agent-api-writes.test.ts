import { randomUUID } from 'node:crypto'
import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { cardGet, cardsPost, messagesPost, unknownPath } from '@/lib/agent-api/handlers'
import { authenticateWith, type AuthDb } from '@/lib/agent-auth/authenticate'
import { archiveCard, createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { grantRole } from './decisions-support'
import { sql } from './helpers'
import { bytesOf, call, captureLogs, json, tokenFor, write, writeRequest } from './agent-api-support'
import { O, agentMember, cardRow, entriesOf, inRollback, world, type Tx, type World } from './threads-support'

// The REST API's writes (task A7a), against real rows, each test in a transaction that is rolled back: `POST /cards` and
// `POST /cards/{n}/messages` through the frame (`handleWith`, then the write frame's own transaction, which Drizzle makes a
// savepoint here), the call log, replay and reuse of a key, scope, the re-check, the rate limit and the forbidden routes.
// Tokens are throwaway values made by the code under test; keys are random UUIDs; neither is ever printed.

afterAll(async () => {
  await sql.end()
})

const logs = captureLogs()
const uuid = () => logs.forbid(randomUUID())

async function setup(tx: Tx) {
  const w = await world(tx)
  await grantRole(tx, w, w.agent.id, 'qa')
  const token = logs.track(await tokenFor(tx, w, w.agent.id))
  return { w, token }
}

// A key of `null` sends no header.
const create = (tx: Tx, token: string | undefined, body: unknown, key: string | null = uuid(), extra: Parameters<typeof write>[5] = {}) =>
  write(tx, 'create-card', cardsPost, '/cards', {}, { token, key: key ?? undefined, body, ...extra })
const comment = (tx: Tx, token: string | undefined, n: string | number, body: unknown, key: string | null = uuid(), extra: Parameters<typeof write>[5] = {}) =>
  write(tx, 'post-comment', messagesPost, `/cards/${n}/messages`, { number: String(n) }, { token, key: key ?? undefined, body, ...extra })

const rows = (tx: Tx, projectId: string) =>
  tx.select().from(schema.agentApiWrites).where(eq(schema.agentApiWrites.projectId, projectId)).orderBy(schema.agentApiWrites.createdAt)
const cardCount = async (tx: Tx, projectId: string) => (await tx.select().from(schema.cards).where(eq(schema.cards.projectId, projectId))).length
const auditCount = async (tx: Tx, projectId: string, action?: string) =>
  (await tx.select().from(schema.auditLog).where(action ? and(eq(schema.auditLog.projectId, projectId), eq(schema.auditLog.action, action)) : eq(schema.auditLog.projectId, projectId))).length
const counter = async (tx: Tx, projectId: string) => (await tx.select().from(schema.projects).where(eq(schema.projects.id, projectId)))[0]!.lastCardNumber
const everything = async (tx: Tx, w: World) => ({
  cards: await cardCount(tx, w.id),
  entries: (await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.projectId, w.id))).length,
  audits: await auditCount(tx, w.id),
  log: (await rows(tx, w.id)).length,
})

/** Shifts a log row's age: `created_at` is immutable, so the guard triggers are off for this one statement (test only, rolled back). */
async function age(tx: Tx, where: ReturnType<typeof dsql>, interval: string) {
  await tx.execute(dsql`set local session_replication_role = replica`)
  await tx.execute(dsql`update public.agent_api_writes set created_at = now() - ${dsql.raw(`interval '${interval}'`)} where ${where}`)
  await tx.execute(dsql`set local session_replication_role = origin`)
}

const tokenRowOf = async (tx: Tx, w: World, userId: string) => {
  const [m] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, userId)))
  const [t] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.memberId, m!.id))
  return { member: m!, token: t! }
}

async function seedRows(tx: Tx, w: World, userId: string, count: number, interval: string) {
  const { member, token } = await tokenRowOf(tx, w, userId)
  await tx.execute(dsql`
    insert into public.agent_api_writes (project_id, user_id, member_id, token_id, operation, status, created_at)
    select ${w.id}::uuid, ${userId}::uuid, ${member.id}::uuid, ${token.id}::uuid, 'post-comment', 201, now() - ${dsql.raw(`interval '${interval}'`)}
    from generate_series(1, ${count})`)
}

const NEW = { title: 'From an agent', type: 'bug', priority: 'high', problem: 'It breaks', touchesUi: true }

describe('POST /cards', () => {
  it('creates the card in Backlog as the agent, audits it, and logs the call without any text of it', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      const res = await create(tx, token, NEW, key)
      expect(res.status).toBe(201)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('vary')).toBeNull() // set by withAgent in the real route, not by handleWith
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('idempotent-replayed')).toBeNull()
      const body = await json(res)
      // `entry` is the card's first entry, its `create` stage change (A7b1; an additive field).
      expect(body).toEqual({ card: { number: w.card + 1, version: 1 }, entry: { number: 1 } })

      const c = await cardRow(tx, w, body.card.number)
      expect(c).toMatchObject({ title: 'From an agent', type: 'bug', priority: 'high', problem: 'It breaks', touchesUi: true, securityRelevant: false, version: 1, createdByUserId: w.agent.id })
      const [stage] = await tx.select().from(schema.projectStages).where(eq(schema.projectStages.id, c.stageId))
      expect(stage!.key).toBe('backlog')

      const audits = await tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.projectId, w.id), eq(schema.auditLog.action, 'card.create')))
      expect(audits.map((a) => a.actorUserId)).toContain(w.agent.id)
      expect(audits.filter((a) => a.actorUserId === w.agent.id)).toHaveLength(1)

      const { member, token: tokenRow } = await tokenRowOf(tx, w, w.agent.id)
      const log = await rows(tx, w.id)
      expect(log).toHaveLength(1)
      expect(log[0]).toMatchObject({
        operation: 'create-card', status: 201, cardNumber: body.card.number, entryNumber: 1, tokenId: tokenRow.id, memberId: member.id,
        userId: w.agent.id, projectId: w.id, via: 'rest', idempotencyKey: key, response: body,
      })
      expect(log[0]!.requestHash).toMatch(/^[0-9a-f]{64}$/)
      const text = JSON.stringify(log[0])
      for (const secret of [NEW.title, NEW.problem, token, token.slice(4), tokenRow.tokenHash, tokenRow.displayPrefix]) expect(text).not.toContain(secret)
    })
  })

  it('takes the defaults: no priority, empty texts, both flags off', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const body = await json(await create(tx, token, { title: 'Minimal', type: 'chore', priority: null }))
      expect(await cardRow(tx, w, body.card.number)).toMatchObject({ priority: null, problem: '', touchesUi: false, securityRelevant: false })
    })
  })

  it('answers a data-layer rule as 400 with the data layer field names, and stores that answer', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const res = await create(tx, token, { title: '   ', type: 'bug', problem: 'x'.repeat(10_001) })
      expect(res.status).toBe(400)
      const body = await json(res)
      expect(body.error.code).toBe('invalid')
      expect(Object.keys(body.error.fields).sort()).toEqual(['problem', 'title'])
      expect(await cardCount(tx, w.id)).toBe(1)
      expect((await rows(tx, w.id))[0]).toMatchObject({ status: 400, cardNumber: null })
    })
  })

  it('answers 422 no-stage when the project has no Backlog stage, with nothing written but the log row', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'backlog'`)
      const before = await counter(tx, w.id)
      const res = await create(tx, token, NEW)
      expect(res.status).toBe(422)
      expect((await json(res)).error.code).toBe('no-stage')
      expect(await counter(tx, w.id)).toBe(before) // the number was not burned
      expect(await cardCount(tx, w.id)).toBe(1)
      expect((await rows(tx, w.id)).map((r) => [r.operation, r.status, r.cardNumber])).toEqual([['create-card', 422, null]])
    })
  })
})

describe('POST /cards/{n}/messages', () => {
  it('posts as the agent, tags a member and a role, and logs the entry number', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const res = await comment(tx, token, w.card, { body: `Looks good @${w.agent.handle} @qa` })
      expect(res.status).toBe(201)
      const body = await json(res)
      expect(body).toEqual({ entry: { number: 2 }, tagged: { users: [w.agent.handle], roles: ['qa'] } })
      const entries = await entriesOf(tx, w)
      const mine = entries.find((e) => e.number === 2)!
      expect(mine).toMatchObject({ kind: 'comment', authorUserId: w.agent.id })
      const read = await json(await call(tx, 'get-card', cardGet, `/cards/${w.card}`, { number: String(w.card) }, { token }))
      expect(read.thread.entries.find((e: { number: number }) => e.number === 2).author.kind).toBe('agent')
      expect((await rows(tx, w.id))[0]).toMatchObject({ operation: 'post-comment', status: 201, cardNumber: w.card, entryNumber: 2 })
      expect(await auditCount(tx, w.id, 'thread.comment')).toBe(1)
    })
  })

  it('answers 404 with identical bytes for a missing card, a malformed number and another project\'s card, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      // Card 3 exists only in the other project.
      for (const title of ['a', 'b', 'c']) await createCard(tx, O(w), w.other.slug, { title, type: 'feature' })
      const otherEntries = (await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.projectId, w.other.id))).length
      const before = await everything(tx, w)
      const missing = await bytesOf(await comment(tx, token, 99, { body: 'x' }))
      const foreign = await bytesOf(await comment(tx, token, 3, { body: 'x' }))
      const malformed = await bytesOf(await comment(tx, token, '007', { body: 'x' }))
      expect(JSON.parse(missing).status).toBe(404)
      expect(foreign).toBe(missing)
      expect(malformed).toBe(missing)
      expect((await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.projectId, w.other.id))).length).toBe(otherEntries)
      // The two real misses are stored (the number was well formed); the malformed one answered before the transaction.
      expect((await everything(tx, w)).log).toBe(before.log + 2)
    })
  })

  it('answers 422 archived for an archived card', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await archiveCard(tx, O(w), w.slug, w.card)
      const res = await comment(tx, token, w.card, { body: 'late' })
      expect(res.status).toBe(422)
      expect((await json(res)).error.code).toBe('archived')
    })
  })

  it.each([[''], ['   '], ['​'], ['x'.repeat(10_001)]])('answers 400 with fields.body for the text %#', async (text) => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const res = await comment(tx, token, w.card, { body: text })
      expect(res.status).toBe(400)
      expect(Object.keys((await json(res)).error.fields)).toEqual(['body'])
    })
  })
})

describe('idempotency', () => {
  it('runs a request once for one key, and answers the second time with the same status, the same bytes and Idempotent-Replayed', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      const first = await create(tx, token, NEW, key)
      const counterAfterFirst = await counter(tx, w.id)
      const second = await create(tx, token, { priority: 'high', touchesUi: true, problem: 'It breaks', type: 'bug', title: 'From an agent' }, key) // reordered
      expect(second.status).toBe(first.status)
      expect(second.headers.get('idempotent-replayed')).toBe('true')
      expect(second.headers.get('cache-control')).toBe('no-store')
      expect(await second.text()).toBe(await first.text())
      expect(await cardCount(tx, w.id)).toBe(2)
      expect(await auditCount(tx, w.id, 'card.create')).toBe(2) // the world's card and this one
      expect((await rows(tx, w.id)).length).toBe(1)
      expect(await counter(tx, w.id)).toBe(counterAfterFirst)

      const ckey = uuid()
      const c1 = await comment(tx, token, w.card, { body: 'once' }, ckey)
      const c2 = await comment(tx, token, w.card, { body: 'once' }, ckey)
      expect(await c2.text()).toBe(await c1.text())
      expect(c2.headers.get('idempotent-replayed')).toBe('true')
      expect((await entriesOf(tx, w)).filter((e) => e.kind === 'comment')).toHaveLength(1)
      expect(await auditCount(tx, w.id, 'thread.comment')).toBe(1)
      expect((await rows(tx, w.id)).length).toBe(2)
    })
  })

  it('treats an absent priority and priority null as one request', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      await create(tx, token, { title: 't', type: 'bug' }, key)
      const again = await create(tx, token, { title: 't', type: 'bug', priority: null }, key)
      expect(again.headers.get('idempotent-replayed')).toBe('true')
      expect(await cardCount(tx, w.id)).toBe(2)
    })
  })

  it('answers 422 idempotency-key-reused for a different request, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      await create(tx, token, NEW, key)
      const other = await create(tx, token, { ...NEW, title: 'Another' }, key)
      expect(other.status).toBe(422)
      const body = await json(other)
      expect(body.error.code).toBe('idempotency-key-reused')
      expect(JSON.stringify(body)).not.toContain('From an agent')
      expect(other.headers.get('idempotent-replayed')).toBeNull()

      const ckey = uuid()
      await comment(tx, token, w.card, { body: 'one' }, ckey)
      await comment(tx, token, w.card, { body: 'one' }, ckey) // replay
      // A changed path number, and the same body on the other operation.
      const other2 = await createCard(tx, O(w), w.slug, { title: 'second', type: 'feature' })
      const n2 = other2.ok ? other2.value.number : 0
      expect((await comment(tx, token, n2, { body: 'one' }, ckey)).status).toBe(422)
      expect((await create(tx, token, { body: 'one' }, ckey)).status).toBe(400) // edge refusal first: an unknown field
      expect((await create(tx, token, { title: 'one', type: 'bug' }, ckey)).status).toBe(422)
      expect(await cardCount(tx, w.id)).toBe(3)
      expect((await rows(tx, w.id)).length).toBe(2)
    })
  })

  it('scopes a key to the membership: another agent and another project are first uses, the same membership\'s second token replays', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      await create(tx, token, NEW, key)

      const otherAgent = await agentMember(tx, w.id, `second-${randomUUID().slice(0, 8)}`)
      const otherToken = logs.track(await tokenFor(tx, w, otherAgent))
      const byOther = await create(tx, otherToken, NEW, key)
      expect(byOther.status).toBe(201)
      expect(byOther.headers.get('idempotent-replayed')).toBeNull()

      await tx.insert(schema.projectMembers).values({ projectId: w.other.id, userId: w.agent.id })
      const elsewhere = logs.track(await tokenFor(tx, w, w.agent.id, w.other.id, w.other.slug))
      const inOther = await create(tx, elsewhere, NEW, key)
      expect(inOther.status).toBe(201)
      expect(inOther.headers.get('idempotent-replayed')).toBeNull()

      // A second token of the first membership: the key was used by this membership, so it replays.
      const second = logs.track(await tokenFor(tx, w, w.agent.id))
      const replay = await create(tx, second, NEW, key)
      expect(replay.headers.get('idempotent-replayed')).toBe('true')
      expect(await cardCount(tx, w.id)).toBe(3) // the world's card, the first, the other agent's
    })
  })

  it('stores a refusal and replays it; a new key runs again', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await archiveCard(tx, O(w), w.slug, w.card)
      const key = uuid()
      const first = await comment(tx, token, w.card, { body: 'x' }, key)
      expect(first.status).toBe(422)
      expect((await rows(tx, w.id)).map((r) => r.status)).toEqual([422])
      const again = await comment(tx, token, w.card, { body: 'x' }, key)
      expect(again.status).toBe(422)
      expect(again.headers.get('idempotent-replayed')).toBe('true')
      expect(await again.text()).toBe(await first.text())
      expect((await rows(tx, w.id)).length).toBe(1)
      expect((await comment(tx, token, w.card, { body: 'x' }, uuid())).status).toBe(422)
      expect((await rows(tx, w.id)).length).toBe(2)
    })
  })

  it('stores nothing for a failure at the edge, so the same key then works as a first use', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      const good = { title: 't', type: 'bug' }
      const cases: [string, Response][] = [
        ['no key', await create(tx, token, good, null)],
        ['short key', await create(tx, token, good, '1234567')],
        ['wrong content type', await create(tx, token, good, key, { contentType: 'text/plain' })],
        ['no content type', await create(tx, token, good, key, { contentType: null })],
        ['bad json', await create(tx, token, '{"title":', key)],
        ['not an object', await create(tx, token, '[]', key)],
        ['unknown field', await create(tx, token, { ...good, project: w.other.slug }, key)],
        ['__proto__', await create(tx, token, '{"title":"t","type":"bug","__proto__":{"a":1}}', key)],
        ['a query', await create(tx, token, good, key, { query: '?project=x' })],
        ['a malformed number', await comment(tx, token, '0', { body: 'x' }, key)],
      ]
      const want = [400, 400, 415, 415, 400, 400, 400, 400, 400, 404]
      expect(cases.map(([, r]) => r.status)).toEqual(want)
      expect(await rows(tx, w.id)).toHaveLength(0)
      expect((await create(tx, token, good, key)).status).toBe(201)
      expect(await rows(tx, w.id)).toHaveLength(1)
    })
  })

  it('refuses a body that names a project or a creator and creates nothing anywhere', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const before = [await cardCount(tx, w.id), await cardCount(tx, w.other.id)]
      for (const extra of [{ createdByUserId: w.owner }, { project: w.other.slug }, { slug: w.other.slug }, { userId: w.owner }, { createdBy: w.owner }]) {
        const res = await create(tx, token, { title: 't', type: 'bug', ...extra })
        expect(res.status).toBe(400)
        expect(Object.keys((await json(res)).error.fields)).toEqual(['body'])
      }
      expect([await cardCount(tx, w.id), await cardCount(tx, w.other.id)]).toEqual(before)
    })
  })

  it('clears a key after 24 hours (the row stays as the log) and replays a key of 23 hours', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const key = uuid()
      await create(tx, token, NEW, key)
      await age(tx, dsql`project_id = ${w.id}`, '23 hours')
      const replay = await create(tx, token, NEW, key)
      expect(replay.headers.get('idempotent-replayed')).toBe('true')

      await age(tx, dsql`project_id = ${w.id}`, '25 hours')
      const [old] = await rows(tx, w.id)
      const fresh = await create(tx, token, NEW, key)
      expect(fresh.status).toBe(201)
      expect(fresh.headers.get('idempotent-replayed')).toBeNull()
      const log = await rows(tx, w.id)
      expect(log).toHaveLength(2)
      const cleared = log.find((r) => r.id === old!.id)!
      expect(cleared).toMatchObject({ idempotencyKey: null, requestHash: null, response: null })
      expect({ ...cleared, idempotencyKey: old!.idempotencyKey, requestHash: old!.requestHash, response: old!.response }).toEqual(old)
      expect(await cardCount(tx, w.id)).toBe(3)
    })
  })
})

describe('the re-check inside the write transaction', () => {
  /** Authenticates, applies the change by SQL, then runs the write with the context from before the change. */
  async function afterChange(tx: Tx, token: string, change: () => Promise<void>) {
    const req = writeRequest('/cards', { token, key: uuid(), body: NEW })
    const auth = await authenticateWith(tx as unknown as AuthDb, req)
    if (!auth.ok) throw new Error('should authenticate')
    await change()
    return cardsPost(tx as unknown as Db, auth.context, writeRequest('/cards', { token, key: uuid(), body: NEW }), {})
  }
  const unauthorized = async (res: Response) => {
    expect(res.status).toBe(401)
    expect((await json(res)).error.code).toBe('unauthorized')
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="agents-board"')
  }

  it.each([
    ['the token is revoked', (tx: Tx, w: World) => tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id}`)],
    ['the agent is disabled', (tx: Tx, w: World) => tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)],
    ['the project is archived', (tx: Tx, w: World) => tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)],
    ['the membership is removed', (tx: Tx, w: World) => tx.execute(dsql`delete from public.project_members where project_id = ${w.id} and user_id = ${w.agent.id}`)],
    ['the token expires', async (tx: Tx, w: World) => {
        // created_at is immutable; the triggers are off for this statement only (test, rolled back).
        await tx.execute(dsql`set local session_replication_role = replica`)
        await tx.execute(dsql`update public.agent_tokens set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where project_id = ${w.id}`)
        await tx.execute(dsql`set local session_replication_role = origin`)
      }],
  ])('answers the exact 401 and writes nothing when %s after authentication', async (_name, change) => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const plain = await bytesOf(await create(tx, undefined, NEW))
      const before = await everything(tx, w)
      const res = await afterChange(tx, token, async () => void (await change(tx, w)))
      await unauthorized(res.clone())
      expect(await bytesOf(res)).toBe(plain)
      expect(await everything(tx, w)).toEqual(before)
    })
  })
})

describe('the rate limit', () => {
  it('allows 30 writes a minute, answers the 31st with 429 and Retry-After and writes nothing, and still replays a stored key', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const keys = Array.from({ length: 30 }, () => uuid())
      for (const key of keys) expect((await comment(tx, token, w.card, { body: 'hi' }, key)).status).toBe(201)
      const entries = (await entriesOf(tx, w)).length
      const over = await comment(tx, token, w.card, { body: 'hi' }, uuid())
      expect(over.status).toBe(429)
      const wait = Number(over.headers.get('retry-after'))
      expect(wait).toBeGreaterThanOrEqual(1)
      expect(wait).toBeLessThanOrEqual(60)
      expect((await json(over)).error.code).toBe('rate-limited')
      expect((await entriesOf(tx, w)).length).toBe(entries)
      expect((await rows(tx, w.id)).length).toBe(30)
      const replay = await comment(tx, token, w.card, { body: 'hi' }, keys[4])
      expect(replay.status).toBe(201)
      expect(replay.headers.get('idempotent-replayed')).toBe('true')
      expect((await rows(tx, w.id)).length).toBe(30)
    })
  })

  it('counts the last hour: 300 rows of 30 minutes ago block with Retry-After about 1800, rows older than an hour do not', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await seedRows(tx, w, w.agent.id, 300, '30 minutes')
      const res = await comment(tx, token, w.card, { body: 'hi' })
      expect(res.status).toBe(429)
      const wait = Number(res.headers.get('retry-after'))
      expect(wait).toBeGreaterThanOrEqual(1700)
      expect(wait).toBeLessThanOrEqual(1800)
      await age(tx, dsql`project_id = ${w.id}`, '61 minutes')
      expect((await comment(tx, token, w.card, { body: 'hi' })).status).toBe(201)
    })
  })

  it('counts refusals: 30 refusals block a valid write', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const archived = await createCard(tx, O(w), w.slug, { title: 'old', type: 'feature' })
      const n = archived.ok ? archived.value.number : 0
      await archiveCard(tx, O(w), w.slug, n)
      for (let i = 0; i < 30; i++) expect((await comment(tx, token, n, { body: 'x' })).status).toBe(422)
      expect((await comment(tx, token, w.card, { body: 'fine' })).status).toBe(429)
    })
  })

  it('is per token: the same agent\'s second token is not limited by the first token\'s rows', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await seedRows(tx, w, w.agent.id, 30, '10 seconds')
      expect((await comment(tx, token, w.card, { body: 'hi' })).status).toBe(429)
      const second = logs.track(await tokenFor(tx, w, w.agent.id))
      expect((await comment(tx, second, w.card, { body: 'hi' })).status).toBe(201)
    })
  })
})

describe('what an agent may never do has no route', () => {
  it('answers 404 unknown-path through the catch-all and changes nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const before = await everything(tx, w)
      for (const path of [`/cards/${w.card}/approve`, `/cards/${w.card}/archive`, `/cards/${w.card}/send-back`, `/cards/${w.card}/decisions/2/pick`, `/cards/${w.card}/entries/2/remove`, '/members', '/tokens']) {
        const res = await write(tx, 'unknown-path', unknownPath, path, { path: path.split('/').filter(Boolean) }, { token, key: uuid(), body: {} })
        expect(res.status, path).toBe(404)
        expect((await json(res)).error.code).toBe('unknown-path')
      }
      expect(await everything(tx, w)).toEqual(before)
      expect((await cardRow(tx, w)).archivedAt).toBeNull()
    })
  })
})

describe('logs', () => {
  it('hold no token, key or request text after all of the above kinds of call', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const text = logs.forbid('PRIVATE-REQUEST-TEXT-9f8e7d')
      await create(tx, token, { title: text, type: 'bug' })
      await comment(tx, token, w.card, { body: text })
      await comment(tx, token, 999, { body: text })
      await create(tx, token, '{"title":' + text)
      logs.assertClean()
    })
  })
})

