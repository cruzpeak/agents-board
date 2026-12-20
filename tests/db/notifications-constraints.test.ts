import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { createCard } from '@/lib/cards/data'
import { sql } from './helpers'
import { nworld, type NWorld } from './notifications-support'
import { O, cardRow, inRollback, type Tx } from './threads-support'
import { ask } from './workflow-support'

// Every rule of the notifications table, refused by its name (task A8a, *_notifications.sql): the checks, the foreign keys, the
// unique keys, the immutable columns, the close-once trigger, the cascade from a membership, and row-level security. Every test runs
// in a transaction that is rolled back; each refusal runs in a savepoint.

afterAll(async () => {
  await sql.end()
})

type Failure = { code?: string; constraint?: string; message?: string }

/** The SQLSTATE, constraint and message the database refused with, or undefined when the statement was accepted. */
async function refused(tx: Tx, fn: (sp: Tx) => Promise<unknown>): Promise<Failure | undefined> {
  try {
    await tx.transaction(async (sp) => {
      await fn(sp as unknown as Tx)
    })
  } catch (e) {
    const c = ((e as { cause?: Record<string, string> }).cause ?? e) as Record<string, string>
    return { code: c.code, constraint: c.constraint_name, message: c.message }
  }
  return undefined
}

type Fixture = { w: NWorld; cardId: string; entryId: string; otherCardId: string; otherEntryId: string; base: typeof schema.notifications.$inferInsert }

async function fixture(tx: Tx): Promise<Fixture> {
  const w = await nworld(tx)
  const card = await cardRow(tx, w)
  await ask(tx, w, w.card, { toUserId: w.dev.id })
  const [entry] = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, card.id), eq(schema.cardEntries.number, 1)))
  const made = await createCard(tx, O(w), w.other.slug, { title: 'Other', type: 'feature' })
  if (!made.ok) throw new Error('create')
  const [other] = await tx.select().from(schema.cards).where(and(eq(schema.cards.projectId, w.other.id), eq(schema.cards.number, made.value.number)))
  const [otherEntry] = await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.cardId, other!.id))
  const base = { projectId: w.id, userId: w.dev.id, cardId: card.id, entryId: entry!.id, cause: 'tag' as const }
  return { w, cardId: card.id, entryId: entry!.id, otherCardId: other!.id, otherEntryId: otherEntry!.id, base }
}

const put = (tx: Tx, row: Partial<typeof schema.notifications.$inferInsert> & { projectId: string; userId: string; cardId: string; entryId: string; cause: schema.NotificationCause }) =>
  tx.insert(schema.notifications).values(row)

describe('checks', () => {
  it('cause is one of the six', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'wake' as never }))).toMatchObject({ code: '23514', constraint: 'notifications_cause_check' })
      const holders = [f.w.dev2.id, f.w.grok.id, f.w.apr.id, f.w.owner, f.w.reader]
      for (const [i, cause] of (['question', 'tag', 'answer', 'decision_picked', 'withdrawn'] as const).entries()) {
        expect(await refused(tx, (sp) => put(sp, { ...f.base, cause, userId: holders[i]! }))).toBeUndefined()
      }
    })
  })

  it('closed_how is acted, dismissed or obsolete, and closed_at and closed_how are set together', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, closedAt: new Date(), closedHow: 'finished' as never }))).toMatchObject({ code: '23514', constraint: 'notifications_closed_how_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, closedAt: new Date() }))).toMatchObject({ code: '23514', constraint: 'notifications_closed_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, closedHow: 'acted' }))).toMatchObject({ code: '23514', constraint: 'notifications_closed_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, closedAt: new Date(), closedHow: 'dismissed' }))).toBeUndefined()
    })
  })

  it('a role is only given for a question, a handoff or a tag, and a handoff always has one', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const role = f.w.roles.developer!
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'answer', viaRoleId: role }))).toMatchObject({ code: '23514', constraint: 'notifications_via_role_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'decision_picked', viaRoleId: role }))).toMatchObject({ code: '23514', constraint: 'notifications_via_role_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'withdrawn', viaRoleId: role }))).toMatchObject({ code: '23514', constraint: 'notifications_via_role_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'handoff' }))).toMatchObject({ code: '23514', constraint: 'notifications_handoff_via_check' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'handoff', viaRoleId: role }))).toBeUndefined()
    })
  })
})

describe('foreign keys', () => {
  it('the member must belong to the project', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, userId: f.w.elsewhere.id }))).toMatchObject({ code: '23503', constraint: 'notifications_member_fkey' })
      expect(await refused(tx, (sp) => put(sp, { ...f.base, userId: f.w.stranger }))).toMatchObject({ code: '23503', constraint: 'notifications_member_fkey' })
    })
  })

  it('the card must belong to the project', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cardId: f.otherCardId, entryId: f.otherEntryId }))).toMatchObject({ code: '23503', constraint: 'notifications_card_fkey' })
    })
  })

  it('the entry must belong to the card', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, entryId: f.otherEntryId }))).toMatchObject({ code: '23503', constraint: 'notifications_entry_fkey' })
    })
  })

  it('the role must belong to the project', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, viaRoleId: f.w.other.roles.developer! }))).toMatchObject({ code: '23503', constraint: 'notifications_via_role_fkey' })
    })
  })

  it('a card, an entry and a role referenced by a notification cannot be deleted', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await put(tx, { ...f.base, cause: 'handoff', viaRoleId: f.w.roles.developer! })
      expect((await refused(tx, (sp) => sp.execute(dsql`delete from public.card_entries where id = ${f.entryId}`)))?.code).toBeDefined()
      expect((await refused(tx, (sp) => sp.execute(dsql`delete from public.project_roles where id = ${f.w.roles.developer!}`)))?.code).toBeDefined()
    })
  })
})

describe('unique keys', () => {
  it('one row per member per entry', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await put(tx, f.base)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, cause: 'answer' }))).toMatchObject({ code: '23505', constraint: 'notifications_user_entry_key' })
    })
  })

  it('at most one open tag item per member per card, and a closed one makes room', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const second = await ask(tx, f.w, f.w.card, { toUserId: f.w.dev2.id })
      const [e2] = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, f.cardId), eq(schema.cardEntries.number, second)))
      await put(tx, f.base)
      expect(await refused(tx, (sp) => put(sp, { ...f.base, entryId: e2!.id }))).toMatchObject({ code: '23505', constraint: 'notifications_open_tag_key' })
      await tx.update(schema.notifications).set({ closedAt: new Date(), closedHow: 'dismissed' }).where(eq(schema.notifications.userId, f.w.dev.id))
      expect(await refused(tx, (sp) => put(sp, { ...f.base, entryId: e2!.id }))).toBeUndefined()
    })
  })

  it('at most one open handoff item per member per card', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const second = await ask(tx, f.w, f.w.card, { toUserId: f.w.dev2.id })
      const [e2] = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, f.cardId), eq(schema.cardEntries.number, second)))
      const handoff = { ...f.base, cause: 'handoff' as const, viaRoleId: f.w.roles.developer! }
      await put(tx, handoff)
      expect(await refused(tx, (sp) => put(sp, { ...handoff, entryId: e2!.id }))).toMatchObject({ code: '23505', constraint: 'notifications_open_handoff_key' })
    })
  })
})

describe('the triggers', () => {
  const IMMUTABLE: [string, (f: Fixture) => Record<string, unknown>][] = [
    ['id', () => ({ id: '00000000-0000-4000-8000-000000000001' })],
    ['project_id', (f) => ({ projectId: f.w.other.id })],
    ['user_id', (f) => ({ userId: f.w.dev2.id })],
    ['card_id', (f) => ({ cardId: f.otherCardId })],
    ['entry_id', (f) => ({ entryId: f.otherEntryId })],
    ['cause', () => ({ cause: 'answer' })],
    ['via_role_id', (f) => ({ viaRoleId: f.w.roles.developer })],
    ['created_at', () => ({ createdAt: new Date('2020-01-01T00:00:00Z') })],
  ]

  it.each(IMMUTABLE)('%s never changes', async (column, change) => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await put(tx, f.base)
      const failure = await refused(tx, (sp) => sp.update(schema.notifications).set(change(f)).where(eq(schema.notifications.userId, f.w.dev.id)))
      expect(failure).toMatchObject({ code: '23001', message: `notifications.${column} cannot be changed` })
    })
  })

  it('the closing is set once: nothing about it changes afterwards', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await put(tx, f.base)
      expect(await refused(tx, (sp) => sp.update(schema.notifications).set({ closedAt: new Date(), closedHow: 'acted' }).where(eq(schema.notifications.userId, f.w.dev.id)))).toBeUndefined()
      for (const set of [{ closedHow: 'dismissed' as const }, { closedAt: new Date('2030-01-01T00:00:00Z') }]) {
        const failure = await refused(tx, (sp) => sp.update(schema.notifications).set(set).where(eq(schema.notifications.userId, f.w.dev.id)))
        expect(failure).toMatchObject({ code: '23001', message: 'notifications closing fields are set once' })
      }
      // An update that changes nothing about the closing is not refused.
      expect(await refused(tx, (sp) => sp.update(schema.notifications).set({ closedHow: 'acted' }).where(eq(schema.notifications.userId, f.w.dev.id)))).toBeUndefined()
    })
  })

  it('a row can be deleted (the cascade needs it), and deleting a membership deletes its rows and only its rows', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await put(tx, f.base)
      await put(tx, { ...f.base, userId: f.w.dev2.id })
      await tx.execute(dsql`delete from public.project_member_roles where member_id in (select id from public.project_members where project_id = ${f.w.id} and user_id = ${f.w.dev.id})`)
      await tx.execute(dsql`delete from public.project_members where project_id = ${f.w.id} and user_id = ${f.w.dev.id}`)
      const left = await tx.select({ userId: schema.notifications.userId }).from(schema.notifications).where(eq(schema.notifications.projectId, f.w.id))
      // The question the owner asked dev (made by the fixture) went with the membership too; dev2's row stays.
      expect(left.map((r) => r.userId)).toEqual([f.w.dev2.id])
      expect((await refused(tx, (sp) => sp.delete(schema.notifications).where(eq(schema.notifications.userId, f.w.dev2.id))))).toBeUndefined()
    })
  })
})

describe('row-level security', () => {
  it('is enabled, with no policy, and the API roles have no right on the table', async () => {
    const [t] = await sql<{ rls: boolean; forced: boolean }[]>`select relrowsecurity as rls, relforcerowsecurity as forced from pg_class where oid = 'public.notifications'::regclass`
    expect(t).toEqual({ rls: true, forced: false })
    expect(await sql`select 1 from pg_policy where polrelid = 'public.notifications'::regclass`).toHaveLength(0)
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [r] = await sql<{ s: boolean; i: boolean; u: boolean; d: boolean }[]>`
        select has_table_privilege(${role}, 'public.notifications', 'select') as s, has_table_privilege(${role}, 'public.notifications', 'insert') as i,
               has_table_privilege(${role}, 'public.notifications', 'update') as u, has_table_privilege(${role}, 'public.notifications', 'delete') as d`
      expect(r).toEqual({ s: false, i: false, u: false, d: false })
    }
  })
})
