import { and, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { createCard } from '@/lib/cards/data'
import { dismissNotification, listInbox } from '@/lib/notifications/data'
import { askQuestion, postComment } from '@/lib/threads/data'
import { sql } from './helpers'
import { countNotes, nworld, notes, open, type NWorld } from './notifications-support'
import { O, agentMember, cardRow, type Tx } from './threads-support'
import { grantRole } from './decisions-support'

// The fan-out bounds (task A8a; specs/features/threads.md, "Notifications", the growth numbers): one insert per cause however many members it
// reaches, one open tag item and one open handoff item per member per card, one row per member per entry. Every test runs in a
// transaction that is rolled back. The statements of a test are recorded by Drizzle's logger so "one insert" is asserted, not assumed.

afterAll(async () => {
  await sql.end()
})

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

const inserts = () => statements.filter((s) => /^insert into "notifications"/.test(s))
/** The recipient reads of `notify`: the role-holder query is the only one that reads the role position. */
const holderReads = () => statements.filter((s) => /^select/.test(s) && /"project_roles"."position"/.test(s))

/** The usual world plus `count` more agents holding Developer. Returns their handles. */
async function crowd(tx: Tx, w: NWorld, count: number): Promise<string[]> {
  const handles: string[] = []
  for (let i = 0; i < count; i += 1) {
    const handle = `fan-${i.toString().padStart(2, '0')}-${w.slug.slice(-4)}`
    const id = await agentMember(tx, w.id, handle)
    await grantRole(tx, w, id, 'developer')
    handles.push(handle)
  }
  return handles
}

describe('one cause, one insert', () => {
  it('a question to a role with 60 holders writes 60 rows in one INSERT statement', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await crowd(tx, w, 58)
      // 58 more holders and dev and dev2: 60 enabled holders (the disabled one never counts).
      statements.length = 0
      const started = Date.now()
      const q = await askQuestion(tx, O(w), w.slug, w.card, { body: 'Everyone?', toRoleId: w.roles.developer })
      const took = Date.now() - started
      expect(q.ok).toBe(true)
      expect(await countNotes(tx, w)).toBe(60)
      // All 60 are question items through the Developer role.
      expect(new Set((await notes(tx, w, { card: w.card })).map((r) => `${r.cause}:${r.via}`))).toEqual(new Set(['question:developer']))
      expect(inserts()).toHaveLength(1)
      // One read resolves every holder of the role (a question to a role has no user target, so no second read).
      expect(holderReads()).toHaveLength(1)
      console.info(`60-holder question: 60 rows, ${inserts().length} insert, ${took} ms`)
    })
  })

  // A comment holds 10,000 characters at most (ENTRY_BODY_MAX), so about 1,360 distinct candidates fit: the brief's 2,500 cannot be written.
  it('a comment tagging 1,360 candidate handles of which 60 are members gives 60 rows in one INSERT', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const members = await crowd(tx, w, 60)
      const strangers = Array.from({ length: 1300 }, (_, i) => `@z${i.toString().padStart(4, '0')}`)
      const body = [...members.map((h) => `@${h}`), ...strangers].join(' ')
      expect(body.length).toBeLessThanOrEqual(10_000)
      statements.length = 0
      const res = await postComment(tx, O(w), w.slug, w.card, { body })
      expect(res.ok).toBe(true)
      expect(await countNotes(tx, w)).toBe(60)
      expect(inserts()).toHaveLength(1)
    })
  })
})

describe('at most one open tag item per member per card', () => {
  it('50 comments tagging one agent leave one open item, pointing at the first; after a dismiss the next tag opens a new one', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const first = await postComment(tx, O(w), w.slug, w.card, { body: `one @${w.dev.handle}` })
      if (!first.ok) throw new Error('comment')
      for (let i = 2; i <= 50; i += 1) expect((await postComment(tx, O(w), w.slug, w.card, { body: `again ${i} @${w.dev.handle}` })).ok).toBe(true)
      const rows = (await notes(tx, w, { card: w.card })).filter((r) => r.who === 'dev')
      expect(rows).toEqual([{ who: 'dev', cause: 'tag', card: w.card, entry: first.value.entry, via: null, closed: null }])
      expect((await dismissNotification(tx, { id: w.dev.id }, w.slug, w.card, first.value.entry)).ok).toBe(true)
      const next = await postComment(tx, O(w), w.slug, w.card, { body: `after @${w.dev.handle}` })
      if (!next.ok) throw new Error('comment')
      const after = (await notes(tx, w, { card: w.card })).filter((r) => r.who === 'dev')
      expect(after.map((r) => `${r.entry}:${r.closed}`)).toEqual([`${first.value.entry}:dismissed`, `${next.value.entry}:null`])
    })
  })

  it('tags on 10 cards give 10 items', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const numbers: number[] = []
      for (let i = 0; i < 10; i += 1) {
        const c = await createCard(tx, O(w), w.slug, { title: `Card ${i}`, type: 'feature' })
        if (!c.ok) throw new Error('create')
        numbers.push(c.value.number)
      }
      for (const n of numbers) {
        expect((await postComment(tx, O(w), w.slug, n, { body: `@${w.dev.handle}` })).ok).toBe(true)
        expect((await postComment(tx, O(w), w.slug, n, { body: `@${w.dev.handle} again` })).ok).toBe(true)
      }
      const rows = (await notes(tx, w)).filter((r) => r.who === 'dev' && r.cause === 'tag')
      expect(rows).toHaveLength(10)
    })
  })

  it('a tag and the question of the same message are one row for the member', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askQuestion(tx, O(w), w.slug, w.card, { body: `@${w.dev.handle} @${w.dev.handle} please`, toUserId: w.dev.id })
      expect(q.ok).toBe(true)
      const mine = (await notes(tx, w, { card: w.card })).filter((r) => r.who === 'dev')
      expect(mine).toHaveLength(1)
      expect(mine[0]).toMatchObject({ cause: 'question', via: null })
    })
  })
})

describe('creations', () => {
  it('300 card creations give the Product holder 300 open handoff items, and the inbox answers its first page of 50 with openCount 300', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      for (let i = 0; i < 300; i += 1) {
        const c = await createCard(tx, O(w), w.slug, { title: `Card ${i}`, type: 'feature' })
        if (!c.ok) throw new Error('create')
      }
      const [row] = await tx.execute<{ n: number }>(dsql`
        select count(*)::int as n from public.notifications where project_id = ${w.id} and user_id = ${w.grok.id} and cause = 'handoff' and closed_at is null`)
      // The card of the world was made before grok was given Product: 300 more, one each.
      expect(row!.n).toBe(300)
      statements.length = 0
      const page = await listInbox(tx, { id: w.grok.id }, w.slug, { limit: 50 })
      if (!page.ok) throw new Error('inbox')
      expect(page.value.items).toHaveLength(50)
      expect(page.value.hasMore).toBe(true)
      expect(page.value.openCount).toBe(300)
      // The read took four statements at most and none of them locks anything.
      expect(statements.length).toBeLessThanOrEqual(4)
      expect(statements.some((s) => /for (no key )?update|for share/i.test(s))).toBe(false)
    })
    // 300 creations are 300 transactions' worth of statements in one test: a slow CI machine needs more than the 20 s default.
  }, 120_000)

  it('the same member cannot hold two open handoff items on one card even when the item is inserted twice', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const card = await cardRow(tx, w, w.card)
      const entries = await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.cardId, card.id))
      expect(entries.length).toBeGreaterThan(0)
      const row = { projectId: w.id, userId: w.grok.id, cardId: card.id, cause: 'handoff' as const, viaRoleId: w.roles.product! }
      const [e1] = await tx.insert(schema.cardEntries).values({ projectId: w.id, cardId: card.id, number: 90, kind: 'comment', authorUserId: w.owner, body: 'a' }).returning({ id: schema.cardEntries.id })
      const [e2] = await tx.insert(schema.cardEntries).values({ projectId: w.id, cardId: card.id, number: 91, kind: 'comment', authorUserId: w.owner, body: 'b' }).returning({ id: schema.cardEntries.id })
      await tx.insert(schema.notifications).values({ ...row, entryId: e1!.id })
      const inserted = await tx.insert(schema.notifications).values({ ...row, entryId: e2!.id }).onConflictDoNothing().returning({ id: schema.notifications.id })
      expect(inserted).toEqual([])
      expect(await open(tx, w)).toContain('grok:handoff')
      const count = await tx.select().from(schema.notifications).where(and(eq(schema.notifications.userId, w.grok.id), eq(schema.notifications.cardId, card.id)))
      expect(count.filter((c) => c.cause === 'handoff' && c.closedAt === null)).toHaveLength(1)
    })
  })
})
