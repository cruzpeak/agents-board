import { and, asc, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import {
  approveCard,
  archiveCard,
  blockCard,
  createCard,
  editCard,
  moveCard as moveCardRaw,
  sendBackCard,
  setCardLinks,
} from '@/lib/cards/data'
import * as entries from '@/lib/cards/entries'
import { appendEntry } from '@/lib/cards/entries'
import { DEFAULT_STAGES, createProject } from '@/lib/projects/data'
import { sql, uniq } from './helpers'

// Every stage change writes its handoff entry in its own transaction (specs/features/threads.md). Races and
// rollbacks that need committed data are in threads-race.test.ts.

afterAll(async () => {
  await sql.end()
})

const db = drizzle(sql, { schema })
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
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

async function person(tx: Tx, owner = false): Promise<string> {
  if (owner) await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`}) returning id`)
  const [row] = await tx
    .insert(schema.users)
    .values({ kind: 'human', authUserId: rows[0]!.id, displayName: 'Test person', handle: `h${uniq()}`, isOwner: owner })
    .returning({ id: schema.users.id })
  return row!.id
}

type World = { owner: string; id: string; slug: string }
async function world(tx: Tx): Promise<World> {
  const owner = await person(tx, true)
  const slug = `p${uniq()}`
  const r = await createProject(tx, { id: owner }, { name: 'Shop', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  return { owner, id: r.value.id, slug }
}
const O = (w: World) => ({ id: w.owner })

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

async function moveCard(tx: Tx, w: World, number: number, to: string, extra: Record<string, unknown> = {}) {
  const [current] = await tx.execute<{ key: string }>(dsql`
    select s.key from public.cards c join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
    where c.project_id = ${w.id} and c.number = ${number}`)
  return moveCardRaw(tx, O(w), w.slug, number, { from: current!.key, to, ...extra })
}

async function newCard(tx: Tx, w: World, over: Record<string, unknown> = {}): Promise<number> {
  const made = await createCard(tx, O(w), w.slug, { ...COMPLETE, ...over })
  if (!made.ok) throw new Error('could not create')
  // The criterion is written directly, like the cards of the first milestones: addCriterion also writes a "card
  // changed" event (threads-events.test.ts), which these tests about handoff numbers do not want in the thread.
  const [card] = await tx.select().from(schema.cards).where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.number, made.value.number)))
  await tx.insert(schema.cardAcceptanceCriteria).values({ cardId: card!.id, number: 1, text: 'AC one', position: 0 })
  await tx.update(schema.cards).set({ lastCriterionNumber: 1, version: dsql`${schema.cards.version} + 1` }).where(eq(schema.cards.id, card!.id))
  return made.value.number
}

/** The card, with its entries and stage changes as the thread shows them. */
async function thread(tx: Tx, w: World, number: number) {
  const [c] = await tx.select().from(schema.cards).where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.number, number)))
  const entries = await tx.select().from(schema.cardEntries).where(eq(schema.cardEntries.cardId, c!.id)).orderBy(asc(schema.cardEntries.number))
  const changes = await tx
    .select()
    .from(schema.cardStageChanges)
    .where(eq(schema.cardStageChanges.cardId, c!.id))
    .orderBy(asc(schema.cardStageChanges.createdAt), asc(schema.cardStageChanges.cardVersion))
  return { card: c!, entries, changes }
}

async function roleKeys(tx: Tx, w: World): Promise<Map<string, string>> {
  const rows = await tx.select().from(schema.projectRoles).where(eq(schema.projectRoles.projectId, w.id))
  return new Map(rows.map((r) => [r.id, r.key]))
}
async function stageKeys(tx: Tx, w: World): Promise<Map<string, string>> {
  const rows = await tx.select().from(schema.projectStages).where(eq(schema.projectStages.projectId, w.id))
  return new Map(rows.map((r) => [r.id, r.key]))
}

/** The last stage change and its entry, as strings a test can compare. */
async function last(tx: Tx, w: World, number: number) {
  const t = await thread(tx, w, number)
  const roles = await roleKeys(tx, w)
  const stages = await stageKeys(tx, w)
  const change = t.changes.at(-1)!
  const entry = t.entries.at(-1)!
  return {
    t,
    change,
    entry,
    shape: {
      kind: change.kind,
      from: change.fromStageId ? stages.get(change.fromStageId) : null,
      to: stages.get(change.toStageId),
      fromRole: change.fromRoleId ? roles.get(change.fromRoleId) : null,
      toRole: change.toRoleId ? roles.get(change.toRoleId) : null,
    },
  }
}

const auditOf = async (tx: Tx, w: World, action: string) =>
  (await tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.projectId, w.id), eq(schema.auditLog.action, action))))
    .map((r) => r.details)

/** Counts what a write must leave alone: stage changes, entries and the counter of the card, and the audit rows of the project. */
async function counts(tx: Tx, w: World, number: number) {
  const t = await thread(tx, w, number)
  const [a] = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.audit_log where project_id = ${w.id}`)
  return { changes: t.changes.length, entries: t.entries.length, counter: t.card.lastEntryNumber, audits: a!.n }
}

describe('the acting role of each stage in a new project', () => {
  it('gives the eight stages the roles of the brief, in the transaction that creates the project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const roles = await roleKeys(tx, w)
      const rows = await tx.select().from(schema.projectStages).where(eq(schema.projectStages.projectId, w.id)).orderBy(asc(schema.projectStages.position))
      expect(rows.map((s) => [s.key, s.actingRoleId ? roles.get(s.actingRoleId) : null])).toEqual([
        ['backlog', 'product'],
        ['refining', 'product'],
        ['awaiting-approval', 'approver'],
        ['ready', 'developer'],
        ['in-development', 'developer'],
        ['in-review', null],
        ['qa-on-pre', 'qa'],
        ['done', null],
      ])
      expect(rows.map((s) => [s.key, s.actingRoleId ? roles.get(s.actingRoleId) : null])).toEqual(
        DEFAULT_STAGES.map((s) => [s.key, s.actingRole]),
      )
    })
  })
})

describe('each kind of stage change writes exactly one handoff entry', () => {
  it('create: entry 1, no "from", "to" is Product, authored by the actor; the audit row names it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      const { t, change, entry, shape } = await last(tx, w, n)
      expect(shape).toEqual({ kind: 'create', from: null, to: 'backlog', fromRole: null, toRole: 'product' })
      expect(t.entries).toHaveLength(1)
      expect(entry).toMatchObject({ number: 1, kind: 'handoff', authorUserId: w.owner, stageChangeId: change.id, body: null, cardId: t.card.id, projectId: w.id })
      expect(t.card.lastEntryNumber).toBe(1)
      expect(await auditOf(tx, w, 'card.create')).toEqual([{ number: n, title: 'A card', type: 'feature', stage: 'backlog', entry: 1 }])
    })
  })

  it('move: the next number, "from" and "to" roles copied from the stages, the note stays the summary', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      expect((await moveCard(tx, w, n, 'refining', { note: 'pull it in' })).ok).toBe(true)
      let l = await last(tx, w, n)
      expect(l.shape).toEqual({ kind: 'move', from: 'backlog', to: 'refining', fromRole: 'product', toRole: 'product' })
      expect(l.entry).toMatchObject({ number: 2, authorUserId: w.owner, stageChangeId: l.change.id })
      expect(l.change.note).toBe('pull it in')
      expect(l.t.card.lastEntryNumber).toBe(2)
      expect(await auditOf(tx, w, 'card.move')).toEqual([{ number: n, from: 'backlog', to: 'refining', version: l.t.card.version, entry: 2 }])
      // Awaiting approval: Approver; and a move into a stage with no acting role has no "to" role.
      expect((await moveCard(tx, w, n, 'awaiting-approval')).ok).toBe(true)
      l = await last(tx, w, n)
      expect(l.shape).toMatchObject({ fromRole: 'product', toRole: 'approver' })
      expect(l.entry.number).toBe(3)
    })
  })

  it('approve: entry from Approver to Developer, no summary', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      await moveCard(tx, w, n, 'refining')
      await moveCard(tx, w, n, 'awaiting-approval')
      const before = await thread(tx, w, n)
      const r = await approveCard(tx, O(w), w.slug, n, before.card.version)
      expect(r.ok).toBe(true)
      const l = await last(tx, w, n)
      expect(l.shape).toEqual({ kind: 'approve', from: 'awaiting-approval', to: 'ready', fromRole: 'approver', toRole: 'developer' })
      expect(l.entry).toMatchObject({ number: 4, authorUserId: w.owner, stageChangeId: l.change.id })
      expect(l.change.note).toBeNull()
      expect((await auditOf(tx, w, 'card.approve'))[0]).toMatchObject({ entry: 4 })
    })
  })

  it('send back: entry from Approver to Product, the reason is the summary', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      await moveCard(tx, w, n, 'refining')
      await moveCard(tx, w, n, 'awaiting-approval')
      const before = await thread(tx, w, n)
      expect((await sendBackCard(tx, O(w), w.slug, n, before.card.version, { reason: 'not yet' })).ok).toBe(true)
      const l = await last(tx, w, n)
      expect(l.shape).toEqual({ kind: 'send_back', from: 'awaiting-approval', to: 'refining', fromRole: 'approver', toRole: 'product' })
      expect(l.entry).toMatchObject({ number: 4, authorUserId: w.owner, stageChangeId: l.change.id })
      expect(l.change.note).toBe('not yet')
      expect((await auditOf(tx, w, 'card.send_back'))[0]).toMatchObject({ entry: 4 })
    })
  })

  it('return to Refining by an edit: one entry, from the stage the card was in, authored by the member who edited', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      await moveCard(tx, w, n, 'refining')
      await moveCard(tx, w, n, 'awaiting-approval')
      let t = await thread(tx, w, n)
      await approveCard(tx, O(w), w.slug, n, t.card.version) // entries: create, move, move, approve
      t = await thread(tx, w, n)
      const edited = await editCard(tx, O(w), w.slug, n, t.card.version, { ...COMPLETE, title: 'Edited', confirmReturn: 'on' })
      expect(edited.ok && edited.value.returned).toBe(true)
      const l = await last(tx, w, n)
      expect(l.shape).toEqual({ kind: 'edit_return', from: 'ready', to: 'refining', fromRole: 'developer', toRole: 'product' })
      expect(l.entry).toMatchObject({ number: 5, authorUserId: w.owner, stageChangeId: l.change.id })
      expect(l.change.note).toBeNull()
      expect(l.t.card.lastEntryNumber).toBe(5)
      const audit = (await auditOf(tx, w, 'card.edit'))[0]
      expect(audit).toMatchObject({ returned: true, from: 'ready', entry: 5 })
    })
  })

  it('a move into and out of In review and Done: no role on that side', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w, {})
      await moveCard(tx, w, n, 'refining')
      await moveCard(tx, w, n, 'awaiting-approval')
      const t = await thread(tx, w, n)
      await approveCard(tx, O(w), w.slug, n, t.card.version)
      await moveCard(tx, w, n, 'in-development')
      await moveCard(tx, w, n, 'in-review')
      expect((await last(tx, w, n)).shape).toMatchObject({ from: 'in-development', fromRole: 'developer', to: 'in-review', toRole: null })
      await moveCard(tx, w, n, 'qa-on-pre')
      expect((await last(tx, w, n)).shape).toMatchObject({ from: 'in-review', fromRole: null, to: 'qa-on-pre', toRole: 'qa' })
      await moveCard(tx, w, n, 'done')
      expect((await last(tx, w, n)).shape).toMatchObject({ from: 'qa-on-pre', fromRole: 'qa', to: 'done', toRole: null })
      const t2 = await thread(tx, w, n)
      // One entry per stage change, numbers 1..n with no gap, each entry pointing at a different stage change.
      expect(t2.entries.map((e) => e.number)).toEqual(t2.changes.map((_, i) => i + 1))
      expect(new Set(t2.entries.map((e) => e.stageChangeId)).size).toBe(t2.changes.length)
      expect(t2.card.lastEntryNumber).toBe(t2.changes.length)
    })
  })

  it('numbers are per card: two cards each count from 1', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const a = await newCard(tx, w)
      const b = await newCard(tx, w, { title: 'Other' })
      await moveCard(tx, w, a, 'refining')
      expect((await thread(tx, w, a)).entries.map((e) => e.number)).toEqual([1, 2])
      expect((await thread(tx, w, b)).entries.map((e) => e.number)).toEqual([1])
    })
  })
})

describe('what writes nothing', () => {
  it('a move to the same stage (changed: false) and a refused move write no entry and no stage change', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      const before = await counts(tx, w, n)
      expect(await moveCard(tx, w, n, 'backlog')).toMatchObject({ ok: true, value: { changed: false } })
      expect(await moveCard(tx, w, n, 'ready')).toMatchObject({ ok: false, reason: 'not-allowed' })
      expect(await moveCard(tx, w, n, 'awaiting-approval')).toMatchObject({ ok: false, reason: 'not-allowed' })
      expect(await moveCard(tx, w, n, 'nowhere')).toMatchObject({ ok: false })
      expect(await moveCard(tx, w, n, 'refining', { note: 'x'.repeat(2001) })).toMatchObject({ ok: false, reason: 'invalid' })
      expect(await moveCardRaw(tx, O(w), w.slug, n, { from: 'refining', to: 'backlog' })).toMatchObject({ ok: false, reason: 'stage-changed' })
      expect(await counts(tx, w, n)).toEqual(before)
    })
  })

  it('refusals of approval, send back and the checklist write nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      await moveCard(tx, w, n, 'refining')
      const before = await counts(tx, w, n)
      const v = (await thread(tx, w, n)).card.version
      expect(await approveCard(tx, O(w), w.slug, n, v)).toMatchObject({ ok: false, reason: 'not-allowed' })
      expect(await sendBackCard(tx, O(w), w.slug, n, v, { reason: 'x' })).toMatchObject({ ok: false, reason: 'not-allowed' })
      const empty = await newCard(tx, w, { problem: '' })
      await moveCard(tx, w, empty, 'refining')
      const mid = await counts(tx, w, empty)
      expect(await moveCard(tx, w, empty, 'awaiting-approval')).toMatchObject({ ok: false, reason: 'not-ready' })
      expect(await counts(tx, w, empty)).toEqual(mid)
      await moveCard(tx, w, n, 'awaiting-approval')
      const waiting = await counts(tx, w, n)
      const vv = (await thread(tx, w, n)).card.version
      expect(await approveCard(tx, O(w), w.slug, n, vv - 1)).toMatchObject({ ok: false, reason: 'stale' })
      expect(await sendBackCard(tx, O(w), w.slug, n, vv, { reason: '  ' })).toMatchObject({ ok: false, reason: 'invalid' })
      expect(await counts(tx, w, n)).toEqual(waiting)
      expect(before.entries).toBe(2)
    })
  })

  it('an edit that changes nothing, an edit that is refused for want of confirmation, links, block and archive write no handoff entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      await moveCard(tx, w, n, 'refining')
      await moveCard(tx, w, n, 'awaiting-approval')
      const t = await thread(tx, w, n)
      await approveCard(tx, O(w), w.slug, n, t.card.version)
      const base = await counts(tx, w, n)
      const v = (await thread(tx, w, n)).card.version
      expect(await editCard(tx, O(w), w.slug, n, v, { ...COMPLETE })).toMatchObject({ ok: true, value: { changed: false } })
      expect(await editCard(tx, O(w), w.slug, n, v, { ...COMPLETE, title: 'Changed' })).toMatchObject({ ok: false, reason: 'needs-confirmation' })
      expect(await counts(tx, w, n)).toEqual(base)
      // Writes that are not stage changes bump the card but write no handoff entry.
      expect((await setCardLinks(tx, O(w), w.slug, n, v, { branch: 'feature/x', prUrl: '', stagingUrl: '', commitSha: '' })).ok).toBe(true)
      expect((await blockCard(tx, O(w), w.slug, n, { reason: 'waiting' })).ok).toBe(true)
      expect((await archiveCard(tx, O(w), w.slug, n)).ok).toBe(true)
      const after = await thread(tx, w, n)
      expect(after.changes).toHaveLength(base.changes)
      expect(after.entries.filter((e) => e.kind === 'handoff')).toHaveLength(base.changes)
      // What they do write is an event each (threads-events.test.ts).
      expect(after.entries.filter((e) => e.kind === 'event').map((e) => e.eventType)).toEqual(['card_changed', 'blocked', 'archived'])
    })
  })
})

describe('the numbering function', () => {
  it('gives 1, 2, 3 and writes entries of any kind with the number it gave', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w) // entry 1
      const t = await thread(tx, w, n)
      const common = { projectId: w.id, cardId: t.card.id, authorUserId: w.owner }
      expect(await appendEntry(tx, { ...common, kind: 'comment', body: 'hello' })).toBe(2)
      expect(await appendEntry(tx, { ...common, kind: 'event', eventType: 'blocked' })).toBe(3)
      const after = await thread(tx, w, n)
      expect(after.entries.map((e) => [e.number, e.kind])).toEqual([[1, 'handoff'], [2, 'comment'], [3, 'event']])
      expect(after.card.lastEntryNumber).toBe(3) // the counter is the last number written: no gap
      // The number-giving function is private: appendEntry (and recordStageChange on top of it) is the only way to a number.
      expect(Object.keys(entries).sort()).toEqual(['appendEntry', 'insertEntry', 'recordEvent', 'recordStageChange'])
    })
  })

  it('a refused insert gives its number back (the transaction rolls back the counter)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await newCard(tx, w)
      const t = await thread(tx, w, n)
      await expect(
        tx.transaction(async (inner) => {
          await appendEntry(inner, { projectId: w.id, cardId: t.card.id, authorUserId: w.owner, kind: 'comment', body: '' })
        }),
      ).rejects.toThrow()
      expect((await thread(tx, w, n)).card.lastEntryNumber).toBe(1)
      expect(await appendEntry(tx, { projectId: w.id, cardId: t.card.id, authorUserId: w.owner, kind: 'comment', body: 'ok' })).toBe(2)
    })
  })
})
