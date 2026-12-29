import { randomUUID } from 'node:crypto'
import { eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import { answerPost, cardGet, decisionWithdrawPost, dismissPost, inboxGet, messagesPost, questionWithdrawPost } from '@/lib/agent-api/handlers'
import { decodeCursor, encodeCursor } from '@/lib/agent-api/cursor'
import { authenticateWith, type AuthDb } from '@/lib/agent-auth/authenticate'
import { archiveCard, createCard } from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { setMemberRoles } from '@/lib/members/data'
import { INBOX_BYTES_MAX } from '@/lib/notifications/limits'
import { askQuestion, openHolds, pickOption, postComment, removeEntryText, withdrawQuestion } from '@/lib/threads/data'
import {
  assertNoIds,
  auditsOf,
  bytesOf,
  call,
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
import { decide } from './decisions-support'
import { sql } from './helpers'
import { bulkItems, countNotes, notes, nworld, tokens, type NWorld } from './notifications-support'
import { O, cardRow, type Tx } from './threads-support'
import { ask } from './workflow-support'

// The two inbox routes of the agent API and the card read's holds (task A8b), through the frame (`handleWith`, then the frame's own
// transaction, a savepoint here) against real rows. Every test runs in a transaction that is rolled back; the paging under
// concurrent commits is in `agent-api-inbox-paging.test.ts`. Tokens are throwaway values made by the code under test and kept in
// memory; keys are random UUIDs; neither is ever printed.

afterAll(async () => {
  await sql.end()
})

const logs = captureLogs()
const uuid = () => logs.forbid(randomUUID())

// Our own Drizzle handle, so the statements of a test can be recorded (to see that the count is bounded).
const statements: string[] = []
const db = drizzle(sql, { schema, logger: { logQuery: (q) => void statements.push(q) } })
class Rollback extends Error {}
async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      await fn(tx)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

async function setup(tx: Tx) {
  const w = await nworld(tx)
  const t = await tokens(tx, w, [w.dev, w.dev2, w.grok, w.apr, w.agent])
  for (const token of Object.values(t)) logs.track(token)
  return { w, t, dev: t[w.dev.id]!, dev2: t[w.dev2.id]!, grok: t[w.grok.id]!, apr: t[w.apr.id]!, agent: t[w.agent.id]! }
}

const inbox = (tx: Tx, token: string | undefined, query = '') => call(tx, 'inbox', inboxGet, `/inbox${query}`, {}, { token })
const dismiss = (tx: Tx, token: string | undefined, n: number | string, m: number | string, init: WriteInit = {}) =>
  write(tx, 'dismiss-notification', dismissPost, `/inbox/${n}/${m}/dismiss`, { number: String(n), entry: String(m) }, { token, key: uuid(), body: {}, ...init })
const readCard = (tx: Tx, token: string, n: number) => call(tx, 'get-card', cardGet, `/cards/${n}`, { number: String(n) }, { token })
const answerQ = (tx: Tx, token: string, n: number, m: number) =>
  write(tx, 'answer-question', answerPost, `/cards/${n}/questions/${m}/answer`, { number: String(n), entry: String(m) }, { token, key: uuid(), body: { body: 'An answer.' } })
const withdrawQ = (tx: Tx, token: string, n: number, m: number) =>
  write(tx, 'withdraw-question', questionWithdrawPost, `/cards/${n}/questions/${m}/withdraw`, { number: String(n), entry: String(m) }, { token, key: uuid(), body: {} })
const withdrawD = (tx: Tx, token: string, n: number, m: number) =>
  write(tx, 'withdraw-decision', decisionWithdrawPost, `/cards/${n}/decisions/${m}/withdraw`, { number: String(n), entry: String(m) }, { token, key: uuid(), body: {} })

/** Cards made by the owner, each with a question to `userId`: their items sit on cards 2..n+1 (entry 2 each). */
async function questionsOnCards(tx: Tx, w: NWorld, count: number, userId = w.dev.id): Promise<number[]> {
  const out: number[] = []
  for (let i = 0; i < count; i += 1) {
    const c = await createCard(tx, O(w), w.slug, { title: `Card ${i}`, type: 'feature' })
    if (!c.ok) throw new Error('create')
    await ask(tx, w, c.value.number, { toUserId: userId })
    out.push(c.value.number)
  }
  return out
}

/** A lock of any kind in a statement's text: a row lock clause, a table lock or an advisory lock. */
const LOCKING = /\bfor (update|share|no key update|key share)\b|lock table|pg_advisory/i

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const handleOf = async (tx: Tx, userId: string) => {
  const [u] = await tx.select({ handle: schema.users.handle, displayName: schema.users.displayName, kind: schema.users.kind }).from(schema.users).where(eq(schema.users.id, userId))
  return u!
}

// ---------------------------------------------------------------------------------------------------------------- GET /inbox

describe('GET /inbox', () => {
  it('answers the exact shape: the question through a role, a tag, and the count; no id, no cursor, no-store', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      const c = await postComment(tx, O(w), w.slug, w.card, { body: `look @${w.dev.handle}` })
      if (!c.ok) throw new Error('comment')
      const owner = await handleOf(tx, w.owner)
      const res = await inbox(tx, dev)
      const body = await json(res)
      expect(res.status, JSON.stringify(body)).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const who = { handle: owner.handle, displayName: owner.displayName, kind: 'human' }
      expect(body).toEqual({
        items: [
          {
            cause: 'question',
            card: { number: w.card, title: 'A card', stage: { key: 'backlog', name: 'Backlog' } },
            entry: { number: q, kind: 'question', at: expect.stringMatching(ISO), author: who, blocking: true },
            via: { key: 'developer', name: 'Developer' },
            at: expect.stringMatching(ISO),
            youCan: { answer: true, withdraw: false },
            withdrawnBy: null,
          },
          {
            cause: 'tag',
            card: { number: w.card, title: 'A card', stage: { key: 'backlog', name: 'Backlog' } },
            entry: { number: c.value.entry, kind: 'comment', at: expect.stringMatching(ISO), author: who, blocking: false },
            via: null,
            at: expect.stringMatching(ISO),
            youCan: null,
            withdrawnBy: null,
          },
        ],
        openCount: 2,
        openCountCapped: false,
        next: null,
      })
      assertNoIds(body)
      expect(JSON.stringify(body)).not.toContain('cursor')
    })
  })

  it('a withdrawn item names the withdrawn entry and who withdrew it, has no role and no hint, and dismisses (task A8e)', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Will be withdrawn', toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      const owner = await handleOf(tx, w.owner)
      const asker = await handleOf(tx, w.dev.id)
      const res = await inbox(tx, dev)
      const body = await json(res)
      expect(res.status, JSON.stringify(body)).toBe(200)
      expect(body).toEqual({
        items: [
          {
            cause: 'withdrawn',
            card: { number: w.card, title: 'A card', stage: { key: 'backlog', name: 'Backlog' } },
            entry: { number: q.value.entry, kind: 'question', at: expect.stringMatching(ISO), author: { handle: asker.handle, displayName: asker.displayName, kind: 'agent' }, blocking: false },
            via: null,
            at: expect.stringMatching(ISO),
            youCan: null,
            withdrawnBy: { handle: owner.handle, displayName: owner.displayName, kind: 'human' },
          },
        ],
        openCount: 1,
        openCountCapped: false,
        next: null,
      })
      assertNoIds(body)
      // Nobody else got one.
      expect((await json(await inbox(tx, dev2))).items).toEqual([])
      // Dismiss: once true, then false; the item leaves the list.
      const first = await dismiss(tx, dev, w.card, q.value.entry)
      expect(first.status).toBe(200)
      expect(await json(first)).toEqual({ item: { card: w.card, entry: q.value.entry }, changed: true, closedHow: 'dismissed' })
      expect(await json(await dismiss(tx, dev, w.card, q.value.entry))).toEqual({ item: { card: w.card, entry: q.value.entry }, changed: false, closedHow: 'dismissed' })
      expect((await json(await inbox(tx, dev))).items).toEqual([])
      expect((await auditsOf(tx, w, 'notification.dismiss')).map((a) => a.details)).toEqual([{ card: w.card, entry: q.value.entry, cause: 'withdrawn' }])
    })
  })

  it('removing the text of an open question tells the asker: the REST item names who, carries no text, and dismisses (decision 55)', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const secret = 'secret-removed-text-2'
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: secret, toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      const owner = await handleOf(tx, w.owner)
      const res = await inbox(tx, dev)
      const raw = await bytesOf(res.clone())
      expect(raw).not.toContain(secret)
      const body = await json(res)
      expect(res.status, JSON.stringify(body)).toBe(200)
      expect(body).toMatchObject({
        items: [
          {
            cause: 'withdrawn',
            card: { number: w.card, title: 'A card' },
            entry: { number: q.value.entry, kind: 'question' },
            via: null,
            youCan: null,
            withdrawnBy: { handle: owner.handle, displayName: owner.displayName, kind: 'human' },
          },
        ],
        openCount: 1,
      })
      const done = await dismiss(tx, dev, w.card, q.value.entry)
      expect(done.status).toBe(200)
      expect(await json(done)).toEqual({ item: { card: w.card, entry: q.value.entry }, changed: true, closedHow: 'dismissed' })
      expect((await auditsOf(tx, w, 'notification.dismiss')).map((a) => a.details)).toEqual([{ card: w.card, entry: q.value.entry, cause: 'withdrawn' }])
    })
  })

  it('a withdrawn item on an archived card is a 404 to dismiss, with the bytes of an unknown item\'s (task A8e)', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Will be withdrawn', toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      const hidden = await dismiss(tx, dev, w.card, q.value.entry)
      const unknown = await dismiss(tx, dev, w.card, 9999)
      expect(hidden.status).toBe(404)
      expect(await bytesOf(hidden)).toBe(await bytesOf(unknown))
      expect((await json(await inbox(tx, dev))).items).toEqual([])
    })
  })

  it('an empty inbox is an empty list, a zero and no next', async () => {
    await inRollback(async (tx) => {
      const { dev2 } = await setup(tx)
      expect(await json(await inbox(tx, dev2))).toEqual({ items: [], openCount: 0, openCountCapped: false, next: null })
    })
  })

  it('reads the token\'s own items only: not another member\'s, and not what is closed or hidden', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const cards = await questionsOnCards(tx, w, 3)
      await questionsOnCards(tx, w, 2, w.dev2.id)
      await archiveCard(tx, O(w), w.slug, cards[0]!)
      const mine = await json(await inbox(tx, dev))
      expect(mine.items.map((i: { card: { number: number } }) => i.card.number)).toEqual([cards[1], cards[2]])
      expect(mine.openCount).toBe(2)
      const theirs = await json(await inbox(tx, dev2))
      expect(theirs.items).toHaveLength(2)
      expect(theirs.openCount).toBe(2)
    })
  })

  it('pages with next: every item once, in order, and the last page has no next', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const cards = await questionsOnCards(tx, w, 7)
      const seen: number[] = []
      let after = ''
      let pages = 0
      for (;;) {
        const body = await json(await inbox(tx, dev, `?limit=3${after}`))
        pages += 1
        expect(body.openCount).toBe(7)
        seen.push(...body.items.map((i: { card: { number: number } }) => i.card.number))
        if (body.next === null) {
          expect(body.items.length).toBeLessThanOrEqual(3)
          break
        }
        expect(body.items).toHaveLength(3)
        expect(typeof body.next).toBe('string')
        expect(decodeCursor(body.next)).not.toBeNull()
        after = `&after=${body.next}`
      }
      expect(pages).toBe(3)
      expect(seen).toEqual(cards)
    })
  })

  it('refuses a bad limit, a bad cursor and an unknown or repeated parameter with 400 and the field, before reading anything', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const before = await countNotes(tx, w)
      for (const [query, field] of [
        ['?limit=0', 'limit'],
        ['?limit=101', 'limit'],
        ['?limit=05', 'limit'],
        ['?limit=1.5', 'limit'],
        ['?limit=', 'limit'],
        ['?limit=1&limit=2', 'limit'],
        ['?after=', 'after'],
        ['?after=abc', 'after'],
        [`?after=${'A'.repeat(121)}`, 'after'],
        [`?after=${encodeURIComponent('v1|2026-12-12T10:00:00.123456Z|1|1')}`, 'after'],
        ['?after=a&after=b', 'after'],
        ['?project=x', 'query'],
        ['?slug=x', 'query'],
        ['?since=1', 'query'],
      ] as const) {
        const res = await inbox(tx, dev, query)
        const body = await json(res)
        expect(res.status, query).toBe(400)
        expect(body.error.code).toBe('invalid')
        expect(Object.keys(body.error.fields), query).toContain(field)
      }
      expect(await countNotes(tx, w)).toBe(before)
    })
  })

  it('refuses a cursor with a month 13, a time without microseconds and a number over int4 (the data function never sees them)', async () => {
    await inRollback(async (tx) => {
      const { dev } = await setup(tx)
      const raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url')
      for (const text of [
        'v1|2026-13-12T10:00:00.123456Z|12|41',
        'v1|2026-12-12T10:00:00.123Z|12|41',
        'v1|2026-12-12T10:00:00.123456Z|2147483648|41',
        'v1|2026-12-12T10:00:00.123456Z|12|0',
        'v1|2026-12-12T10:00:00.123456Z|012|41',
      ]) {
        const res = await inbox(tx, dev, `?after=${raw(text)}`)
        expect(res.status, text).toBe(400)
        expect((await json(res)).error.fields.after).toBe('Give the next value of an earlier answer, unchanged.')
      }
    })
  })

  it('every malformed, truncated, oversized or foreign cursor answers the same 400 bytes', async () => {
    await inRollback(async (tx) => {
      const { dev } = await setup(tx)
      const good = encodeCursor({ at: '2026-12-12T10:00:00.123456Z', card: 12, entry: 41 })
      const bad = ['x', good.slice(0, 10), `${good}=`, `${good}!`, good.replace(/./, '%'), 'A'.repeat(500), Buffer.from('v2|1|1|1').toString('base64url'), Buffer.from('v1|nope|1|1').toString('base64url')]
      let first: string | null = null
      for (const after of bad) {
        const bytes = await bytesOf(await inbox(tx, dev, `?after=${encodeURIComponent(after)}`))
        expect(JSON.parse(bytes).status, after.slice(0, 12)).toBe(400)
        first ??= bytes
        expect(bytes, after.slice(0, 12)).toBe(first)
      }
    })
  })

  it('a cursor made for another member pages only the caller\'s own rows', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const mineCards = await questionsOnCards(tx, w, 5, w.dev.id)
      const theirCards = await questionsOnCards(tx, w, 4, w.dev2.id)
      // dev's cursor after its third item, used by dev2: dev2 sees only dev2's items, after that position.
      const page = await json(await inbox(tx, dev, '?limit=3'))
      expect(page.items.map((i: { card: { number: number } }) => i.card.number)).toEqual(mineCards.slice(0, 3))
      const cursor = decodeCursor(page.next)!
      const theirs = await json(await inbox(tx, dev2, `?after=${page.next}`))
      const seen = theirs.items.map((i: { card: { number: number } }) => i.card.number)
      expect(seen.every((n: number) => theirCards.includes(n))).toBe(true)
      expect(seen).toEqual(theirCards.filter((n) => n > cursor.card || (n === cursor.card && 2 > cursor.entry)))
      // And an owner's-eye check that none of dev's cards leaked into dev2's page.
      for (const n of mineCards) expect(seen).not.toContain(n)
    })
  })

  it('a cursor made in another project pages only this project\'s own rows, and a token of one project never sees the other\'s items', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      // dev is a member of both projects and has items in both.
      await tx.insert(schema.projectMembers).values({ projectId: w.other.id, userId: w.dev.id })
      const devOther = logs.track(await tokenFor(tx, w, w.dev.id, w.other.id, w.other.slug))
      const mainCards = await questionsOnCards(tx, w, 3)
      const otherCard = await createCard(tx, O(w), w.other.slug, { title: 'Only in the other project', type: 'feature' })
      if (!otherCard.ok) throw new Error('create')
      const asked = await askQuestion(tx, O(w), w.other.slug, otherCard.value.number, { body: 'Over here?', toUserId: w.dev.id })
      if (!asked.ok) throw new Error('ask')
      const here = await json(await inbox(tx, dev))
      expect(here.items.map((i: { card: { title: string } }) => i.card.title)).not.toContain('Only in the other project')
      expect(here.items.map((i: { card: { number: number } }) => i.card.number)).toEqual(mainCards)
      expect(here.openCount).toBe(3)
      const there = await json(await inbox(tx, devOther))
      expect(there.items.map((i: { card: { title: string } }) => i.card.title)).toEqual(['Only in the other project'])
      expect(there.openCount).toBe(1)
      // The other project's cursor, sent with the main token: main's own rows after that position, none of the other project's.
      const cursor = encodeCursor({ at: '2000-01-01T00:00:00.000000Z', card: 1, entry: 1 })
      const crossed = await json(await inbox(tx, dev, `?after=${cursor}`))
      expect(crossed.items.map((i: { card: { number: number } }) => i.card.number)).toEqual(mainCards)
      // The dismiss of the other project's item with the main token finds nothing.
      const res = await dismiss(tx, dev, otherCard.value.number, asked.value.entry)
      expect(res.status).toBe(404)
      expect((await json(await inbox(tx, devOther))).openCount).toBe(1)
    })
  })

  it('answers the exact 401 when the token is missing, revoked or the agent is disabled after authentication, and reads nothing', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      await questionsOnCards(tx, w, 2)
      const plain = await bytesOf(await inbox(tx, undefined))
      expect(JSON.parse(plain).status).toBe(401)
      // A revoked token, and a disabled agent, are refused at authentication, with the bytes of a missing token.
      expect((await inbox(tx, dev)).status).toBe(200)
      await tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id} and member_id = (select id from public.project_members where project_id = ${w.id} and user_id = ${w.dev.id})`)
      expect(await bytesOf(await inbox(tx, dev))).toBe(plain)
    })
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.dev.id}`)
      expect(await bytesOf(await inbox(tx, dev))).toContain('"status":401')
    })
  })

  it('writes nothing: no notification changes, no log row, no audit row, nothing "seen"', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      await questionsOnCards(tx, w, 3)
      const before = { snap: await snap(tx, w), notes: await notes(tx, w), log: await logCount(tx, w), audits: await auditsOf(tx, w, 'notification.dismiss') }
      for (const query of ['', '?limit=1', '?limit=1&after=garbage']) await inbox(tx, dev, query)
      expect(await snap(tx, w)).toEqual(before.snap)
      expect(await notes(tx, w)).toEqual(before.notes)
      expect(await logCount(tx, w)).toBe(before.log)
      expect(await auditsOf(tx, w, 'notification.dismiss')).toEqual(before.audits)
      const [r] = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.notifications where project_id = ${w.id} and closed_at is not null`)
      expect(r!.n).toBe(0)
    })
  })

  // The cheap guard: no statement of the request, whatever its table, carries a lock clause. The real proof (a held lock that the read
  // does not wait for) is in `agent-api-inbox-paging.test.ts`, "reads take no lock".
  it('runs no statement with a lock clause (every statement of the request, not only the board\'s tables)', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      await questionsOnCards(tx, w, 2)
      statements.length = 0
      await inbox(tx, dev)
      expect(statements.length).toBeGreaterThan(2)
      expect(statements.filter((s) => LOCKING.test(s))).toEqual([])
    })
  })

  it('counts up to 1,000 with a bounded query and says so: 999 and 1,000 are exact, 1,001 is 1,000 and capped', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      await bulkItems(tx, w, w.card, w.dev.id, 999)
      let body = await json(await inbox(tx, dev, '?limit=1'))
      expect(body).toMatchObject({ openCount: 999, openCountCapped: false })
      await bulkItems(tx, w, w.card, w.dev.id, 1)
      body = await json(await inbox(tx, dev, '?limit=1'))
      expect(body).toMatchObject({ openCount: 1000, openCountCapped: false })
      await bulkItems(tx, w, w.card, w.dev.id, 1)
      statements.length = 0
      body = await json(await inbox(tx, dev, '?limit=1'))
      expect(body).toMatchObject({ openCount: 1000, openCountCapped: true })
      expect(body.items).toHaveLength(1)
      // Bounded: the count is a count over a subquery that stops at 1,001 open rows; there is no unbounded `count(*)` over the table.
      const counts = statements.filter((s) => /count\(\*\)/i.test(s) && /"notifications"/.test(s))
      expect(counts).toHaveLength(1)
      expect(counts[0]).toMatch(/from \(select 1 as "one" from "notifications".* limit \$\d+\) "bounded"/is)
    })
  })

  it('the largest page: 100 items with the longest titles and names are cut by bytes under 128 KB, and next continues to the very last item', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const emoji = (n: number) => '\u{1F600}'.repeat(n)
      await bulkItems(tx, w, w.card, w.dev.id, 100, { cause: 'question', viaRoleId: w.roles.developer! })
      await tx.execute(dsql`update public.cards set title = ${emoji(200)} where project_id = ${w.id} and number = ${w.card}`)
      await tx.execute(dsql`update public.project_stages set name = ${emoji(100)} where project_id = ${w.id} and key = 'backlog'`)
      await tx.execute(dsql`update public.project_roles set name = ${emoji(100)} where project_id = ${w.id} and key = 'developer'`)
      await tx.execute(dsql`update public.users set display_name = ${emoji(100)} where id = ${w.owner}`)
      const res = await inbox(tx, dev, '?limit=100')
      const text = await res.text()
      expect(res.status).toBe(200)
      const bytes = Buffer.byteLength(text)
      expect(bytes).toBeLessThanOrEqual(INBOX_BYTES_MAX)
      const first = JSON.parse(text)
      expect(first.items.length).toBeGreaterThan(1)
      expect(first.items.length).toBeLessThan(100)
      expect(first.next).not.toBeNull()
      expect(first.openCount).toBe(100)
      for (const item of first.items) expect(item.card.title).toBe(emoji(200))
      process.stderr.write(`A8B_LARGEST_INBOX_PAGE_BYTES=${bytes} items=${first.items.length}\n`)
      // Follow next to the end: all 100 entries, each once, in order.
      const numbers: number[] = first.items.map((i: { entry: { number: number } }) => i.entry.number)
      let next: string | null = first.next
      let guard = 0
      while (next !== null && guard++ < 10) {
        const page = await json(await inbox(tx, dev, `?limit=100&after=${next}`))
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(INBOX_BYTES_MAX)
        numbers.push(...page.items.map((i: { entry: { number: number } }) => i.entry.number))
        next = page.next
      }
      expect(numbers).toHaveLength(100)
      expect(new Set(numbers).size).toBe(100)
      expect([...numbers].sort((a, b) => a - b)).toEqual(numbers)
    })
  })
})

// ------------------------------------------------------------------------------------------------ POST /inbox/{n}/{m}/dismiss

describe('POST /inbox/{n}/{m}/dismiss', () => {
  it('dismisses an item: the exact answer, the closing, one audit row, one log row with no entry number, and nothing else changed', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const c = await postComment(tx, O(w), w.slug, w.card, { body: `look @${w.dev.handle}` })
      if (!c.ok) throw new Error('comment')
      const key = uuid()
      const idsBefore = await logIds(tx, w.id)
      const before = await snap(tx, w)
      const res = await dismiss(tx, dev, w.card, c.value.entry, { key })
      const body = await json(res)
      expect(res.status, JSON.stringify(body)).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('idempotent-replayed')).toBeNull()
      expect(body).toEqual({ item: { card: w.card, entry: c.value.entry }, changed: true, closedHow: 'dismissed' })
      assertNoIds(body)
      expect((await notes(tx, w)).filter((n) => n.who === 'dev')).toEqual([{ who: 'dev', cause: 'tag', card: w.card, entry: c.value.entry, via: null, closed: 'dismissed' }])
      const audits = (await auditsOf(tx, w, 'notification.dismiss')).filter((a) => a.actorUserId === w.dev.id)
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({ targetType: 'notification', details: { card: w.card, entry: c.value.entry, cause: 'tag' } })
      const row = await newLogRow(tx, w.id, idsBefore)
      expect(row).toMatchObject({ operation: 'dismiss-notification', status: 200, cardNumber: w.card, entryNumber: null, userId: w.dev.id, via: 'rest', idempotencyKey: key, response: body })
      expect(row.requestHash).toMatch(/^[0-9a-f]{64}$/)
      // Nothing else on the board moved (the snapshot has no notifications and no audit rows of other actions).
      const after = await snap(tx, w)
      expect({ ...after, audits: undefined }).toEqual({ ...before, audits: undefined })
      // The dismissed item is gone from the inbox and the count.
      expect(await json(await inbox(tx, dev))).toMatchObject({ items: [], openCount: 0 })
      // Dismissing does not close a question: it stays open for others.
    })
  })

  it('dismissing a question item does not close the question', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      expect((await dismiss(tx, dev, w.card, q)).status).toBe(200)
      const c = await cardRow(tx, w)
      const [entry] = await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.cardId, c.id))
      expect(entry).toBeDefined()
      const open = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.card_entries where card_id = ${c.id} and kind = 'question' and closed_at is null`)
      expect(open[0]!.n).toBe(1)
      // The other holder still has it.
      expect((await json(await inbox(tx, dev2))).items).toHaveLength(1)
    })
  })

  it('an item already closed is 200 changed:false with how it closed (acted, obsolete, dismissed), nothing written but the log row', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      expect((await answerQ(tx, dev, w.card, q)).status).toBe(201)
      const notesBefore = await notes(tx, w)
      const auditsBefore = (await auditsOf(tx, w, 'notification.dismiss')).length
      const idsBefore = await logIds(tx, w.id)
      const acted = await dismiss(tx, dev, w.card, q)
      expect(acted.status).toBe(200)
      expect(await json(acted)).toEqual({ item: { card: w.card, entry: q }, changed: false, closedHow: 'acted' })
      expect(await json(await dismiss(tx, dev2, w.card, q))).toEqual({ item: { card: w.card, entry: q }, changed: false, closedHow: 'obsolete' })
      expect(await notes(tx, w)).toEqual(notesBefore)
      expect((await auditsOf(tx, w, 'notification.dismiss')).length).toBe(auditsBefore)
      // The second dismiss of one dismissed item.
      const c = await postComment(tx, O(w), w.slug, w.card, { body: `again @${w.dev.handle}` })
      if (!c.ok) throw new Error('comment')
      expect((await json(await dismiss(tx, dev, w.card, c.value.entry))).changed).toBe(true)
      expect(await json(await dismiss(tx, dev, w.card, c.value.entry))).toEqual({ item: { card: w.card, entry: c.value.entry }, changed: false, closedHow: 'dismissed' })
      expect((await auditsOf(tx, w, 'notification.dismiss')).length).toBe(auditsBefore + 1)
      expect((await logCount(tx, w)) - idsBefore.size).toBe(4)
    })
  })

  it('answers one 404 with identical bytes for every miss, stores each (one log row), and writes nothing', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      // Another card with an item for dev, which then goes away: archived card.
      const archived = (await questionsOnCards(tx, w, 1))[0]!
      await archiveCard(tx, O(w), w.slug, archived)
      // An item that came through a role dev then lost.
      const viaRole = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      const { member } = await tokenRowOf(tx, w, w.dev.id)
      const lost = await setMemberRoles(tx, O(w), w.slug, member.id, [w.roles.qa!])
      if (!lost.ok) throw new Error(`roles: ${lost.reason}`)
      // dev2 still holds Developer, and then the role is archived: dev2's item through it is hidden as well.
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}`)
      // A card that exists only in the other project.
      for (const title of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) await createCard(tx, O(w), w.other.slug, { title, type: 'feature' })
      const foreignCard = 7 // exists in the other project only (the main project has two or three cards)
      const notesBefore = await notes(tx, w)
      const misses: [string, () => Promise<Response>][] = [
        ["another member's item", () => dismiss(tx, dev2, w.card, q)],
        ['a card of another project', () => dismiss(tx, dev, foreignCard, q)],
        ['an unknown card', () => dismiss(tx, dev, 9999, q)],
        ['an unknown entry', () => dismiss(tx, dev, w.card, 9999)],
        ['an entry that is not an item of the member (the card creation)', () => dismiss(tx, dev, w.card, 1)],
        ['an item on an archived card', () => dismiss(tx, dev, archived, 2)],
        ['an item hidden through a lost role', () => dismiss(tx, dev, w.card, viaRole)],
        ['an item hidden through an archived role (the member still holds it)', () => dismiss(tx, dev2, w.card, viaRole)],
      ]
      let reference: string | null = null
      for (const [name, run] of misses) {
        const before = await snap(tx, w)
        const ids = await logIds(tx, w.id)
        const res = await run()
        const bytes = await bytesOf(res.clone())
        expect(res.status, name).toBe(404)
        expect((await json(res)).error, name).toEqual({ code: 'not-found', message: 'There is no such item in your inbox.' })
        reference ??= bytes
        expect(bytes, name).toBe(reference)
        expect(await snap(tx, w), name).toEqual(before)
        expect((await newLogRow(tx, w.id, ids)).status, name).toBe(404)
      }
      expect(await notes(tx, w)).toEqual(notesBefore)
      expect(await auditsOf(tx, w, 'notification.dismiss')).toHaveLength(0)
    })
  })

  it('an item hidden through a lost role or an archived card comes back to the member, and can be dismissed, when it is visible again', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      const { member } = await tokenRowOf(tx, w, w.dev.id)
      expect((await setMemberRoles(tx, O(w), w.slug, member.id, [w.roles.qa!])).ok).toBe(true)
      expect((await dismiss(tx, dev, w.card, q)).status).toBe(404)
      await setMemberRoles(tx, O(w), w.slug, member.id, [w.roles.developer!])
      expect(await json(await dismiss(tx, dev, w.card, q))).toMatchObject({ changed: true, closedHow: 'dismissed' })
    })
  })

  it('answers a malformed {n} or {m} with the same 404 bytes before the body, and logs nothing', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const stored = await bytesOf(await dismiss(tx, dev, 9999, q))
      expect(JSON.parse(stored).status).toBe(404)
      const rowsBefore = await logCount(tx, w)
      for (const [n, m] of [
        ['007', q],
        ['0', q],
        ['x', q],
        ['99999999999', q],
        ['-1', q],
        ['1.0', q],
        [w.card, '007'],
        [w.card, '0'],
        [w.card, 'x'],
        [w.card, '2147483648'],
        [w.card, '1e3'],
      ] as const) {
        // No Content-Type, no body and no key are needed: the number is checked before the frame.
        const res = await dismiss(tx, dev, n, m, { key: undefined, body: undefined, contentType: null })
        expect(await bytesOf(res), `${n} ${m}`).toBe(stored)
      }
      expect(await logCount(tx, w)).toBe(rowsBefore)
    })
  })

  it('replays one key byte for byte (Idempotent-Replayed), writes once, and refuses the same key for another item or another route', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q1 = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const q2 = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const key = uuid()
      const first = await dismiss(tx, dev, w.card, q1, { key })
      expect(first.status).toBe(200)
      const firstBytes = await first.text()
      const after = { snap: await snap(tx, w), log: await logCount(tx, w), notes: await notes(tx, w) }
      const second = await dismiss(tx, dev, w.card, q1, { key })
      expect(second.headers.get('idempotent-replayed')).toBe('true')
      expect(second.status).toBe(200)
      expect(await second.text()).toBe(firstBytes)
      expect({ snap: await snap(tx, w), log: await logCount(tx, w), notes: await notes(tx, w) }).toEqual(after)
      // Another item with the same key, another route with the same key: reused.
      await expectRefused(tx, w, await dismiss(tx, dev, w.card, q2, { key }), 422, 'idempotency-key-reused')
      await expectRefused(tx, w, await write(tx, 'post-comment', messagesPost, `/cards/${w.card}/messages`, { number: String(w.card) }, { token: dev, key, body: { body: 'hi' } }), 422, 'idempotency-key-reused')
      expect({ snap: await snap(tx, w), log: await logCount(tx, w), notes: await notes(tx, w) }).toEqual(after)
    })
  })

  it('a replay of a refusal is the same bytes, and an item that appears later does not change what the key answered', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const key = uuid()
      const first = await dismiss(tx, dev, w.card, 2, { key })
      expect(first.status).toBe(404)
      const bytes = await first.text()
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      const again = await dismiss(tx, dev, w.card, 2, { key })
      expect(again.headers.get('idempotent-replayed')).toBe('true')
      expect(again.status).toBe(404)
      expect(await again.text()).toBe(bytes)
    })
  })

  it('answers 429 with Retry-After at 30 writes a minute and writes nothing; a data refusal counts as a write', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect((await dismiss(tx, dev, w.card, 9999)).status).toBe(404)
      expect(await logCount(tx, w)).toBe(1)
      await seedRows(tx, w, w.dev.id, 29)
      const before = { snap: await snap(tx, w), notes: await notes(tx, w) }
      const rows = await logCount(tx, w)
      const res = await dismiss(tx, dev, w.card, q)
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toMatch(/^([1-9]|[1-5][0-9]|60)$/)
      expect({ snap: await snap(tx, w), notes: await notes(tx, w) }).toEqual(before)
      expect(await logCount(tx, w)).toBe(rows)
    })
  })

  it('refuses a body that is not exactly {}, a missing or wrong content type, a missing key and a query, before anything is written', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const before = { snap: await snap(tx, w), notes: await notes(tx, w) }
      const rows = await logCount(tx, w)
      expect((await dismiss(tx, dev, w.card, q, { contentType: null, body: '{}' })).status).toBe(415)
      expect((await dismiss(tx, dev, w.card, q, { contentType: 'text/plain', body: '{}' })).status).toBe(415)
      expect((await dismiss(tx, dev, w.card, q, { body: '' })).status).toBe(400)
      expect((await dismiss(tx, dev, w.card, q, { body: '[]' })).status).toBe(400)
      expect((await dismiss(tx, dev, w.card, q, { body: { closedHow: 'acted' } })).status).toBe(400)
      expect((await dismiss(tx, dev, w.card, q, { body: { project: 'x' } })).status).toBe(400)
      expect((await dismiss(tx, dev, w.card, q, { key: undefined })).status).toBe(400)
      expect((await dismiss(tx, dev, w.card, q, { query: '?project=x' })).status).toBe(400)
      expect({ snap: await snap(tx, w), notes: await notes(tx, w) }).toEqual(before)
      expect(await logCount(tx, w)).toBe(rows)
    })
  })

  it('answers the exact 401, and writes nothing, when the token is revoked or the agent disabled after authentication', async () => {
    for (const change of [
      (tx: Tx, w: NWorld) => tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id}`),
      (tx: Tx, w: NWorld) => tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.dev.id}`),
    ]) {
      await inRollback(async (tx) => {
        const { w, dev } = await setup(tx)
        const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
        const plain = await bytesOf(await dismiss(tx, undefined, w.card, q))
        expect(JSON.parse(plain).status).toBe(401)
        const before = { snap: await snap(tx, w), notes: await notes(tx, w) }
        const rows = await logCount(tx, w)
        const req = writeRequest(`/inbox/${w.card}/${q}/dismiss`, { token: dev, key: uuid(), body: {} })
        const auth = await authenticateWith(tx as unknown as AuthDb, req)
        if (!auth.ok) throw new Error('should authenticate')
        await change(tx, w)
        const res = await dismissPost(tx as unknown as Db, auth.context, writeRequest(`/inbox/${w.card}/${q}/dismiss`, { token: dev, key: uuid(), body: {} }), { number: String(w.card), entry: String(q) })
        expect(res.status).toBe(401)
        expect(await bytesOf(res)).toBe(plain)
        expect({ snap: await snap(tx, w), notes: await notes(tx, w) }).toEqual(before)
        expect(await logCount(tx, w)).toBe(rows)
      })
    }
  })

  it('refuses every miss through the usual helper: exactly one log row, status 404, nothing else written', async () => {
    await inRollback(async (tx) => {
      const { w, dev2 } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      await refusing(tx, w, () => dismiss(tx, dev2, w.card, q), 404, 'not-found')
    })
  })

  it('has no way to name another member or another project: a body, a query or a path segment for them is refused or not a route', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      for (const body of [{ user: 'x' }, { member: 'x' }, { slug: w.other.slug }, { userId: w.dev2.id }]) {
        expect((await dismiss(tx, dev, w.card, q, { body })).status).toBe(400)
      }
      expect(await countNotes(tx, w)).toBeGreaterThan(0)
      expect(logs.logged.join('\n')).not.toContain(dev.slice(4))
    })
  })
})

// ------------------------------------------------------------------------------------------------ the hints equal the writes

describe('youCan is what the write then decides on rights', () => {
  it('on the inbox: a holder of the addressed role can answer and not withdraw, and the writes agree', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const q1 = await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      const q2 = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      for (const token of [dev, dev2]) {
        const body = await json(await inbox(tx, token))
        expect(body.items.map((i: { youCan: unknown }) => i.youCan)).toEqual([
          { answer: true, withdraw: false },
          { answer: true, withdraw: false },
        ])
      }
      // The write decides the same: withdrawing is forbidden to the holder, answering is allowed.
      expect((await withdrawQ(tx, dev, w.card, q2)).status).toBe(403)
      expect((await answerQ(tx, dev, w.card, q1)).status).toBe(201)
    })
  })

  it('on the inbox: a question to the member by name, and the asker\'s own question to the member', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2 } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect((await json(await inbox(tx, dev))).items[0].youCan).toEqual({ answer: true, withdraw: false })
      // dev2 is not addressed: it has no item, and the write would be forbidden.
      expect((await json(await inbox(tx, dev2))).items).toEqual([])
      expect((await answerQ(tx, dev2, w.card, q)).status).toBe(403)
      expect((await answerQ(tx, dev, w.card, q)).status).toBe(201)
    })
  })

  it('on the card read: every hold\'s hint equals what the write answers, for an agent with and without the role, for the Approver role, for the asker', async () => {
    await inRollback(async (tx) => {
      const { w, dev, dev2, apr, agent, grok } = await setup(tx)
      const Q = async (actor: { id: string }, to: { toUserId: string } | { toRoleId: string }) => {
        const r = await askQuestion(tx, actor, w.slug, w.card, { body: 'A question?', blocking: 'on', ...to })
        if (!r.ok) throw new Error(`ask: ${JSON.stringify(r)}`)
        return r.value.entry
      }
      const cases: { name: string; token: string; ask: () => Promise<number>; answer: boolean; withdraw: boolean }[] = [
        { name: 'to the role the agent holds', token: dev, ask: () => Q(O(w), { toRoleId: w.roles.developer! }), answer: true, withdraw: false },
        { name: 'to the role, an agent without it', token: agent, ask: () => Q(O(w), { toRoleId: w.roles.developer! }), answer: false, withdraw: false },
        { name: 'to the Approver role, an agent holding it', token: apr, ask: () => Q(O(w), { toRoleId: w.roles.approver! }), answer: false, withdraw: false },
        { name: 'to the member by name', token: dev, ask: () => Q(O(w), { toUserId: w.dev.id }), answer: true, withdraw: false },
        { name: 'to another member by name', token: dev2, ask: () => Q(O(w), { toUserId: w.dev.id }), answer: false, withdraw: false },
        { name: 'asked by the agent to the owner', token: grok, ask: () => Q({ id: w.grok.id }, { toUserId: w.owner }), answer: false, withdraw: true },
        { name: 'asked by the agent to a role it holds', token: dev, ask: () => Q({ id: w.dev.id }, { toRoleId: w.roles.developer! }), answer: true, withdraw: true },
      ]
      for (const c of cases) {
        // One question to read the hint of and answer, another to withdraw: each write closes the one it is aimed at.
        const forAnswer = await c.ask()
        const forWithdraw = await c.ask()
        const read = await json(await readCard(tx, c.token, w.card))
        const holds = read.card.openBlocking as { number: number; kind: string; youCan: { answer: boolean; withdraw: boolean } }[]
        const a = holds.find((h) => h.number === forAnswer)!
        const b = holds.find((h) => h.number === forWithdraw)!
        expect(a.youCan, c.name).toEqual({ answer: c.answer, withdraw: c.withdraw })
        expect(b.youCan, c.name).toEqual({ answer: c.answer, withdraw: c.withdraw })
        const answered = await answerQ(tx, c.token, w.card, forAnswer)
        expect(answered.status === 201, `${c.name}: the answer write`).toBe(a.youCan.answer)
        if (answered.status !== 201) expect(answered.status).toBe(403)
        const withdrawn = await withdrawQ(tx, c.token, w.card, forWithdraw)
        expect(withdrawn.status === 200, `${c.name}: the withdraw write`).toBe(b.youCan.withdraw)
        if (withdrawn.status !== 200) expect(withdrawn.status).toBe(403)
      }
    })
  })

  it('on the card read: a blocking Decision says pick:false to an agent (and the write is not-approver), withdraw by who asked it', async () => {
    await inRollback(async (tx) => {
      const { w, agent, apr } = await setup(tx)
      const byOwner = await decide(tx, w, w.card, { blocking: true })
      const byAgent = await decide(tx, w, w.card, { blocking: true }, { id: w.agent.id })
      const forWithdrawOwner = await decide(tx, w, w.card, { blocking: true })
      const forWithdrawAgent = await decide(tx, w, w.card, { blocking: true }, { id: w.agent.id })
      const read = await json(await readCard(tx, agent, w.card))
      const holds = new Map<number, { kind: string; youCan: { pick: boolean; withdraw: boolean }; askedBy: { handle: string }; addressee: unknown }>(read.card.openBlocking.map((h: { number: number }) => [h.number, h]))
      expect(holds.get(byOwner)!.youCan).toEqual({ pick: false, withdraw: false })
      expect(holds.get(byAgent)!.youCan).toEqual({ pick: false, withdraw: true })
      expect(holds.get(byOwner)!.kind).toBe('decision')
      expect(holds.get(byAgent)!.askedBy.handle).toBe(w.agent.handle)
      expect(holds.get(byAgent)!.addressee).toEqual({ kind: 'role', role: { key: 'approver', name: 'Approver' } })
      // The writes agree: no agent picks (not even one holding Approver), and an agent withdraws only its own.
      for (const who of [{ id: w.agent.id }, { id: w.apr.id }]) {
        const picked = await pickOption(tx, who, w.slug, w.card, { decision: byOwner, option: 1 })
        expect(picked.ok ? 'ok' : picked.reason).toBe('not-approver')
      }
      expect((await withdrawD(tx, agent, w.card, forWithdrawOwner)).status).toBe(403)
      expect((await withdrawD(tx, agent, w.card, forWithdrawAgent)).status).toBe(200)
      // An agent holding Approver reads pick:false too.
      const aprRead = await json(await readCard(tx, apr, w.card))
      for (const h of aprRead.card.openBlocking) expect(h.youCan.pick).toBe(false)
    })
  })

  it('on an archived card every hint is false and every write is archived (the hints were true before it was archived)', async () => {
    await inRollback(async (tx) => {
      const { w, dev, agent } = await setup(tx)
      const q1 = await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      const asked = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Mine?', blocking: 'on', toRoleId: w.roles.developer })
      if (!asked.ok) throw new Error('ask')
      const q2 = asked.value.entry
      const d = await decide(tx, w, w.card, { blocking: true }, { id: w.agent.id })
      const hintsOf = async (token: string) => {
        const read = await json(await readCard(tx, token, w.card))
        return new Map<number, { youCan: Record<string, boolean> }>(read.card.openBlocking.map((h: { number: number }) => [h.number, h]))
      }
      // Before: the same entries say true, so the test cannot pass because there was nothing to be true.
      const before = await hintsOf(dev)
      expect(before.get(q1)!.youCan).toEqual({ answer: true, withdraw: false })
      expect(before.get(q2)!.youCan).toEqual({ answer: true, withdraw: true })
      expect((await hintsOf(agent)).get(d)!.youCan).toEqual({ pick: false, withdraw: true })
      const beforeOwner = await openHolds(tx, O(w), w.slug, w.card, { limit: 20 })
      if (!beforeOwner.ok) throw new Error('holds')
      expect(beforeOwner.value.items.find((h) => h.number === d)!.youCan).toEqual({ pick: true, withdraw: true })

      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)

      const after = await hintsOf(dev)
      expect(after.get(q1)!.youCan).toEqual({ answer: false, withdraw: false })
      expect(after.get(q2)!.youCan).toEqual({ answer: false, withdraw: false })
      expect((await hintsOf(agent)).get(d)!.youCan).toEqual({ pick: false, withdraw: false })
      const afterOwner = await openHolds(tx, O(w), w.slug, w.card, { limit: 20 })
      if (!afterOwner.ok) throw new Error('holds')
      for (const h of afterOwner.value.items) expect(Object.values(h.youCan), `m${h.number}`).toEqual([false, false])
      // And every write refuses with `archived`, the status the hint stands for.
      for (const res of [await answerQ(tx, dev, w.card, q1), await withdrawQ(tx, dev, w.card, q2), await withdrawD(tx, agent, w.card, d)]) {
        expect(res.status).toBe(422)
        expect((await json(res)).error.code).toBe('archived')
      }
      const picked = await pickOption(tx, O(w), w.slug, w.card, { decision: d, option: 1 })
      expect(picked.ok ? 'ok' : picked.reason).toBe('archived')
    })
  })

  it('openHolds for the owner and for a person without Approver: pick follows the rule the pick write applies', async () => {
    await inRollback(async (tx) => {
      const { w } = await setup(tx)
      const d = await decide(tx, w, w.card, { blocking: true }, { id: w.agent.id })
      const asOwner = await openHolds(tx, O(w), w.slug, w.card, { limit: 20 })
      const asReader = await openHolds(tx, { id: w.reader }, w.slug, w.card, { limit: 20 })
      if (!asOwner.ok || !asReader.ok) throw new Error('holds')
      expect(asOwner.value.items[0]!.youCan).toEqual({ pick: true, withdraw: true })
      expect(asReader.value.items[0]!.youCan).toEqual({ pick: false, withdraw: false })
      // The reader is a member who cannot approve: the write refuses; the owner's pick succeeds.
      expect((await pickOption(tx, { id: w.reader }, w.slug, w.card, { decision: d, option: 1 })).ok).toBe(false)
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: d, option: 1 })).ok).toBe(true)
    })
  })
})

// ------------------------------------------------------------------------------------------------ the card read's holds

describe('GET /cards/{n}: openBlocking is capped at 20 and counted', () => {
  it('25 open blocking questions: the 20 lowest numbers, openBlockingCount 25, each with askedBy, addressee and youCan', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const made: number[] = []
      for (let i = 0; i < 25; i += 1) made.push(await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true }))
      const res = await readCard(tx, dev, w.card)
      const body = await json(res)
      expect(res.status).toBe(200)
      const owner = await handleOf(tx, w.owner)
      expect(body.card.openBlockingCount).toBe(25)
      expect(body.card.openBlocking).toHaveLength(20)
      expect(body.card.openBlocking.map((h: { number: number }) => h.number)).toEqual(made.slice(0, 20))
      expect(body.card.openBlocking[0]).toEqual({
        number: made[0],
        kind: 'question',
        askedBy: { handle: owner.handle, displayName: owner.displayName, kind: 'human' },
        addressee: { kind: 'role', role: { key: 'developer', name: 'Developer' } },
        youCan: { answer: true, withdraw: false },
      })
      assertNoIds(body)
    })
  })

  it('counts up to 1,000 with a bounded query: 999 and 1,000 are exact, 1,001 is 1,000 and capped, and still 20 are listed', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      // Open blocking questions to the Developer role, written with raw SQL in one statement (a few hundred ms for a thousand).
      const seed = async (count: number) => {
        await tx.execute(dsql`
          with c as (
            update public.cards set last_entry_number = last_entry_number + ${count}::int
            where project_id = ${w.id}::uuid and number = ${w.card}::int returning id, last_entry_number as last
          )
          insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body, blocking, addressed_role_id)
          select ${w.id}::uuid, c.id, c.last - ${count}::int + g, 'question', ${w.owner}::uuid, 'Q', true, ${w.roles.developer}::uuid
          from c, generate_series(1, ${count}::int) as g`)
      }
      const count = async () => {
        statements.length = 0
        const body = await json(await readCard(tx, dev, w.card))
        expect(body.card.openBlocking).toHaveLength(20)
        return [body.card.openBlockingCount, body.card.openBlockingCountCapped]
      }
      await seed(999)
      expect(await count()).toEqual([999, false])
      await seed(1)
      expect(await count()).toEqual([1000, false])
      await seed(1)
      expect(await count()).toEqual([1000, true])
      // Bounded: the count is a count over a subquery that stops at 1,001 rows, never an exact count over the table.
      const counts = statements.filter((s) => /count\(\*\)/i.test(s) && /"card_entries"/.test(s) && /"bounded"/.test(s))
      expect(counts).toHaveLength(1)
      // (It also reads the kinds of the holds, `bool_or`, from the same bounded rows: the page's sentence names what all of them need.)
      expect(counts[0]).toMatch(/from \(select "kind" from "card_entries".* limit \$\d+\) "bounded"/is)
    })
  })

  it('a card with none: an empty list and a zero, always present', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      const body = await json(await readCard(tx, dev, w.card))
      expect(body.card.openBlocking).toEqual([])
      expect(body.card.openBlockingCount).toBe(0)
      expect(body.card.openBlockingCountCapped).toBe(false)
    })
  })

  it('reads a bounded set: the page is limited in the statement and the count is a separate count, never every row', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      for (let i = 0; i < 25; i += 1) await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      statements.length = 0
      await readCard(tx, dev, w.card)
      const holdRead = statements.filter((s) => /"hold_author"/.test(s))
      expect(holdRead).toHaveLength(1)
      expect(holdRead[0]).toMatch(/limit \$\d+/i)
      expect(holdRead[0]).toMatch(/order by "card_entries"."number" asc/i)
    })
  })

  it('writes nothing and takes no lock', async () => {
    await inRollback(async (tx) => {
      const { w, dev } = await setup(tx)
      await ask(tx, w, w.card, { toRoleId: w.roles.developer, blocking: true })
      const before = await snap(tx, w)
      const rows = await logCount(tx, w)
      statements.length = 0
      await readCard(tx, dev, w.card)
      expect(await snap(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(rows)
      // Every statement of the card read (the card, the thread and the holds), not only the holds' own.
      expect(statements.length).toBeGreaterThan(5)
      expect(statements.filter((s) => LOCKING.test(s))).toEqual([])
    })
  })
})
