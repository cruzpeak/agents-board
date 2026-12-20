import { and, asc, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import {
  addCriterion,
  approveCard,
  archiveCard,
  blockCard,
  canApproveCards,
  createCard,
  editCard,
  editCriterion,
  getCard,
  listBoard,
  moveCard as moveCardRaw,
  removeCriterion,
  sendBackCard,
  setCardLinks,
  unarchiveCard,
  unblockCard,
} from '@/lib/cards/data'
import { allowedMoves, APPROVED_STAGES, STAGE_KEYS } from '@/lib/cards/workflow'
import { createProject } from '@/lib/projects/data'
import { enabledApprovers } from '@/lib/members/data'
import { sql, uniq } from './helpers'

afterAll(async () => {
  await sql.end()
})

const queries: string[] = []
const db = drizzle(sql, { schema, logger: { logQuery: (q) => void queries.push(q) } })
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class Rollback extends Error {}

/**
 * `moveCard` as a screen calls it: it says which stage it saw the card in. Most tests want "the card as it
 * is now", so this reads that first and passes it as `from`; a test that is about a stale board passes its own.
 */
async function moveCard(tx: Tx, actor: { id: string }, slug: string, number: unknown, raw: Record<string, unknown>) {
  const [current] = await tx.execute<{ key: string }>(dsql`
    select s.key from public.cards c
    join public.projects p on p.id = c.project_id
    join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
    where p.slug = ${slug} and c.number = ${typeof number === 'number' ? number : -1}`)
  return moveCardRaw(tx, actor, slug, number, { from: current?.key ?? 'backlog', ...raw })
}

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

async function person(tx: Tx, opts: { owner?: boolean } = {}): Promise<string> {
  if (opts.owner) await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`})
    returning id`)
  const [row] = await tx
    .insert(schema.users)
    .values({ kind: 'human', authUserId: rows[0]!.id, displayName: 'Test person', handle: `h${uniq()}`, isOwner: opts.owner ?? false })
    .returning({ id: schema.users.id })
  return row!.id
}

type World = { owner: string; member: string; id: string; slug: string }

/** An owner who holds the Approver role (createProject gives it), a member who does not, and a project with the eight stages. */
async function world(tx: Tx): Promise<World> {
  const owner = await person(tx, { owner: true })
  const member = await person(tx)
  const slug = `p${uniq()}`
  const r = await createProject(tx, { id: owner }, { name: 'Shop', slug, description: '' })
  if (!r.ok) throw new Error(`could not create project: ${r.reason}`)
  await tx.insert(schema.projectMembers).values({ projectId: r.value.id, userId: member })
  return { owner, member, id: r.value.id, slug }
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

async function stageId(tx: Tx, w: World, key: string): Promise<string> {
  const [s] = await tx
    .select({ id: schema.projectStages.id })
    .from(schema.projectStages)
    .where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, key)))
  return s!.id
}

async function stageKeys(tx: Tx, w: World): Promise<Map<string, string>> {
  const rows = await tx.select().from(schema.projectStages).where(eq(schema.projectStages.projectId, w.id))
  return new Map(rows.map((r) => [r.id, r.key]))
}

const row = async (tx: Tx, w: World, number: number) => {
  const [r] = await tx
    .select()
    .from(schema.cards)
    .where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.number, number)))
  return r!
}

/** Puts a card in a stage directly (not through the code under test), at the end, with the approval when the stage is an approved one. */
async function put(tx: Tx, w: World, number: number, key: string, approved = (APPROVED_STAGES as readonly string[]).includes(key)) {
  const c = await row(tx, w, number)
  const id = await stageId(tx, w, key)
  const [last] = await tx
    .select({ next: dsql<number>`coalesce(max(${schema.cards.position}) + 1, 0)` })
    .from(schema.cards)
    .where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.stageId, id)))
  await tx
    .update(schema.cards)
    .set({
      stageId: id,
      position: last!.next,
      ...(approved ? { approvedByUserId: w.owner, approvedAt: new Date(), approvedVersion: c.version } : {}),
    })
    .where(eq(schema.cards.id, c.id))
}

/** A card that passes the checklist (all fields and one criterion), placed in `key`. Returns its number. */
async function card(tx: Tx, w: World, key: string, over: Record<string, unknown> = {}): Promise<number> {
  const made = await createCard(tx, O(w), w.slug, { ...COMPLETE, ...over })
  if (!made.ok) throw new Error(`could not create: ${JSON.stringify(made)}`)
  const ac = await addCriterion(tx, O(w), w.slug, made.value.number, 1, { text: 'AC one' })
  if (!ac.ok) throw new Error('could not add criterion')
  if (key !== 'backlog') await put(tx, w, made.value.number, key)
  return made.value.number
}

const SINCE_START = dsql`${schema.auditLog.createdAt} >= now()`
const audits = (tx: Tx, w: World, action?: string) =>
  tx
    .select()
    .from(schema.auditLog)
    .where(
      action
        ? and(eq(schema.auditLog.projectId, w.id), eq(schema.auditLog.action, action), SINCE_START)
        : and(eq(schema.auditLog.projectId, w.id), SINCE_START),
    )
    .orderBy(asc(schema.auditLog.createdAt), dsql`(${schema.auditLog.details}->>'version')::int nulls first`)
const auditCount = async (tx: Tx, w: World) => (await audits(tx, w)).length

async function history(tx: Tx, w: World, number: number) {
  const c = await row(tx, w, number)
  const keys = await stageKeys(tx, w)
  const rows = await tx
    .select()
    .from(schema.cardStageChanges)
    .where(eq(schema.cardStageChanges.cardId, c.id))
    .orderBy(asc(schema.cardStageChanges.cardVersion))
  return rows.map((r) => ({
    kind: r.kind,
    from: r.fromStageId ? keys.get(r.fromStageId)! : null,
    to: keys.get(r.toStageId)!,
    note: r.note,
    cardVersion: r.cardVersion,
  }))
}
/** History without the `create` row and the criterion setup, i.e. what the workflow wrote. */
const workflowHistory = async (tx: Tx, w: World, n: number) => (await history(tx, w, n)).filter((h) => h.kind !== 'create')

async function where(tx: Tx, w: World, number: number) {
  const c = await row(tx, w, number)
  return (await stageKeys(tx, w)).get(c.stageId)!
}

const approvalOf = (c: Awaited<ReturnType<typeof row>>) => [c.approvedByUserId, c.approvedAt, c.approvedVersion]
const NO_APPROVAL = [null, null, null]

/** The state a refused or unchanged write must leave alone. */
async function snapshot(tx: Tx, w: World, number: number) {
  const c = await row(tx, w, number)
  const crit = await tx.select().from(schema.cardAcceptanceCriteria).where(eq(schema.cardAcceptanceCriteria.cardId, c.id))
  return { c, crit, hist: await history(tx, w, number), audits: await auditCount(tx, w) }
}

async function setLimit(tx: Tx, w: World, key: string, limit: number | null) {
  await tx
    .update(schema.projectStages)
    .set({ wipLimit: limit })
    .where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, key)))
}
async function archiveStage(tx: Tx, w: World, key: string) {
  await tx
    .update(schema.projectStages)
    .set({ archivedAt: new Date() })
    .where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, key)))
}

const STAGE_NAMES: Record<string, string> = {
  backlog: 'Backlog',
  refining: 'Refining',
  'awaiting-approval': 'Awaiting approval',
  ready: 'Ready',
  'in-development': 'In development',
  'in-review': 'In review',
  'qa-on-pre': 'QA on PRE',
  done: 'Done',
}

// ---------------------------------------------------------------------------------------------

describe('moveCard: the table', () => {
  it('agrees with allowedMoves for all 64 pairs of stages', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const stages = STAGE_KEYS.map((key) => ({ key, name: STAGE_NAMES[key]! }))
      for (const from of STAGE_KEYS) {
        const allowed = allowedMoves(from, stages).map((o) => o.key)
        for (const to of STAGE_KEYS) {
          const n = await card(tx, w, from)
          const r = await moveCardRaw(tx, O(w), w.slug, n, { from, to })
          if (from === to) {
            expect(r, `${from} -> ${to}`).toEqual({ ok: true, value: { number: n, version: 2, changed: false } })
            expect(allowed).not.toContain(to)
          } else if (allowed.includes(to)) {
            expect(r, `${from} -> ${to}`).toEqual({ ok: true, value: { number: n, version: 3, changed: true, entry: expect.any(Number) } })
            expect(await where(tx, w, n)).toBe(to)
          } else {
            expect(r, `${from} -> ${to}`).toEqual({
              ok: false,
              reason: 'not-allowed',
              from,
              to,
              fromName: STAGE_NAMES[from],
              toName: STAGE_NAMES[to],
            })
            expect(await where(tx, w, n)).toBe(from)
            expect((await row(tx, w, n)).version).toBe(2)
          }
        }
      }
    })
  })

  it('allows exactly the moves of the brief', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const ok: [string, string][] = [
        ['backlog', 'refining'],
        ['refining', 'awaiting-approval'],
        ['ready', 'in-development'],
        ['ready', 'done'],
        ['done', 'ready'],
        ['in-review', 'qa-on-pre'],
        ['qa-on-pre', 'in-development'],
        ['in-development', 'refining'],
        ['done', 'backlog'],
        ['awaiting-approval', 'refining'],
        ['awaiting-approval', 'backlog'],
        ['refining', 'backlog'],
        ['ready', 'refining'],
      ]
      for (const [from, to] of ok) {
        const n = await card(tx, w, from)
        expect(await moveCard(tx, O(w), w.slug, n, { to }), `${from} -> ${to}`).toMatchObject({ ok: true, value: { changed: true } })
      }
      const no: [string, string][] = [
        ['backlog', 'ready'],
        ['refining', 'ready'],
        ['awaiting-approval', 'ready'],
        ['backlog', 'awaiting-approval'],
        ['ready', 'awaiting-approval'],
        ['done', 'awaiting-approval'],
        ['backlog', 'in-development'],
        ['refining', 'done'],
        ['awaiting-approval', 'in-review'],
      ]
      for (const [from, to] of no) {
        const n = await card(tx, w, from)
        expect(await moveCard(tx, O(w), w.slug, n, { to }), `${from} -> ${to}`).toMatchObject({ ok: false, reason: 'not-allowed', from, to })
      }
    })
  })

  it('moves to the end of the new stage, bumps the version once, writes one history row and one audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const other = await card(tx, w, 'in-development')
      const n = await card(tx, w, 'ready')
      const before = await row(tx, w, n)
      const r = await moveCard(tx, O(w), w.slug, n, { to: 'in-development', note: ' picked up\r\nnow ' })
      expect(r).toEqual({ ok: true, value: { number: n, version: before.version + 1, changed: true, entry: expect.any(Number) } })
      const after = await row(tx, w, n)
      expect(after.position).toBe((await row(tx, w, other)).position + 1)
      expect(await workflowHistory(tx, w, n)).toEqual([
        { kind: 'move', from: 'ready', to: 'in-development', note: 'picked up\nnow', cardVersion: before.version + 1 },
      ])
      const rows = await audits(tx, w, 'card.move')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        targetType: 'card',
        targetId: after.id,
        actorUserId: w.owner,
        details: { number: n, from: 'ready', to: 'in-development', version: before.version + 1 },
      })
      expect(JSON.stringify(rows[0]!.details)).not.toContain('picked up')
      // A move without a note stores null.
      const m = await moveCard(tx, O(w), w.slug, n, { to: 'done' })
      expect(m).toMatchObject({ ok: true, value: { changed: true } })
      expect((await workflowHistory(tx, w, n)).at(-1)).toMatchObject({ note: null })
    })
  })

  it('a move to the same stage is changed:false and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'in-review')
      const before = await snapshot(tx, w, n)
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'in-review', note: 'x' })).toEqual({
        ok: true,
        value: { number: n, version: before.c.version, changed: false },
      })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })

  it('a move from a stage the card is no longer in is refused, says where the card is now, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'in-review')
      const before = await snapshot(tx, w, n)
      // The caller's board still shows the card in Awaiting approval.
      expect(await moveCardRaw(tx, O(w), w.slug, n, { from: 'awaiting-approval', to: 'backlog' })).toEqual({
        ok: false,
        reason: 'stage-changed',
        from: 'awaiting-approval',
        fromName: 'Awaiting approval',
        current: 'in-review',
        currentName: 'In review',
      })
      expect(await snapshot(tx, w, n)).toEqual(before)
      expect(await where(tx, w, n)).toBe('in-review')
    })
  })

  it('the approval survives a stale move that would have cleared it, and the card moves from where it really is', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      const seen = await row(tx, w, n)
      // Approved and sent on elsewhere while a Move control was open on the old board.
      expect(await approveCard(tx, O(w), w.slug, n, seen.version)).toMatchObject({ ok: true })
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'in-review' })).toMatchObject({ ok: true })
      const approved = await row(tx, w, n)
      expect(approved.approvedByUserId).toBe(w.owner)
      const refused = await moveCardRaw(tx, O(w), w.slug, n, { from: 'awaiting-approval', to: 'backlog' })
      expect(refused).toMatchObject({ ok: false, reason: 'stage-changed', current: 'in-review' })
      const after = await row(tx, w, n)
      expect(approvalOf(after)).toEqual(approvalOf(approved))
      expect(after.version).toBe(approved.version)
      expect(await where(tx, w, n)).toBe('in-review')
      // Asked again from where the card really is, the same move is allowed (and clears the approval, as the rules say).
      expect(await moveCardRaw(tx, O(w), w.slug, n, { from: 'in-review', to: 'backlog' })).toMatchObject({ ok: true, value: { changed: true } })
      expect(approvalOf(await row(tx, w, n))).toEqual(NO_APPROVAL)
    })
  })

  it('checks the stage right after the card and not before: input, access, card and archived come first, the target and the table after', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'in-review')
      const stale = { from: 'backlog' }
      // Input first: a missing or malformed `from` or `to`.
      expect(await moveCardRaw(tx, O(w), w.slug, n, { to: 'refining' })).toMatchObject({ ok: false, reason: 'invalid', fields: { from: expect.any(String) } })
      // Access and the card come before the stage check.
      expect(await moveCardRaw(tx, { id: w.member }, w.slug, n, { ...stale, to: 'refining' })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await moveCardRaw(tx, O(w), w.slug, 99, { ...stale, to: 'refining' })).toEqual({ ok: false, reason: 'not-found' })
      // The stage check comes before the target and the table: a missing target and a move the table refuses are both reported as a stale board.
      expect(await moveCardRaw(tx, O(w), w.slug, n, { ...stale, to: 'nowhere' })).toMatchObject({ ok: false, reason: 'stage-changed' })
      expect(await moveCardRaw(tx, O(w), w.slug, n, { ...stale, to: 'awaiting-approval' })).toMatchObject({ ok: false, reason: 'stage-changed' })
      // A `from` that is not a stage of the project at all has no name.
      expect(await moveCardRaw(tx, O(w), w.slug, n, { from: 'ghost', to: 'refining' })).toMatchObject({ ok: false, reason: 'stage-changed', from: 'ghost', fromName: null, currentName: 'In review' })
      // Archived comes before the stage check.
      await archiveCard(tx, O(w), w.slug, n)
      expect(await moveCardRaw(tx, O(w), w.slug, n, { ...stale, to: 'refining' })).toEqual({ ok: false, reason: 'archived' })
    })
  })

  it('moves a blocked card like any other, and keeps it blocked', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'backlog')
      await blockCard(tx, O(w), w.slug, n, { reason: 'stuck' })
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
      expect((await row(tx, w, n)).blockedReason).toBe('stuck')
    })
  })

  it('refuses an archived card, an unknown card, a member, an outsider and bad input, writing nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const outsider = await person(tx)
      const n = await card(tx, w, 'backlog')
      await archiveCard(tx, O(w), w.slug, n)
      const before = await auditCount(tx, w)
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'refining' })).toEqual({ ok: false, reason: 'archived' })
      expect(await moveCard(tx, O(w), w.slug, 99, { to: 'refining' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await moveCard(tx, { id: w.member }, w.slug, n, { to: 'refining' })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await moveCard(tx, { id: outsider }, w.slug, n, { to: 'refining' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await moveCard(tx, O(w), w.slug, n, {})).toEqual({ ok: false, reason: 'invalid', fields: { to: 'Choose a stage' } })
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'done', note: 'x'.repeat(2001) })).toEqual({
        ok: false,
        reason: 'invalid',
        fields: { note: 'Use 2000 characters or fewer' },
      })
      expect(await auditCount(tx, w)).toBe(before)
    })
  })

  it('a target the project does not have, or whose stage is archived, is no-stage', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'ready')
      const before = await snapshot(tx, w, n)
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'nowhere' })).toEqual({ ok: false, reason: 'no-stage' })
      await archiveStage(tx, w, 'done')
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'done' })).toEqual({ ok: false, reason: 'no-stage' })
      // Even a move that the table refuses is no-stage first when the target is missing.
      const b = await card(tx, w, 'refining')
      await archiveStage(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, b, { to: 'backlog' })).toEqual({ ok: false, reason: 'no-stage' })
      expect((await snapshot(tx, w, n)).c).toEqual(before.c)
    })
  })

  it('a stage whose key is not one of the eight is neither source nor target: not-allowed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const [custom] = await tx
        .insert(schema.projectStages)
        .values({ projectId: w.id, key: 'extra', name: 'Extra', position: 20 })
        .returning()
      const n = await card(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'extra' })).toEqual({
        ok: false,
        reason: 'not-allowed',
        from: 'backlog',
        to: 'extra',
        fromName: 'Backlog',
        toName: 'Extra',
      })
      await tx.update(schema.cards).set({ stageId: custom!.id }).where(and(eq(schema.cards.projectId, w.id), eq(schema.cards.number, n)))
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'backlog' })).toEqual({
        ok: false,
        reason: 'not-allowed',
        from: 'extra',
        to: 'backlog',
        fromName: 'Extra',
        toName: 'Backlog',
      })
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'extra' })).toMatchObject({ ok: false, reason: 'not-allowed' })
    })
  })
})

describe('moveCard: the Refining limit', () => {
  it('lets cards in while Refining holds fewer than its limit and refuses at the limit, carrying it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await card(tx, w, 'refining')
      await card(tx, w, 'refining')
      const a = await card(tx, w, 'backlog')
      const b = await card(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, a, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
      const before = await snapshot(tx, w, b)
      expect(await moveCard(tx, O(w), w.slug, b, { to: 'refining' })).toEqual({ ok: false, reason: 'refining-full', limit: 3, count: 3 })
      expect(await snapshot(tx, w, b)).toEqual(before)
    })
  })

  it('does not count archived cards', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const held = [await card(tx, w, 'refining'), await card(tx, w, 'refining'), await card(tx, w, 'refining')]
      const n = await card(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'refining' })).toEqual({ ok: false, reason: 'refining-full', limit: 3, count: 3 })
      await archiveCard(tx, O(w), w.slug, held[0]!)
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
    })
  })

  it('has no limit when the limit is null, and uses the limit the stage has', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await setLimit(tx, w, 'refining', null)
      for (let i = 0; i < 5; i++) await card(tx, w, 'refining')
      const n = await card(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
      await setLimit(tx, w, 'refining', 6)
      const m = await card(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, m, { to: 'refining' })).toEqual({ ok: false, reason: 'refining-full', limit: 6, count: 6 })
    })
  })

  it('only governs pulling from Backlog: other moves into Refining may go over it, and then nothing can be pulled', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (let i = 0; i < 3; i++) await card(tx, w, 'refining')
      const fromDev = await card(tx, w, 'in-development')
      const fromAwaiting = await card(tx, w, 'awaiting-approval')
      expect(await moveCard(tx, O(w), w.slug, fromDev, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
      expect(await moveCard(tx, O(w), w.slug, fromAwaiting, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
      const pull = await card(tx, w, 'backlog')
      expect(await moveCard(tx, O(w), w.slug, pull, { to: 'refining' })).toEqual({ ok: false, reason: 'refining-full', limit: 3, count: 5 })
      // Back under the limit: 5 held, move three away.
      const held = await tx.select().from(schema.cards).where(eq(schema.cards.stageId, await stageId(tx, w, 'refining')))
      expect(held).toHaveLength(5)
      await moveCard(tx, O(w), w.slug, fromDev, { to: 'backlog' })
      await moveCard(tx, O(w), w.slug, fromAwaiting, { to: 'backlog' })
      expect(await moveCard(tx, O(w), w.slug, pull, { to: 'refining' })).toEqual({ ok: false, reason: 'refining-full', limit: 3, count: 3 })
      await moveCard(tx, O(w), w.slug, held.find((h) => h.number !== fromDev && h.number !== fromAwaiting)!.number, { to: 'backlog' })
      expect(await moveCard(tx, O(w), w.slug, pull, { to: 'refining' })).toMatchObject({ ok: true, value: { changed: true } })
    })
  })

  it('send-back and a returning edit are not subject to the limit either', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (let i = 0; i < 3; i++) await card(tx, w, 'refining')
      const a = await card(tx, w, 'awaiting-approval')
      expect(await sendBackCard(tx, O(w), w.slug, a, 2, { reason: 'more' })).toMatchObject({ ok: true, value: { changed: true } })
      const r = await card(tx, w, 'ready')
      expect(await editCard(tx, O(w), w.slug, r, 2, { ...COMPLETE, title: 'New', confirmReturn: 'on' })).toMatchObject({
        ok: true,
        value: { changed: true, returned: true },
      })
      expect(await where(tx, w, r)).toBe('refining')
    })
  })
})

describe('moveCard: the checklist before approval', () => {
  it('refuses with the keys of the missing items, in checklist order', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const made = await createCard(tx, O(w), w.slug, { title: 'Bare', type: 'chore' })
      const n = made.ok ? made.value.number : 0
      await put(tx, w, n, 'refining')
      const before = await snapshot(tx, w, n)
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'awaiting-approval' })).toEqual({
        ok: false,
        reason: 'not-ready',
        missing: ['problem', 'criteria', 'technical-approach', 'test-plan', 'qa-plan', 'release-notes', 'priority'],
      })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })

  it('each missing item blocks on its own', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const cases: [Record<string, unknown>, string][] = [
        [{ problem: '' }, 'problem'],
        [{ technicalApproach: '' }, 'technical-approach'],
        [{ testPlan: '' }, 'test-plan'],
        [{ qaPlan: '' }, 'qa-plan'],
        [{ releaseNotes: '' }, 'release-notes'],
        [{ priority: '' }, 'priority'],
        [{ touchesUi: 'on' }, 'design-notes'],
      ]
      for (const [over, key] of cases) {
        const n = await card(tx, w, 'refining', over)
        expect(await moveCard(tx, O(w), w.slug, n, { to: 'awaiting-approval' }), key).toEqual({ ok: false, reason: 'not-ready', missing: [key] })
      }
      const noCriteria = await createCard(tx, O(w), w.slug, COMPLETE)
      const nc = noCriteria.ok ? noCriteria.value.number : 0
      await put(tx, w, nc, 'refining')
      expect(await moveCard(tx, O(w), w.slug, nc, { to: 'awaiting-approval' })).toEqual({ ok: false, reason: 'not-ready', missing: ['criteria'] })
      const ui = await card(tx, w, 'refining', { touchesUi: 'on', designNotes: 'sketch' })
      expect(await moveCard(tx, O(w), w.slug, ui, { to: 'awaiting-approval' })).toMatchObject({ ok: true, value: { changed: true } })
    })
  })

  it('moves a complete card, with a note, and the approval columns stay empty', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'refining')
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'awaiting-approval', note: 'please look' })).toMatchObject({ ok: true, value: { version: 3 } })
      expect(await workflowHistory(tx, w, n)).toEqual([
        { kind: 'move', from: 'refining', to: 'awaiting-approval', note: 'please look', cardVersion: 3 },
      ])
      expect(approvalOf(await row(tx, w, n))).toEqual(NO_APPROVAL)
    })
  })
})

describe('moveCard: the approval columns', () => {
  it('are kept between approved stages and cleared exactly when the card goes to Refining or Backlog', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'ready')
      const approved = approvalOf(await row(tx, w, n))
      expect(approved[0]).toBe(w.owner)
      for (const to of ['in-development', 'in-review', 'qa-on-pre', 'done', 'ready']) {
        await moveCard(tx, O(w), w.slug, n, { to })
        expect(approvalOf(await row(tx, w, n)), to).toEqual(approved)
      }
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'refining' })).toMatchObject({ ok: true })
      expect(approvalOf(await row(tx, w, n))).toEqual(NO_APPROVAL)

      const m = await card(tx, w, 'in-review')
      expect(await moveCard(tx, O(w), w.slug, m, { to: 'backlog' })).toMatchObject({ ok: true })
      expect(approvalOf(await row(tx, w, m))).toEqual(NO_APPROVAL)
    })
  })

  it('a card that goes from Refining or Awaiting approval to Backlog was never approved and stays so', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      await moveCard(tx, O(w), w.slug, n, { to: 'backlog' })
      expect(approvalOf(await row(tx, w, n))).toEqual(NO_APPROVAL)
    })
  })
})

// ---------------------------------------------------------------------------------------------

describe('approval', () => {
  it('approves: end of Ready, the three columns, approved_version is the base, one bump, history and audit', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const other = await card(tx, w, 'ready')
      const n = await card(tx, w, 'awaiting-approval')
      const base = (await row(tx, w, n)).version
      expect(await approveCard(tx, O(w), w.slug, n, base)).toEqual({ ok: true, value: { number: n, version: base + 1, changed: true, entry: expect.any(Number) } })
      const c = await row(tx, w, n)
      expect(await where(tx, w, n)).toBe('ready')
      expect(c.position).toBe((await row(tx, w, other)).position + 1)
      expect(c.approvedByUserId).toBe(w.owner)
      expect(c.approvedAt).toBeInstanceOf(Date)
      expect(c.approvedVersion).toBe(base)
      expect(c.version).toBe(base + 1)
      expect(await workflowHistory(tx, w, n)).toEqual([{ kind: 'approve', from: 'awaiting-approval', to: 'ready', note: null, cardVersion: base + 1 }])
      const rows = await audits(tx, w, 'card.approve')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ targetType: 'card', targetId: c.id, details: { number: n, version: base + 1, approvedVersion: base } })
    })
  })

  it('refuses a card that is not awaiting approval with not-allowed, carrying where it is', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (const key of ['backlog', 'refining', 'ready', 'done']) {
        const n = await card(tx, w, key)
        const before = await snapshot(tx, w, n)
        expect(await approveCard(tx, O(w), w.slug, n, 2), key).toEqual({
          ok: false,
          reason: 'not-allowed',
          from: key,
          to: 'ready',
          fromName: STAGE_NAMES[key],
          toName: 'Ready',
          action: 'approve',
        })
        expect(await snapshot(tx, w, n)).toEqual(before)
      }
    })
  })

  it('refuses a stale base version, carrying the current one', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      const before = await snapshot(tx, w, n)
      expect(await approveCard(tx, O(w), w.slug, n, 1)).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
      expect(await approveCard(tx, O(w), w.slug, n, 3)).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
      expect(await approveCard(tx, O(w), w.slug, n, 'x')).toEqual({
        ok: false,
        reason: 'invalid',
        fields: { baseVersion: 'The version is missing or not valid' },
      })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })

  it('an approval based on a version that an edit has since changed is stale', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      expect(await editCard(tx, O(w), w.slug, n, 2, { ...COMPLETE, title: 'Retitled' })).toMatchObject({ ok: true, value: { returned: false, version: 3 } })
      expect(await where(tx, w, n)).toBe('awaiting-approval')
      expect(await approveCard(tx, O(w), w.slug, n, 2)).toEqual({ ok: false, reason: 'stale', currentVersion: 3 })
      expect(await approveCard(tx, O(w), w.slug, n, 3)).toMatchObject({ ok: true, value: { version: 4 } })
      expect((await row(tx, w, n)).approvedVersion).toBe(3)
    })
  })

  it('refuses when the checklist is no longer complete, with the missing keys', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      await tx.update(schema.cards).set({ qaPlan: '', priority: null }).where(eq(schema.cards.id, (await row(tx, w, n)).id))
      const before = await snapshot(tx, w, n)
      expect(await approveCard(tx, O(w), w.slug, n, 2)).toEqual({ ok: false, reason: 'not-ready', missing: ['qa-plan', 'priority'] })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })

  it('is no-stage when the project has no usable Ready stage', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      await archiveStage(tx, w, 'ready')
      expect(await approveCard(tx, O(w), w.slug, n, 2)).toEqual({ ok: false, reason: 'no-stage' })
      expect(await where(tx, w, n)).toBe('awaiting-approval')
    })
  })

  it('sends back: end of Refining, the reason is the history note, no reason in the audit, approval untouched', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const other = await card(tx, w, 'refining')
      const n = await card(tx, w, 'awaiting-approval')
      expect(await sendBackCard(tx, O(w), w.slug, n, 2, { reason: ' Needs a\r\nplan ' })).toEqual({
        ok: true,
        value: { number: n, version: 3, changed: true, entry: expect.any(Number) },
      })
      expect(await where(tx, w, n)).toBe('refining')
      expect((await row(tx, w, n)).position).toBe((await row(tx, w, other)).position + 1)
      expect(approvalOf(await row(tx, w, n))).toEqual(NO_APPROVAL)
      expect(await workflowHistory(tx, w, n)).toEqual([
        { kind: 'send_back', from: 'awaiting-approval', to: 'refining', note: 'Needs a\nplan', cardVersion: 3 },
      ])
      const rows = await audits(tx, w, 'card.send_back')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.details).toEqual({ number: n, version: 3, entry: 3 }) // the handoff entry's number (the criterion's event is 2)
    })
  })

  it('send-back needs a reason of 1 to 2000 characters, the right, a current version and the right stage', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      expect(await sendBackCard(tx, O(w), w.slug, n, 2, {})).toEqual({ ok: false, reason: 'invalid', fields: { reason: 'Enter a reason' } })
      expect(await sendBackCard(tx, O(w), w.slug, n, 2, { reason: '  ' })).toEqual({ ok: false, reason: 'invalid', fields: { reason: 'Enter a reason' } })
      expect(await sendBackCard(tx, O(w), w.slug, n, 2, { reason: 'x'.repeat(2001) })).toMatchObject({ ok: false, reason: 'invalid' })
      expect(await sendBackCard(tx, O(w), w.slug, n, 1, { reason: 'r' })).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
      const r = await card(tx, w, 'refining')
      expect(await sendBackCard(tx, O(w), w.slug, r, 2, { reason: 'r' })).toEqual({
        ok: false,
        reason: 'not-allowed',
        from: 'refining',
        to: 'refining',
        fromName: 'Refining',
        toName: 'Refining',
        action: 'send_back',
      })
      expect(await where(tx, w, n)).toBe('awaiting-approval')
      expect(await sendBackCard(tx, O(w), w.slug, n, 2, { reason: 'x'.repeat(2000) })).toMatchObject({ ok: true })
    })
  })

  it('send-back may leave a card that is incomplete (no checklist check) and is no-stage without Refining', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      await tx.update(schema.cards).set({ problem: '' }).where(eq(schema.cards.id, (await row(tx, w, n)).id))
      await archiveStage(tx, w, 'refining')
      expect(await sendBackCard(tx, O(w), w.slug, n, 2, { reason: 'r' })).toEqual({ ok: false, reason: 'no-stage' })
    })
  })
})

describe('the approver right', () => {
  const remove = (tx: Tx, w: World, userId: string) =>
    tx.execute(dsql`
      delete from public.project_member_roles mr using public.project_members m, public.project_roles r
      where mr.member_id = m.id and m.user_id = ${userId} and m.project_id = ${w.id} and mr.role_id = r.id and r.key = 'approver'`)

  async function tryBoth(tx: Tx, w: World, expected: string) {
    const n = await card(tx, w, 'awaiting-approval')
    const before = await snapshot(tx, w, n)
    const approve = await approveCard(tx, O(w), w.slug, n, 2)
    const back = await sendBackCard(tx, O(w), w.slug, n, 2, { reason: 'r' })
    expect(approve).toEqual({ ok: false, reason: expected })
    expect(back).toEqual({ ok: false, reason: expected })
    expect(await snapshot(tx, w, n)).toEqual(before)
  }

  it('is held by the owner with the role, who may approve and send back', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect(await listBoard(tx, O(w), w.slug)).toMatchObject({ ok: true, canManage: true, canApprove: true })
      const n = await card(tx, w, 'awaiting-approval')
      expect(await approveCard(tx, O(w), w.slug, n, 2)).toMatchObject({ ok: true })
    })
  })

  it('is not held by the owner without the role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await remove(tx, w, w.owner)
      expect(await listBoard(tx, O(w), w.slug)).toMatchObject({ ok: true, canManage: true, canApprove: false })
      await tryBoth(tx, w, 'not-approver')
    })
  })

  it('is not held when the role is archived', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.execute(dsql`update public.project_roles set archived_at = now() where project_id = ${w.id} and key = 'approver'`)
      expect(await listBoard(tx, O(w), w.slug)).toMatchObject({ ok: true, canManage: true, canApprove: false })
      await tryBoth(tx, w, 'not-approver')
    })
  })

  it('is not held by a member with the role who is not the owner: they cannot write at all', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx.execute(dsql`
        insert into public.project_member_roles (member_id, role_id, project_id)
        select m.id, r.id, ${w.id}::uuid from public.project_members m, public.project_roles r
        where m.project_id = ${w.id} and m.user_id = ${w.member} and r.project_id = ${w.id} and r.key = 'approver'`)
      expect(await enabledApprovers(tx, w.id)).toContain(w.member)
      const n = await card(tx, w, 'awaiting-approval')
      expect(await approveCard(tx, { id: w.member }, w.slug, n, 2)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await sendBackCard(tx, { id: w.member }, w.slug, n, 2, { reason: 'r' })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await listBoard(tx, { id: w.member }, w.slug)).toMatchObject({ ok: true, canManage: false, canApprove: false })
      expect(await where(tx, w, n)).toBe('awaiting-approval')
    })
  })

  it('a disabled owner cannot see the project at all', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.owner}`)
      expect(await approveCard(tx, O(w), w.slug, n, 2)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('answers the same as the members code (enabledApprovers) in every situation', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const agrees = async () => {
        const fromMembers = (await enabledApprovers(tx, w.id)).includes(w.owner)
        const read = await listBoard(tx, O(w), w.slug)
        const fromCards = read.ok ? read.canApprove : false
        // The function that combines both rules.
        expect(canApproveCards({ isOwner: true, isApprover: fromMembers, kind: 'human' })).toBe(fromMembers)
        expect(canApproveCards({ isOwner: false, isApprover: true, kind: 'human' })).toBe(false)
        return [fromMembers, fromCards]
      }
      expect(await agrees()).toEqual([true, true])
      await tx.execute(dsql`update public.project_roles set archived_at = now() where project_id = ${w.id} and key = 'approver'`)
      expect(await agrees()).toEqual([false, false])
      await tx.execute(dsql`update public.project_roles set archived_at = null where project_id = ${w.id} and key = 'approver'`)
      expect(await agrees()).toEqual([true, true])
      await remove(tx, w, w.owner)
      expect(await agrees()).toEqual([false, false])
    })
  })

  it('canApprove is on getCard too', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'backlog')
      expect(await getCard(tx, O(w), w.slug, n)).toMatchObject({ ok: true, canManage: true, canApprove: true })
      expect(await getCard(tx, { id: w.member }, w.slug, n)).toMatchObject({ ok: true, canManage: false, canApprove: false })
      await remove(tx, w, w.owner)
      expect(await getCard(tx, O(w), w.slug, n)).toMatchObject({ ok: true, canManage: true, canApprove: false })
    })
  })

  it('refuses for the right before the version: not-approver beats stale', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await remove(tx, w, w.owner)
      const n = await card(tx, w, 'awaiting-approval')
      expect(await approveCard(tx, O(w), w.slug, n, 1)).toEqual({ ok: false, reason: 'not-approver' })
    })
  })
})

// ---------------------------------------------------------------------------------------------

describe('send-back: the stage check and the approval columns', () => {
  it('refuses a send-back from every stage other than awaiting-approval, with exact results, writing nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (const key of STAGE_KEYS) {
        if (key === 'awaiting-approval') continue
        const n = await card(tx, w, key)
        const before = await snapshot(tx, w, n)
        expect(await sendBackCard(tx, O(w), w.slug, n, before.c.version, { reason: 'r' }), key).toEqual({
          ok: false,
          reason: 'not-allowed',
          from: key,
          to: 'refining',
          fromName: STAGE_NAMES[key],
          toName: 'Refining',
          action: 'send_back',
        })
        expect(await snapshot(tx, w, n)).toEqual(before)
        expect(await where(tx, w, n)).toBe(key)
      }
    })
  })

  it('clears the approval columns when it moves the card, as protection', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      const c = await row(tx, w, n)
      await tx
        .update(schema.cards)
        .set({ approvedByUserId: w.owner, approvedAt: new Date(), approvedVersion: c.version })
        .where(eq(schema.cards.id, c.id))
      expect(approvalOf(await row(tx, w, n))[0]).toBe(w.owner)
      expect(await sendBackCard(tx, O(w), w.slug, n, c.version, { reason: 'r' })).toMatchObject({ ok: true })
      expect(await where(tx, w, n)).toBe('refining')
      expect(approvalOf(await row(tx, w, n))).toEqual(NO_APPROVAL)
    })
  })
})

describe('only a person approves', () => {
  it('canApproveCards is false for an agent, even one that writes and holds the role', () => {
    expect(canApproveCards({ isOwner: true, isApprover: true, kind: 'agent' })).toBe(false)
    expect(canApproveCards({ isOwner: true, isApprover: true, kind: 'human' })).toBe(true)
    expect(canApproveCards({ isOwner: true, isApprover: false, kind: 'human' })).toBe(false)
    expect(canApproveCards({ isOwner: false, isApprover: true, kind: 'human' })).toBe(false)
  })

  it('an agent holding the Approver role writes but cannot approve or send back, and reads say so', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const [agent] = await tx
        .insert(schema.users)
        .values({ kind: 'agent', agentKind: 'grok', displayName: 'Bot', handle: `bot${uniq()}` })
        .returning({ id: schema.users.id })
      await tx.insert(schema.projectMembers).values({ projectId: w.id, userId: agent!.id })
      await tx.execute(dsql`
        insert into public.project_member_roles (member_id, role_id, project_id)
        select m.id, r.id, ${w.id}::uuid from public.project_members m, public.project_roles r
        where m.project_id = ${w.id} and m.user_id = ${agent!.id} and r.project_id = ${w.id} and r.key = 'approver'`)
      // The members code still counts the agent as an Approver of the project.
      expect(await enabledApprovers(tx, w.id)).toContain(agent!.id)
      const n = await card(tx, w, 'awaiting-approval')
      const before = await snapshot(tx, w, n)
      expect(await approveCard(tx, { id: agent!.id }, w.slug, n, 2)).toEqual({ ok: false, reason: 'not-approver' })
      expect(await sendBackCard(tx, { id: agent!.id }, w.slug, n, 2, { reason: 'r' })).toEqual({ ok: false, reason: 'not-approver' })
      expect(await listBoard(tx, { id: agent!.id }, w.slug)).toMatchObject({ ok: true, canManage: true, canApprove: false })
      expect(await getCard(tx, { id: agent!.id }, w.slug, n)).toMatchObject({ ok: true, canManage: true, canApprove: false })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })
})

describe('the approver lookup', () => {
  it('runs (once, after the lock) only for approve and send back, not for the other writes', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'awaiting-approval')
      const lookups = async (fn: () => Promise<unknown>) => {
        queries.length = 0
        await fn()
        // The approver lookup reads the role holders; so does `notify` (task A8a), which also reads the role's position: not counted.
        return queries.filter((q) => q.includes('"project_member_roles"') && !q.includes('"project_roles"."position"')).length
      }
      expect(await lookups(() => editCard(tx, O(w), w.slug, n, 2, { ...COMPLETE, title: 'Other' }))).toBe(0)
      expect(await lookups(() => setCardLinks(tx, O(w), w.slug, n, 3, { branch: 'b' }))).toBe(0)
      expect(await lookups(() => blockCard(tx, O(w), w.slug, n, { reason: 'r' }))).toBe(0)
      expect(await lookups(() => moveCard(tx, O(w), w.slug, n, { to: 'refining' }))).toBe(0)
      expect(await lookups(() => createCard(tx, O(w), w.slug, { title: 'x', type: 'bug' }))).toBe(0)
      const m = await card(tx, w, 'awaiting-approval')
      expect(await lookups(() => approveCard(tx, O(w), w.slug, m, 2))).toBe(1)
      const k = await card(tx, w, 'awaiting-approval')
      expect(await lookups(() => sendBackCard(tx, O(w), w.slug, k, 2, { reason: 'r' }))).toBe(1)
    })
  })
})

describe('the freeze rule', () => {
  type Write = {
    name: string
    /** Runs the write on a card with one criterion (AC1) at its current version. */
    run: (tx: Tx, w: World, n: number, base: number, confirm: boolean) => Promise<{ ok: boolean; value?: { returned?: boolean; version: number; changed: boolean }; reason?: string }>
    /** Whether the checklist is still complete after the change. */
    stays: boolean
  }
  const cf = (confirm: boolean) => (confirm ? { confirmReturn: 'on' } : {})
  const writes: Write[] = [
    { name: 'editCard (title)', stays: true, run: (tx, w, n, b, c) => editCard(tx, O(w), w.slug, n, b, { ...COMPLETE, title: 'Other', ...cf(c) }) },
    { name: 'editCard (empties the problem)', stays: false, run: (tx, w, n, b, c) => editCard(tx, O(w), w.slug, n, b, { ...COMPLETE, problem: '', ...cf(c) }) },
    { name: 'addCriterion', stays: true, run: (tx, w, n, b, c) => addCriterion(tx, O(w), w.slug, n, b, { text: 'AC two', ...cf(c) }) },
    { name: 'editCriterion', stays: true, run: (tx, w, n, b, c) => editCriterion(tx, O(w), w.slug, n, b, 1, { text: 'AC changed', ...cf(c) }) },
    { name: 'removeCriterion (the only one)', stays: false, run: (tx, w, n, b, c) => removeCriterion(tx, O(w), w.slug, n, b, 1, cf(c)) },
  ]

  for (const wr of writes) {
    describe(wr.name, () => {
      for (const stage of ['ready', 'in-development', 'in-review', 'qa-on-pre', 'done']) {
        it(`in ${stage} without confirmation: needs-confirmation and nothing is written`, async () => {
          await inRollback(async (tx) => {
            const w = await world(tx)
            const n = await card(tx, w, stage)
            const before = await snapshot(tx, w, n)
            expect(await wr.run(tx, w, n, before.c.version, false)).toEqual({ ok: false, reason: 'needs-confirmation' })
            expect(await snapshot(tx, w, n)).toEqual(before)
          })
        })
      }

      it('in an approved stage with confirmation: writes and returns the card as ONE change', async () => {
        await inRollback(async (tx) => {
          const w = await world(tx)
          const other = await card(tx, w, 'refining')
          const n = await card(tx, w, 'in-review')
          const before = await row(tx, w, n)
          const seen = new Set((await audits(tx, w)).map((a) => a.id))
          const r = await wr.run(tx, w, n, before.version, true)
          expect(r).toMatchObject({ ok: true, value: { changed: true, returned: true, version: before.version + 1 } })
          const after = await row(tx, w, n)
          expect(after.version).toBe(before.version + 1)
          expect(await where(tx, w, n)).toBe('refining')
          expect(after.position).toBe((await row(tx, w, other)).position + 1)
          expect(approvalOf(after)).toEqual(NO_APPROVAL)
          expect(await workflowHistory(tx, w, n)).toEqual([
            { kind: 'edit_return', from: 'in-review', to: 'refining', note: null, cardVersion: before.version + 1 },
          ])
          const all = (await audits(tx, w)).filter((a) => !seen.has(a.id))
          expect(all).toHaveLength(1)
          expect(all[0]!.details).toMatchObject({ number: n, returned: true, from: 'in-review', version: before.version + 1 })
        })
      })

      it('a no-op in an approved stage needs no confirmation and writes nothing', async () => {
        if (wr.name.startsWith('addCriterion') || wr.name.startsWith('removeCriterion')) return // these always change something
        await inRollback(async (tx) => {
          const w = await world(tx)
          const n = await card(tx, w, 'done')
          const before = await snapshot(tx, w, n)
          const same =
            wr.name === 'editCriterion'
              ? await editCriterion(tx, O(w), w.slug, n, before.c.version, 1, { text: 'AC one' })
              : await editCard(tx, O(w), w.slug, n, before.c.version, COMPLETE)
          expect(same).toMatchObject({ ok: true, value: { changed: false, returned: false, version: before.c.version } })
          expect(await snapshot(tx, w, n)).toEqual(before)
        })
      })

      it(`in awaiting-approval: written without confirmation; ${wr.stays ? 'stays while complete' : 'returns when incomplete'}`, async () => {
        await inRollback(async (tx) => {
          const w = await world(tx)
          const n = await card(tx, w, 'awaiting-approval')
          const seen = new Set((await audits(tx, w)).map((a) => a.id))
          const r = await wr.run(tx, w, n, 2, false)
          expect(r).toMatchObject({ ok: true, value: { changed: true, returned: !wr.stays, version: 3 } })
          expect(await where(tx, w, n)).toBe(wr.stays ? 'awaiting-approval' : 'refining')
          expect((await row(tx, w, n)).version).toBe(3)
          expect(await workflowHistory(tx, w, n)).toEqual(
            wr.stays ? [] : [{ kind: 'edit_return', from: 'awaiting-approval', to: 'refining', note: null, cardVersion: 3 }],
          )
          const written = (await audits(tx, w)).filter((a) => !seen.has(a.id))
          expect(written).toHaveLength(1)
          const last = written[0]!
          if (wr.stays) expect(last.details).not.toHaveProperty('returned')
          else expect(last.details).toMatchObject({ returned: true, from: 'awaiting-approval' })
        })
      })

      it('in refining and backlog: no confirmation, never moves', async () => {
        await inRollback(async (tx) => {
          const w = await world(tx)
          for (const stage of ['backlog', 'refining']) {
            const n = await card(tx, w, stage)
            const base = (await row(tx, w, n)).version
            expect(await wr.run(tx, w, n, base, false)).toMatchObject({ ok: true, value: { changed: true, returned: false, version: base + 1 } })
            expect(await where(tx, w, n)).toBe(stage)
          }
        })
      })

      it('needing to return but with no usable Refining stage is no-stage and writes nothing', async () => {
        await inRollback(async (tx) => {
          const w = await world(tx)
          const ready = await card(tx, w, 'ready')
          const awaiting = await card(tx, w, 'awaiting-approval')
          await archiveStage(tx, w, 'refining')
          const b1 = await snapshot(tx, w, ready)
          expect(await wr.run(tx, w, ready, b1.c.version, true)).toEqual({ ok: false, reason: 'no-stage' })
          expect(await snapshot(tx, w, ready)).toEqual(b1)
          if (!wr.stays) {
            const b2 = await snapshot(tx, w, awaiting)
            expect(await wr.run(tx, w, awaiting, 2, false)).toEqual({ ok: false, reason: 'no-stage' })
            expect(await snapshot(tx, w, awaiting)).toEqual(b2)
          } else {
            // No return needed: it works without a Refining stage.
            expect(await wr.run(tx, w, awaiting, 2, false)).toMatchObject({ ok: true, value: { returned: false } })
          }
        })
      })
    })
  }

  it('removeCriterion in awaiting-approval stays when another criterion remains', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'refining')
      await addCriterion(tx, O(w), w.slug, n, 2, { text: 'two' })
      await put(tx, w, n, 'awaiting-approval')
      expect(await removeCriterion(tx, O(w), w.slug, n, 3, 1)).toMatchObject({ ok: true, value: { returned: false, version: 4 } })
      expect(await where(tx, w, n)).toBe('awaiting-approval')
    })
  })

  it('a bad confirmReturn is invalid', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'ready')
      expect(await editCard(tx, O(w), w.slug, n, 2, { ...COMPLETE, confirmReturn: 'maybe' })).toEqual({
        ok: false,
        reason: 'invalid',
        fields: { confirmReturn: 'Choose yes or no' },
      })
    })
  })

  it('a stale edit is stale before it is asked to confirm', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'ready')
      expect(await editCard(tx, O(w), w.slug, n, 1, { ...COMPLETE, title: 'x' })).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
    })
  })

  it('a criterion that does not exist is not-found, not needs-confirmation', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'ready')
      expect(await removeCriterion(tx, O(w), w.slug, n, 2, 9)).toEqual({ ok: false, reason: 'not-found' })
      expect(await editCriterion(tx, O(w), w.slug, n, 2, 9, { text: 'x' })).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('links, block, unblock and archive do not trigger it, in an approved stage or awaiting approval', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (const stage of ['ready', 'done', 'awaiting-approval']) {
        const n = await card(tx, w, stage)
        const approval = approvalOf(await row(tx, w, n))
        let v = (await row(tx, w, n)).version
        expect(await setCardLinks(tx, O(w), w.slug, n, v, { branch: 'feature/x' })).toMatchObject({ ok: true, value: { changed: true, version: ++v } })
        expect(await blockCard(tx, O(w), w.slug, n, { reason: 'wait' })).toMatchObject({ ok: true, value: { changed: true, version: ++v } })
        expect(await unblockCard(tx, O(w), w.slug, n)).toMatchObject({ ok: true, value: { changed: true, version: ++v } })
        expect(await where(tx, w, n)).toBe(stage)
        expect(approvalOf(await row(tx, w, n))).toEqual(approval)
        expect(await archiveCard(tx, O(w), w.slug, n)).toMatchObject({ ok: true, value: { changed: true, version: ++v } })
        expect(await where(tx, w, n)).toBe(stage)
        expect(approvalOf(await row(tx, w, n))).toEqual(approval)
        expect(await workflowHistory(tx, w, n)).toEqual([])
      }
    })
  })

  it('a card that returned can be pulled and approved again from scratch', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'ready')
      await editCard(tx, O(w), w.slug, n, 2, { ...COMPLETE, title: 'Changed', confirmReturn: 'on' })
      expect(await moveCard(tx, O(w), w.slug, n, { to: 'awaiting-approval' })).toMatchObject({ ok: true, value: { version: 4 } })
      expect(await approveCard(tx, O(w), w.slug, n, 4)).toMatchObject({ ok: true, value: { version: 5 } })
      expect((await row(tx, w, n)).approvedVersion).toBe(4)
      expect((await history(tx, w, n)).map((h) => h.kind)).toEqual(['create', 'edit_return', 'move', 'approve'])
    })
  })
})

// ---------------------------------------------------------------------------------------------

describe('unarchiveCard', () => {
  it('puts the card back at the end of its stage, clears archived_at, bumps once and audits', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'in-development')
      await archiveCard(tx, O(w), w.slug, n)
      const other = await card(tx, w, 'in-development')
      const before = await row(tx, w, n)
      expect(await unarchiveCard(tx, O(w), w.slug, n)).toEqual({ ok: true, value: { number: n, version: before.version + 1, changed: true, entry: expect.any(Number) } })
      const after = await row(tx, w, n)
      expect(after.archivedAt).toBeNull()
      expect(after.position).toBe((await row(tx, w, other)).position + 1)
      expect(await where(tx, w, n)).toBe('in-development')
      expect(approvalOf(after)).toEqual(approvalOf(before))
      const rows = await audits(tx, w, 'card.unarchive')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.details).toEqual({ number: n, version: before.version + 1, entry: expect.any(Number) })
      expect(await workflowHistory(tx, w, n)).toEqual([])
    })
  })

  it('is changed:false for a card that is not archived, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'backlog')
      const before = await snapshot(tx, w, n)
      expect(await unarchiveCard(tx, O(w), w.slug, n)).toEqual({ ok: true, value: { number: n, version: before.c.version, changed: false } })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })

  it('is no-stage when its stage is archived, writing nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'qa-on-pre')
      await archiveCard(tx, O(w), w.slug, n)
      await archiveStage(tx, w, 'qa-on-pre')
      const before = await snapshot(tx, w, n)
      expect(await unarchiveCard(tx, O(w), w.slug, n)).toEqual({ ok: false, reason: 'no-stage' })
      expect(await snapshot(tx, w, n)).toEqual(before)
    })
  })

  it('is not subject to the Refining limit', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await card(tx, w, 'refining')
      await archiveCard(tx, O(w), w.slug, n)
      for (let i = 0; i < 3; i++) await card(tx, w, 'refining')
      expect(await unarchiveCard(tx, O(w), w.slug, n)).toMatchObject({ ok: true, value: { changed: true } })
      const held = await tx.select().from(schema.cards).where(and(eq(schema.cards.stageId, await stageId(tx, w, 'refining')), dsql`archived_at is null`))
      expect(held).toHaveLength(4)
    })
  })

  it('is the only write besides archive that gets past archived, and needs the right access', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const outsider = await person(tx)
      const n = await card(tx, w, 'awaiting-approval')
      await archiveCard(tx, O(w), w.slug, n)
      expect(await approveCard(tx, O(w), w.slug, n, 3)).toEqual({ ok: false, reason: 'archived' })
      expect(await sendBackCard(tx, O(w), w.slug, n, 3, { reason: 'r' })).toEqual({ ok: false, reason: 'archived' })
      expect(await unarchiveCard(tx, { id: w.member }, w.slug, n)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await unarchiveCard(tx, { id: outsider }, w.slug, n)).toEqual({ ok: false, reason: 'not-found' })
      expect(await unarchiveCard(tx, O(w), w.slug, 99)).toEqual({ ok: false, reason: 'not-found' })
    })
  })
})

describe('reading the checklist', () => {
  it('listBoard says how many items are done and the total, getCard lists the items', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const bare = await createCard(tx, O(w), w.slug, { title: 'Bare', type: 'chore', touchesUi: 'on' })
      const full = await card(tx, w, 'backlog', { touchesUi: 'on', designNotes: 'd' })
      const r = await listBoard(tx, O(w), w.slug)
      if (!r.ok) throw new Error('no board')
      const cards = r.value[0]!.cards
      expect(cards.find((c) => c.number === (bare.ok ? bare.value.number : 0))).toMatchObject({ readyDone: 0, readyTotal: 8 })
      expect(cards.find((c) => c.number === full)).toMatchObject({ readyDone: 8, readyTotal: 8 })
      const g = await getCard(tx, O(w), w.slug, bare.ok ? bare.value.number : 0)
      if (!g.ok) throw new Error('no card')
      expect(g.value.checklist.map((i) => [i.key, i.done])).toEqual([
        ['problem', false],
        ['criteria', false],
        ['technical-approach', false],
        ['test-plan', false],
        ['qa-plan', false],
        ['release-notes', false],
        ['priority', false],
        ['design-notes', false],
      ])
    })
  })
})
