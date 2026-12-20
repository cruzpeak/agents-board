import { randomUUID } from 'node:crypto'
import { eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import {
  blockPost,
  cardPatch,
  criteriaPost,
  criterionDelete,
  criterionPatch,
  linksPut,
  messagesPost,
  movePost,
  unblockPost,
} from '@/lib/agent-api/handlers'
import type { Op } from '@/lib/agent-api/frame'
import type { WriteOperation } from '@/lib/agent-api/write-frame'
import { authenticateWith, type AuthDb } from '@/lib/agent-auth/authenticate'
import { archiveCard, blockCard, createCard, setCardLinks } from '@/lib/cards/data'
import { askQuestion } from '@/lib/threads/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { sql } from './helpers'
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
  rows,
  seedRows,
  snap,
  tokenFor,
  write,
  writeRequest,
  type WriteInit,
} from './agent-api-support'
import { O, agentMember, cardRow, entriesOf, inRollback, world, type Tx, type World } from './threads-support'
import { COMPLETE, blocker, mk, put, stageKeyOf } from './workflow-support'

// The card writes of the REST API (task A7b1): PATCH /cards/{n}, PUT .../links, the three criterion routes, move, block and unblock,
// each through the write frame (`handleWith`, then the frame's own transaction, a savepoint here) against real rows. Every test runs
// in a transaction that is rolled back. Tokens are throwaway values made by the code under test and kept in memory; keys are random
// UUIDs; neither is ever printed.

afterAll(async () => {
  await sql.end()
})

const logs = captureLogs()
const uuid = () => logs.forbid(randomUUID())

const HANDOFF = { note: 'Moved it on', verified: 'Unit tests pass', notVerified: 'Not run on staging', nextStep: 'QA to check it' }

// --------------------------------------------------------------------------------------------------------------- the routes

type Params = Record<string, string>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Op<any>

type Route = {
  name: string
  op: WriteOperation
  method: NonNullable<WriteInit['method']>
  handler: AnyOp
  path: (n: number | string, k?: number | string) => string
  params: (n: number | string, k?: number | string) => Params
  /** A valid body for a card at version `v`. */
  body: (v: number) => Record<string, unknown>
  status: number
  action: string
  /** Puts the card in the state the route needs before the version is read. */
  prepare?: (tx: Tx, w: World, n: number) => Promise<void>
  /** A route with `{k}`. */
  criterion?: boolean
  /** The success body for a card that was at version `v` and wrote entry `entry`. */
  answer: (n: number, v: number, entry: number) => Record<string, unknown>
}

const card = (n: number, v: number, extra: Record<string, unknown> = {}) => ({ number: n, version: v, changed: true, ...extra })

const ROUTES: Route[] = [
  {
    name: 'edit-card',
    op: 'edit-card',
    method: 'PATCH',
    handler: cardPatch,
    path: (n) => `/cards/${n}`,
    params: (n) => ({ number: String(n) }),
    body: (v) => ({ baseVersion: v, title: 'Changed by an agent' }),
    status: 200,
    action: 'card.edit',
    answer: (n, v, entry) => ({ card: card(n, v + 1, { returned: false }), entry: { number: entry } }),
  },
  {
    name: 'set-links',
    op: 'set-links',
    method: 'PUT',
    handler: linksPut,
    path: (n) => `/cards/${n}/links`,
    params: (n) => ({ number: String(n) }),
    body: (v) => ({ baseVersion: v, branch: 'feature-x', prUrl: null, stagingUrl: null, commitSha: null }),
    status: 200,
    action: 'card.set_links',
    answer: (n, v, entry) => ({ card: card(n, v + 1), entry: { number: entry } }),
  },
  {
    name: 'add-criterion',
    op: 'add-criterion',
    method: 'POST',
    handler: criteriaPost,
    path: (n) => `/cards/${n}/criteria`,
    params: (n) => ({ number: String(n) }),
    body: (v) => ({ baseVersion: v, text: 'A new criterion' }),
    status: 201,
    action: 'card.criterion_add',
    answer: (n, v, entry) => ({ card: card(n, v + 1, { returned: false }), criterion: { number: 2 }, entry: { number: entry } }),
  },
  {
    name: 'edit-criterion',
    op: 'edit-criterion',
    method: 'PATCH',
    handler: criterionPatch,
    path: (n, k = 1) => `/cards/${n}/criteria/${k}`,
    params: (n, k = 1) => ({ number: String(n), criterion: String(k) }),
    body: (v) => ({ baseVersion: v, text: 'An edited criterion' }),
    status: 200,
    action: 'card.criterion_edit',
    criterion: true,
    answer: (n, v, entry) => ({ card: card(n, v + 1, { returned: false }), criterion: { number: 1 }, entry: { number: entry } }),
  },
  {
    name: 'remove-criterion',
    op: 'remove-criterion',
    method: 'DELETE',
    handler: criterionDelete,
    path: (n, k = 1) => `/cards/${n}/criteria/${k}`,
    params: (n, k = 1) => ({ number: String(n), criterion: String(k) }),
    body: (v) => ({ baseVersion: v }),
    status: 200,
    action: 'card.criterion_remove',
    criterion: true,
    answer: (n, v, entry) => ({ card: card(n, v + 1, { returned: false }), criterion: { number: 1 }, entry: { number: entry } }),
  },
  {
    name: 'move-card',
    op: 'move-card',
    method: 'POST',
    handler: movePost,
    path: (n) => `/cards/${n}/move`,
    params: (n) => ({ number: String(n) }),
    body: () => ({ from: 'refining', to: 'backlog', ...HANDOFF }),
    status: 200,
    action: 'card.move',
    answer: (n, v, entry) => ({ card: card(n, v + 1), entry: { number: entry } }),
  },
  {
    name: 'block-card',
    op: 'block-card',
    method: 'POST',
    handler: blockPost,
    path: (n) => `/cards/${n}/block`,
    params: (n) => ({ number: String(n) }),
    body: () => ({ reason: 'Waiting for the vendor' }),
    status: 200,
    action: 'card.block',
    answer: (n, v, entry) => ({ card: card(n, v + 1), entry: { number: entry } }),
  },
  {
    name: 'unblock-card',
    op: 'unblock-card',
    method: 'POST',
    handler: unblockPost,
    path: (n) => `/cards/${n}/unblock`,
    params: (n) => ({ number: String(n) }),
    body: () => ({}),
    status: 200,
    action: 'card.unblock',
    prepare: async (tx, w, n) => {
      await blockCard(tx, O(w), w.slug, n, { reason: 'Held by the owner' })
    },
    answer: (n, v, entry) => ({ card: card(n, v + 1), entry: { number: entry } }),
  },
]

// ------------------------------------------------------------------------------------------------------------------ helpers

async function setup(tx: Tx) {
  const w = await world(tx)
  // The agent has NO role: an agent member writes cards and threads without one (decision 33; specs/features/agents.md).
  const token = logs.track(await tokenFor(tx, w, w.agent.id))
  return { w, token }
}

/** A card that passes the checklist (all texts, one criterion with number 1), in Refining, with a stage the move route can leave. */
async function fresh(tx: Tx, w: World, key = 'refining') {
  const n = await mk(tx, w, key)
  return { n, v: (await cardRow(tx, w, n)).version }
}

type Send = { n?: number | string; k?: number | string; body?: unknown; key?: string | null; extra?: WriteInit }
function send(tx: Tx, token: string | undefined, r: Route, a: Send = {}) {
  const n = a.n ?? 1
  const init: WriteInit = {
    method: r.method,
    token,
    key: a.key === null ? undefined : (a.key ?? uuid()),
    body: a.body,
    ...a.extra,
  }
  return write(tx, r.op, r.handler, r.path(n, a.k), r.params(n, a.k), init)
}
const comment = (tx: Tx, token: string | undefined, n: number | string, body: unknown, key: string = uuid()) =>
  write(tx, 'post-comment', messagesPost, `/cards/${n}/messages`, { number: String(n) }, { token, key, body })

// -------------------------------------------------------------------------------------------------------- every route, the same checks

describe.each(ROUTES)('$name', (r) => {
  it('succeeds as the agent: the exact answer, the change, one audit row, one log row, and the entry it wrote', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      await r.prepare?.(tx, w, n)
      const v = (await cardRow(tx, w, n)).version
      const key = uuid()
      const before = await logCount(tx, w)
      const idsBefore = await logIds(tx, w.id)
      const res = await send(tx, token, r, { n, key, body: r.body(v) })
      const body = await json(res)
      expect(res.status, JSON.stringify(body)).toBe(r.status)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('idempotent-replayed')).toBeNull()
      const entry = body.entry.number as number
      expect(body).toEqual(r.answer(n, v, entry))

      // The entry is the one the write made, by the agent; the card's version is the one answered.
      const c = await cardRow(tx, w, n)
      expect(c.version).toBe(v + 1)
      expect(c.lastEntryNumber).toBe(entry)
      const written = (await entriesOf(tx, w, n)).find((e) => e.number === entry)
      expect(written?.authorUserId).toBe(w.agent.id)

      const audits = await auditsOf(tx, w, r.action)
      expect(audits.filter((a) => a.actorUserId === w.agent.id)).toHaveLength(1)
      expect(await logCount(tx, w)).toBe(before + 1)
      const logged = await newLogRow(tx, w.id, idsBefore)
      expect(logged).toMatchObject({ operation: r.op, status: r.status, cardNumber: n, entryNumber: entry, userId: w.agent.id, via: 'rest', idempotencyKey: key, response: body })
      expect(logged.requestHash).toMatch(/^[0-9a-f]{64}$/)
    })
  })

  it('answers 404 with the same bytes for a missing card, a malformed number and another project\'s card, and writes nothing in either', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await fresh(tx, w)
      // Card 3 exists only in the other project.
      for (const title of ['a', 'b', 'c']) await createCard(tx, O(w), w.other.slug, { title, type: 'feature' })
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const missing = await bytesOf(await send(tx, token, r, { n: 99, body: r.body(1) }))
      const foreign = await bytesOf(await send(tx, token, r, { n: 3, body: r.body(1) }))
      const malformed = await bytesOf(await send(tx, token, r, { n: '007', body: r.body(1) }))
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
      const { n, v } = await fresh(tx, w)
      await archiveCard(tx, O(w), w.slug, n)
      const version = (await cardRow(tx, w, n)).version
      void v
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const idsBefore = await logIds(tx, w.id)
      await expectRefused(tx, w, await send(tx, token, r, { n, body: r.body(version) }), 422, 'archived')
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(rowsBefore + 1)
      expect(await newLogRow(tx, w.id, idsBefore)).toMatchObject({ operation: r.op, status: 422, cardNumber: n, entryNumber: null })
    })
  })

  it.each([
    ['the token is revoked', (tx: Tx, w: World) => tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id}`)],
    ['the agent is disabled', (tx: Tx, w: World) => tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)],
  ])('answers the exact 401 and writes nothing when %s after authentication', async (_name, change) => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const plain = await bytesOf(await send(tx, undefined, r, { n, body: r.body(v) }))
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const req = writeRequest(r.path(n), { method: r.method, token, key: uuid(), body: r.body(v) })
      const auth = await authenticateWith(tx as unknown as AuthDb, req)
      if (!auth.ok) throw new Error('should authenticate')
      await change(tx, w)
      const res = await r.handler(tx as unknown as Db, auth.context, writeRequest(r.path(n), { method: r.method, token, key: uuid(), body: r.body(v) }), r.params(n))
      expect(res.status).toBe(401)
      expect(await bytesOf(res)).toBe(plain)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(rowsBefore)
    })
  })

  it('replays one key: one change, one log row, byte-identical second answer with Idempotent-Replayed', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      await r.prepare?.(tx, w, n)
      const v = (await cardRow(tx, w, n)).version
      const key = uuid()
      const first = await send(tx, token, r, { n, key, body: r.body(v) })
      expect(first.status).toBe(r.status)
      const afterFirst = await snap(tx, w)
      const firstBytes = await first.text()
      const rowsAfter = await logCount(tx, w)
      const second = await send(tx, token, r, { n, key, body: r.body(v) })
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
      const { n } = await fresh(tx, w)
      await r.prepare?.(tx, w, n)
      const v = (await cardRow(tx, w, n)).version
      const key = uuid()
      expect((await send(tx, token, r, { n, key, body: r.body(v) })).status).toBe(r.status)
      const afterFirst = await snap(tx, w)
      const changed = { ...r.body(v), ...(r.name === 'unblock-card' ? {} : r.name === 'move-card' ? { note: 'Another summary' } : r.name === 'block-card' ? { reason: 'Another reason' } : { baseVersion: v + 5 }) }
      const bodies = r.name === 'unblock-card' ? [] : [changed]
      for (const body of bodies) await expectRefused(tx, w, await send(tx, token, r, { n, key, body }), 422, 'idempotency-key-reused')
      // Another route of the same card, with the same key.
      await expectRefused(tx, w, await comment(tx, token, n, { body: 'hello' }, key), 422, 'idempotency-key-reused')
      // Another number of the same route (the criterion's `{k}`, or the card's `{n}`).
      if (r.criterion) await expectRefused(tx, w, await send(tx, token, r, { n, k: 2, key, body: r.body(v) }), 422, 'idempotency-key-reused')
      else await expectRefused(tx, w, await send(tx, token, r, { n: n + 1, key, body: r.body(v) }), 422, 'idempotency-key-reused')
      expect(await snap(tx, w)).toEqual(afterFirst)
    })
  })

  it('answers 429 with Retry-After at 30 writes a minute, writes nothing and stores nothing; a refusal adds exactly one row', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      // A refusal counts: archive-free, a stale or unknown card gives one stored row.
      const first = await send(tx, token, r, { n: 99, body: r.body(v) })
      expect(first.status).toBe(404)
      expect(await logCount(tx, w)).toBe(1)
      await seedRows(tx, w, w.agent.id, 29)
      const before = await snap(tx, w)
      const rowsBefore = await logCount(tx, w)
      const res = await send(tx, token, r, { n, body: r.body(v) })
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toMatch(/^([1-9]|[1-5][0-9]|60)$/)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(rowsBefore)
    })
  })

  it('refuses a missing or empty body, the wrong type, and a body that names another project, before anything is written', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const before = await snap(tx, w)
      expect((await send(tx, token, r, { n, extra: { contentType: null }, body: JSON.stringify(r.body(v)) })).status).toBe(415)
      expect((await send(tx, token, r, { n, body: '' })).status).toBe(400)
      expect((await send(tx, token, r, { n, body: { ...r.body(v), project: 'x' } })).status).toBe(400)
      expect((await send(tx, token, r, { n, body: { ...r.body(v), slug: w.other.slug } })).status).toBe(400)
      expect((await send(tx, token, r, { n, key: null, body: r.body(v) })).status).toBe(400)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(0)
    })
  })
})

// ------------------------------------------------------------------------------------------------------ PATCH: merge and freeze

describe('PATCH /cards/{n}', () => {
  const edit = ROUTES[0]!

  it('changes only the fields sent: every other column, the links, criteria, stage and block stay as they were', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const before = await cardRow(tx, w, n)
      const res = await send(tx, token, edit, { n, body: { baseVersion: v, title: 'Only the title' } })
      expect(res.status).toBe(200)
      const after = await cardRow(tx, w, n)
      const skip = new Set(['title', 'version', 'updatedAt', 'lastEntryNumber'])
      for (const key of Object.keys(before) as (keyof typeof before)[]) {
        if (!skip.has(key)) expect(after[key], key).toEqual(before[key])
      }
      expect(after.title).toBe('Only the title')
      expect(await stageKeyOf(tx, w, n)).toBe('refining')
    })
  })

  it('clears the priority with null, sets a boolean to false, and clears a text with ""', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const n = await mk(tx, w, 'backlog', { priority: 'high', touchesUi: 'on' })
      const before = await cardRow(tx, w, n)
      expect(before).toMatchObject({ priority: 'high', touchesUi: true })
      const res = await send(tx, token, edit, { n, body: { baseVersion: before.version, priority: null, touchesUi: false } })
      expect(res.status).toBe(200)
      expect(await cardRow(tx, w, n)).toMatchObject({ priority: null, touchesUi: false, problem: before.problem })
      const v2 = (await cardRow(tx, w, n)).version
      expect((await send(tx, token, edit, { n, body: { baseVersion: v2, releaseNotes: '' } })).status).toBe(200)
      expect((await cardRow(tx, w, n)).releaseNotes).toBe('')
    })
  })

  it('answers changed:false with no bump, no entry and no audit row when every sent field equals the stored one, and stores the answer', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const entries = (await entriesOf(tx, w, n)).length
      const audits = (await auditsOf(tx, w, 'card.edit')).length
      const idsBefore = await logIds(tx, w.id)
      const res = await send(tx, token, edit, { n, body: { baseVersion: v, title: COMPLETE.title, problem: COMPLETE.problem } })
      expect(res.status).toBe(200)
      expect(await json(res)).toEqual({ card: { number: n, version: v, changed: false, returned: false }, entry: null })
      expect((await cardRow(tx, w, n)).version).toBe(v)
      expect((await entriesOf(tx, w, n)).length).toBe(entries)
      expect((await auditsOf(tx, w, 'card.edit')).length).toBe(audits)
      expect(await newLogRow(tx, w.id, idsBefore)).toMatchObject({ status: 200, entryNumber: null })
    })
  })

  it('answers 409 stale with currentVersion when the version is behind, also after another change to a different field; nothing is written', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      // The OWNER changes a link through the data function: the version moves although the agent's field was not touched.
      expect((await setCardLinks(tx, O(w), w.slug, n, v, { branch: 'owner-branch' })).ok).toBe(true)
      const now = (await cardRow(tx, w, n)).version
      const body = await refusing(tx, w, () => send(tx, token, edit, { n, body: { baseVersion: v, title: 'Late' } }), 409, 'stale')
      expect(body.error.currentVersion).toBe(now)
      expect((await send(tx, token, edit, { n, body: { baseVersion: now, title: 'On time' } })).status).toBe(200)
    })
  })

  it('answers 400 invalid with the data layer\'s field names', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const before = await snap(tx, w)
      const body = await expectRefused(tx, w, await send(tx, token, edit, { n, body: { baseVersion: v, title: '   ', problem: 'x'.repeat(10_001) } }), 400, 'invalid')
      expect(Object.keys(body.error.fields).sort()).toEqual(['problem', 'title'])
      expect(await snap(tx, w)).toEqual(before)
    })
  })

  it('answers 400 invalid for a body with only baseVersion', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const res = await send(tx, token, edit, { n, body: { baseVersion: v, confirmReturn: true } })
      expect(res.status).toBe(400)
      expect((await json(res)).error.fields).toEqual({ body: 'Send at least one field to change.' })
      expect(await logCount(tx, w)).toBe(0)
    })
  })

  it('on an approved card: 422 needs-confirmation without confirmReturn, a return with it (the edit_return handoff, approval cleared)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w, 'ready')
      const before = await snap(tx, w)
      await expectRefused(tx, w, await send(tx, token, edit, { n, body: { baseVersion: v, title: 'Unconfirmed' } }), 422, 'needs-confirmation')
      expect(await snap(tx, w)).toEqual(before)

      const res = await send(tx, token, edit, { n, body: { baseVersion: v, title: 'Confirmed', confirmReturn: true } })
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.card).toEqual({ number: n, version: v + 1, changed: true, returned: true })
      const c = await cardRow(tx, w, n)
      expect(await stageKeyOf(tx, w, n)).toBe('refining')
      expect([c.approvedByUserId, c.approvedAt, c.approvedVersion]).toEqual([null, null, null])
      const handoff = (await entriesOf(tx, w, n)).find((e) => e.number === body.entry.number)
      expect(handoff?.kind).toBe('handoff')
      expect(handoff?.stageChangeId).not.toBeNull()
      const [change] = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.id, handoff!.stageChangeId!))
      expect(change?.kind).toBe('edit_return')
    })
  })

  it('in awaiting-approval, a patch that empties a required text returns the card without confirmReturn', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w, 'awaiting-approval')
      const res = await send(tx, token, edit, { n, body: { baseVersion: v, problem: '' } })
      expect(res.status).toBe(200)
      expect((await json(res)).card.returned).toBe(true)
      expect(await stageKeyOf(tx, w, n)).toBe('refining')
    })
  })

  it('answers 422 no-stage when the return needs a Refining stage and there is none, writing nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w, 'ready')
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'refining'`)
      const before = await snap(tx, w)
      await expectRefused(tx, w, await send(tx, token, edit, { n, body: { baseVersion: v, title: 'x', confirmReturn: true } }), 422, 'no-stage')
      expect(await snap(tx, w)).toEqual(before)
    })
  })
})

describe('PUT /cards/{n}/links', () => {
  const links = ROUTES[1]!

  it('changes links on an approved card without a return, keeping the approval', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w, 'ready')
      const res = await send(tx, token, links, { n, body: links.body(v) })
      expect(res.status).toBe(200)
      expect(await stageKeyOf(tx, w, n)).toBe('ready')
      expect((await cardRow(tx, w, n)).approvedAt).not.toBeNull()
      expect(await cardRow(tx, w, n)).toMatchObject({ branch: 'feature-x', prUrl: null })
    })
  })

  it('answers changed:false with no entry when nothing changes, and 400 for a bad URL, a branch with a space and a non-hex commit', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const same = await send(tx, token, links, { n, body: { baseVersion: v, branch: null, prUrl: null, stagingUrl: null, commitSha: null } })
      expect(await json(same)).toEqual({ card: { number: n, version: v, changed: false }, entry: null })
      for (const [field, value] of [['prUrl', 'ftp://x'], ['branch', 'a b'], ['commitSha', 'xyz1234']] as const) {
        // A data-layer refusal: stored with its key, one log row, nothing else written.
        const body = await refusing(tx, w, () => send(tx, token, links, { n, body: { baseVersion: v, branch: null, prUrl: null, stagingUrl: null, commitSha: null, [field]: value } }), 400, 'invalid')
        expect(Object.keys(body.error.fields), field).toEqual([field])
      }
    })
  })

  it('answers 409 stale for a base version that is behind (the owner changed the card since), and for one that is ahead', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      expect((await setCardLinks(tx, O(w), w.slug, n, v, { branch: 'owner-branch' })).ok).toBe(true)
      const now = (await cardRow(tx, w, n)).version
      expect(now).toBe(v + 1)
      const behind = await refusing(tx, w, () => send(tx, token, links, { n, body: links.body(v) }), 409, 'stale')
      expect(behind.error.currentVersion).toBe(now)
      const ahead = await refusing(tx, w, () => send(tx, token, links, { n, body: links.body(now + 3) }), 409, 'stale')
      expect(ahead.error.currentVersion).toBe(now)
    })
  })
})

describe('the criterion routes', () => {
  const [, , add, editC, remove] = ROUTES as [Route, Route, Route, Route, Route]

  it('adds, edits and removes a criterion; the same text is changed:false; removing returns an approved card only with confirmReturn', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const added = await send(tx, token, add, { n, body: { baseVersion: v, text: 'Second' } })
      expect(added.status).toBe(201)
      expect((await json(added)).criterion).toEqual({ number: 2 })
      const v1 = (await cardRow(tx, w, n)).version
      const same = await send(tx, token, editC, { n, k: 2, body: { baseVersion: v1, text: 'Second' } })
      expect(await json(same)).toEqual({ card: { number: n, version: v1, changed: false, returned: false }, criterion: { number: 2 }, entry: null })
      const removed = await send(tx, token, remove, { n, k: 2, body: { baseVersion: v1 } })
      expect(removed.status).toBe(200)
      const left = await tx.select().from(schema.cardAcceptanceCriteria).where(eq(schema.cardAcceptanceCriteria.cardId, (await cardRow(tx, w, n)).id))
      expect(left.map((c) => c.number)).toEqual([1])
    })
  })

  it('on an approved card the three writes ask for confirmReturn, then return the card', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (const r of [add, editC, remove]) {
        const { n, v } = await fresh(tx, w, 'ready')
        await expectRefused(tx, w, await send(tx, token, r, { n, body: r.body(v) }), 422, 'needs-confirmation')
        const res = await send(tx, token, r, { n, body: { ...r.body(v), confirmReturn: true } })
        expect(res.status, r.name).toBeLessThan(300)
        expect((await json(res)).card.returned, r.name).toBe(true)
        expect(await stageKeyOf(tx, w, n)).toBe('refining')
      }
    })
  })

  it('answers a malformed {k} with the criterion 404 before the body (no Content-Type needed, no row) and an unknown {k} with the same bytes from the data layer (one row)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      let logged = 0
      for (const r of [editC, remove]) {
        const malformed = await send(tx, token, r, { n, k: '01', extra: { contentType: null }, body: undefined })
        expect(malformed.status).toBe(404)
        const bytes = await bytesOf(malformed)
        expect(JSON.parse(bytes).body).toContain('no such criterion')
        expect(await logCount(tx, w)).toBe(logged)
        const unknown = await send(tx, token, r, { n, k: 99, body: r.body(v) })
        expect(await bytesOf(unknown)).toBe(bytes)
        logged += 1
        expect(await logCount(tx, w)).toBe(logged)
      }
    })
  })

  it('answers 400 invalid for an empty criterion text', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      // A data-layer refusal (the text is a string): stored, one log row, nothing else written.
      const body = await refusing(tx, w, () => send(tx, token, add, { n, body: { baseVersion: v, text: '   ' } }), 400, 'invalid')
      expect(Object.keys(body.error.fields)).toEqual(['text'])
    })
  })

  describe('the DELETE body', () => {
    it('with no body and no Content-Type is 415 and removes nothing, nothing stored', async () => {
      await inRollback(async (tx) => {
        const { w, token } = await setup(tx)
        const { n } = await fresh(tx, w)
        const before = await snap(tx, w)
        const res = await send(tx, token, remove, { n, body: undefined, extra: { contentType: null } })
        expect(res.status).toBe(415)
        expect(await snap(tx, w)).toEqual(before)
        expect(await logCount(tx, w)).toBe(0)
      })
    })

    it('with Content-Type and an empty body is 400 bad-json; with {} it is 400 for baseVersion; with { baseVersion } it removes', async () => {
      await inRollback(async (tx) => {
        const { w, token } = await setup(tx)
        const { n, v } = await fresh(tx, w)
        const empty = await send(tx, token, remove, { n, body: '' })
        expect(empty.status).toBe(400)
        expect((await json(empty)).error.code).toBe('bad-json')
        const none = await send(tx, token, remove, { n, body: {} })
        expect(none.status).toBe(400)
        expect(Object.keys((await json(none)).error.fields)).toEqual(['baseVersion'])
        expect(await logCount(tx, w)).toBe(0)
        const ok = await send(tx, token, remove, { n, body: { baseVersion: v } })
        expect(ok.status).toBe(200)
        expect((await cardRow(tx, w, n)).version).toBe(v + 1)
      })
    })
  })
})

// ------------------------------------------------------------------------------------------------------------------- move

describe('POST /cards/{n}/move', () => {
  const move = ROUTES[5]!
  const mv = (tx: Tx, token: string, n: number, body: Record<string, unknown>) => send(tx, token, move, { n, body })

  it('refuses an agent move without a handoff with all four fields named in order, and one with only a note with the other three', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      const before = await snap(tx, w)
      const none = await expectRefused(tx, w, await mv(tx, token, n, { from: 'refining', to: 'backlog' }), 422, 'handoff-incomplete')
      expect(none.error.missing).toEqual(['note', 'verified', 'notVerified', 'nextStep'])
      const some = await expectRefused(tx, w, await mv(tx, token, n, { from: 'refining', to: 'backlog', note: 'Moved' }), 422, 'handoff-incomplete')
      expect(some.error.missing).toEqual(['verified', 'notVerified', 'nextStep'])
      expect(await snap(tx, w)).toEqual(before)
      expect((await rows(tx, w.id)).map((r) => r.status).sort()).toEqual([422, 422])
    })
  })

  it('moves with the four fields, writing the handoff entry, and moves from qa-on-pre straight to done (decision 33)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      const res = await mv(tx, token, n, { from: 'refining', to: 'backlog', ...HANDOFF })
      expect(res.status).toBe(200)
      const body = await json(res)
      expect((await entriesOf(tx, w, n)).find((e) => e.number === body.entry.number)?.kind).toBe('handoff')
      expect(await stageKeyOf(tx, w, n)).toBe('backlog')
      const { n: m } = await fresh(tx, w, 'qa-on-pre')
      const done = await mv(tx, token, m, { from: 'qa-on-pre', to: 'done', ...HANDOFF })
      expect(done.status).toBe(200)
      expect(await stageKeyOf(tx, w, m)).toBe('done')
    })
  })

  it('answers changed:false with no entry when the card is already in the target stage', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n, v } = await fresh(tx, w)
      const res = await mv(tx, token, n, { from: 'refining', to: 'refining', ...HANDOFF })
      expect(await json(res)).toEqual({ card: { number: n, version: v, changed: false }, entry: null })
    })
  })

  it('answers 422 not-allowed for a move to Ready, 409 stage-changed with the names, 422 no-stage for an archived target', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      const ready = await refusing(tx, w, () => mv(tx, token, n, { from: 'refining', to: 'ready', ...HANDOFF }), 422, 'not-allowed')
      expect(ready.error).toMatchObject({ from: 'refining', to: 'ready' })
      const stale = await refusing(tx, w, () => mv(tx, token, n, { from: 'backlog', to: 'refining', ...HANDOFF }), 409, 'stage-changed')
      expect(stale.error).toMatchObject({ from: 'backlog', current: 'refining' })
      expect(typeof stale.error.fromName).toBe('string')
      expect(typeof stale.error.currentName).toBe('string')
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'backlog'`)
      await refusing(tx, w, () => mv(tx, token, n, { from: 'refining', to: 'backlog', ...HANDOFF }), 422, 'no-stage')
    })
  })

  it('answers 422 refining-full with the limit and count, and 422 not-ready with the missing checklist keys', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await tx.execute(dsql`update public.project_stages set wip_limit = 1 where project_id = ${w.id} and key = 'refining'`)
      await fresh(tx, w, 'refining')
      const waiting = await fresh(tx, w, 'backlog')
      const full = await refusing(tx, w, () => mv(tx, token, waiting.n, { from: 'backlog', to: 'refining', ...HANDOFF }), 422, 'refining-full')
      expect(full.error).toMatchObject({ limit: 1, count: 1 })
      await tx.execute(dsql`update public.project_stages set wip_limit = null where project_id = ${w.id} and key = 'refining'`)
      const bare = await createCard(tx, O(w), w.slug, { title: 'Bare', type: 'feature' })
      if (!bare.ok) throw new Error('could not create')
      await put(tx, w, bare.value.number, 'refining')
      const notReady = await refusing(tx, w, () => mv(tx, token, bare.value.number, { from: 'refining', to: 'awaiting-approval', ...HANDOFF }), 422, 'not-ready')
      expect(notReady.error.missing.length).toBeGreaterThan(0)
    })
  })

  it('answers 422 blocking-open for a forward move with an open blocking question, and moves a card the owner blocked (the flag is no hold)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const held = await fresh(tx, w)
      const q = await blocker(tx, w, held.n)
      const open = await refusing(tx, w, () => mv(tx, token, held.n, { from: 'refining', to: 'awaiting-approval', ...HANDOFF }), 422, 'blocking-open')
      expect(open.error.open).toEqual([{ number: q, kind: 'question' }])
      expect(open.error.openCount).toBe(1)

      const flagged = await fresh(tx, w)
      await blockCard(tx, O(w), w.slug, flagged.n, { reason: 'On hold' })
      expect((await mv(tx, token, flagged.n, { from: 'refining', to: 'backlog', ...HANDOFF })).status).toBe(200)
    })
  })

  it('keeps a refusal with 25 open blocking questions under 8,192 bytes: 20 listed, openCount 25', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      for (let i = 0; i < 25; i++) await askQuestion(tx, O(w), w.slug, n, { body: `Question ${i}`, toRoleId: w.roles.qa, blocking: 'on' })
      const res = await mv(tx, token, n, { from: 'refining', to: 'awaiting-approval', ...HANDOFF })
      const body = await expectRefused(tx, w, res, 422, 'blocking-open')
      expect(body.error.open).toHaveLength(20)
      expect(body.error.openCount).toBe(25)
      const [stored] = await tx.execute<{ size: number }>(dsql`select octet_length(response::text)::int as size from public.agent_api_writes where project_id = ${w.id} order by created_at desc limit 1`)
      expect(stored!.size).toBeLessThan(8192)
    })
  })
})

// ---------------------------------------------------------------------------------------------------------- block, unblock

describe('block and unblock', () => {
  const [, , , , , , block, unblock] = ROUTES as [Route, Route, Route, Route, Route, Route, Route, Route]

  it('blocks, answers changed:false for the same reason and replaces a different one; unblocks a card the owner blocked; unblock again is changed:false', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      expect((await send(tx, token, block, { n, body: { reason: 'Why' } })).status).toBe(200)
      const same = await json(await send(tx, token, block, { n, body: { reason: 'Why' } }))
      expect(same).toMatchObject({ card: { changed: false }, entry: null })
      const replaced = await json(await send(tx, token, block, { n, body: { reason: 'Other' } }))
      expect(replaced.card.changed).toBe(true)
      expect((await cardRow(tx, w, n)).blockedReason).toBe('Other')

      await blockCard(tx, O(w), w.slug, n, { reason: 'Owner hold' })
      expect((await send(tx, token, unblock, { n, body: {} })).status).toBe(200)
      expect((await cardRow(tx, w, n)).blockedReason).toBeNull()
      expect(await json(await send(tx, token, unblock, { n, body: {} }))).toMatchObject({ card: { changed: false }, entry: null })
      // One stored row per call, changed or not.
      expect((await rows(tx, w.id)).filter((r) => r.operation === 'unblock-card')).toHaveLength(2)
    })
  })

  it('answers 400 invalid for an empty or too long reason, and refuses a body that is not {} for unblock', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const { n } = await fresh(tx, w)
      for (const reason of ['  ', 'x'.repeat(2001)]) {
        // A data-layer refusal: stored, one log row, nothing else written.
        const body = await refusing(tx, w, () => send(tx, token, block, { n, body: { reason } }), 400, 'invalid')
        expect(Object.keys(body.error.fields)).toEqual(['reason'])
      }
      // Body-parser refusals (before the transaction): 400 and no log row at all.
      const rowsBefore = await logCount(tx, w)
      for (const body of [{ x: 1 }, '', '[]']) expect((await send(tx, token, unblock, { n, body })).status).toBe(400)
      expect(await logCount(tx, w)).toBe(rowsBefore)
      expect((await send(tx, token, unblock, { n, extra: { contentType: null }, body: '{}' })).status).toBe(415)
    })
  })
})

// ----------------------------------------------------------------------------------------------------------------- the rest

describe('answers stay small', () => {
  it('a comment that tags 60 members keeps 50 handles and says truncated, under 8,192 bytes', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const handles: string[] = []
      for (let i = 0; i < 60; i++) {
        const handle = `t${i}x${Date.now().toString(36)}${i}`
        handles.push(handle)
        await agentMember(tx, w.id, handle)
      }
      const res = await comment(tx, token, w.card, { body: handles.map((h) => `@${h}`).join(' ') })
      expect(res.status).toBe(201)
      const body = await json(res)
      expect(body.tagged.users).toHaveLength(50)
      expect(body.tagged.truncated).toBe(true)
      const [stored] = await tx.execute<{ size: number }>(dsql`select octet_length(response::text)::int as size from public.agent_api_writes where project_id = ${w.id} order by created_at desc limit 1`)
      expect(stored!.size).toBeLessThan(8192)
    })
  })
})

describe('logs', () => {
  it('hold no token, key or request text after every kind of call above', () => {
    logs.assertClean()
  })
})
