import { and, asc, eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import {
  addCriterion,
  archiveCard,
  blockCard,
  createCard,
  editCard,
  editCriterion,
  getCard,
  listBoard,
  removeCriterion,
  setCardLinks,
  unblockCard,
} from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { sql, uniq } from './helpers'

// The migration's limits, written out here on purpose and not imported from lib/cards/limits.ts: a test
// that read the app's constants would move with them and could not tell the app from the database.
const TITLE_MAX = 200
const LONG_TEXT_MAX = 10000
const CRITERION_TEXT_MAX = 2000
const BLOCK_REASON_MAX = 2000
const BRANCH_MAX = 255
const URL_MAX = 2000

afterAll(async () => {
  await sql.end()
})

// The data functions get a transaction that is rolled back at the end, so their own
// transaction becomes a savepoint and a run leaves nothing behind.
const queries: string[] = []
const db = drizzle(sql, { schema, logger: { logQuery: (q) => void queries.push(q) } })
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

async function person(tx: Tx, opts: { owner?: boolean; disabled?: boolean } = {}): Promise<string> {
  if (opts.owner) await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`})
    returning id`)
  const [row] = await tx
    .insert(schema.users)
    .values({
      kind: 'human',
      authUserId: rows[0]!.id,
      displayName: 'Test person',
      handle: `h${uniq()}`,
      isOwner: opts.owner ?? false,
      disabledAt: opts.disabled ? new Date() : null,
    })
    .returning({ id: schema.users.id })
  return row!.id
}

type World = { owner: string; member: string; outsider: string; disabledMember: string; id: string; slug: string }

/** An owner, a project made by `createProject` (eight stages), a member who is not the owner, a disabled member and an outsider. */
async function world(tx: Tx): Promise<World> {
  const owner = await person(tx, { owner: true })
  const member = await person(tx)
  const disabledMember = await person(tx, { disabled: true })
  const outsider = await person(tx)
  const slug = `p${uniq()}`
  const r = await createProject(tx, { id: owner }, { name: 'Shop', slug, description: '' })
  if (!r.ok) throw new Error(`could not create project: ${r.reason}`)
  await tx.insert(schema.projectMembers).values([
    { projectId: r.value.id, userId: member },
    { projectId: r.value.id, userId: disabledMember },
  ])
  return { owner, member, outsider, disabledMember, id: r.value.id, slug }
}

async function otherProject(tx: Tx, owner: string): Promise<{ id: string; slug: string }> {
  const slug = `p${uniq()}`
  const r = await createProject(tx, { id: owner }, { name: 'Other', slug, description: '' })
  if (!r.ok) throw new Error('could not create project')
  return { id: r.value.id, slug }
}

async function mk(tx: Tx, w: { owner: string; slug: string }, over: Record<string, unknown> = {}) {
  const r = await createCard(tx, { id: w.owner }, w.slug, { title: 'A card', type: 'feature', ...over })
  if (!r.ok) throw new Error(`could not create card: ${JSON.stringify(r)}`)
  return r.value
}

const cardRow = async (tx: Tx, projectId: string, number: number) => {
  const [row] = await tx
    .select()
    .from(schema.cards)
    .where(and(eq(schema.cards.projectId, projectId), eq(schema.cards.number, number)))
  return row!
}

// Only rows written by this test: now() is the start of its transaction, and audit_log is append-only.
const SINCE_START = dsql`${schema.auditLog.createdAt} >= now()`
const auditRows = (tx: Tx, projectId: string, action?: string) =>
  tx
    .select()
    .from(schema.auditLog)
    .where(
      action
        ? and(eq(schema.auditLog.projectId, projectId), eq(schema.auditLog.action, action), SINCE_START)
        : and(eq(schema.auditLog.projectId, projectId), SINCE_START),
    )
    // Rows written in one transaction share created_at: order them by the version in the details.
    .orderBy(asc(schema.auditLog.createdAt), dsql`(${schema.auditLog.details}->>'version')::int nulls first`)
const cardAudit = async (tx: Tx, projectId: string) =>
  (await auditRows(tx, projectId)).filter((r) => r.targetType === 'card').map((r) => r.action)

/** The constraint the database refuses a statement with, or undefined when it accepts it (rolled back either way). */
async function dbRefusal(tx: Tx, query: ReturnType<typeof dsql>): Promise<string | undefined> {
  try {
    await tx.transaction(async (s) => {
      await s.execute(query)
      throw new Rollback()
    })
  } catch (e) {
    if (e instanceof Rollback) return undefined
    const err = e as { cause?: { constraint_name?: string }; constraint_name?: string }
    return err.cause?.constraint_name ?? err.constraint_name ?? 'unknown'
  }
  return undefined
}

describe('createCard', () => {
  it('creates a card in Backlog with number 1, version 1, position 0, a history row and an audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await createCard(tx, { id: w.owner }, w.slug, {
        title: '  Add search ',
        type: 'bug',
        priority: 'high',
        problem: 'a\r\nb',
        touchesUi: 'on',
      })
      expect(r).toEqual({ ok: true, value: { number: 1, version: 1, changed: true, entry: 1 } })
      const c = await cardRow(tx, w.id, 1)
      expect(c).toMatchObject({
        title: 'Add search',
        type: 'bug',
        priority: 'high',
        problem: 'a\nb',
        touchesUi: true,
        securityRelevant: false,
        position: 0,
        version: 1,
        createdByUserId: w.owner,
        archivedAt: null,
        blockedReason: null,
        lastCriterionNumber: 0,
      })
      const [stage] = await tx.select().from(schema.projectStages).where(eq(schema.projectStages.id, c.stageId))
      expect(stage!.key).toBe('backlog')
      const hist = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.cardId, c.id))
      expect(hist).toHaveLength(1)
      expect(hist[0]).toMatchObject({ kind: 'create', fromStageId: null, toStageId: stage!.id, actorUserId: w.owner, cardVersion: 1, projectId: w.id })
      const audit = await auditRows(tx, w.id, 'card.create')
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({
        actorUserId: w.owner,
        targetType: 'card',
        targetId: c.id,
        details: { number: 1, title: 'Add search', type: 'bug', stage: 'backlog' },
      })
    })
  })

  it('gives consecutive numbers per project, independent between projects, and positions after the last card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const o = await otherProject(tx, w.owner)
      const a = [await mk(tx, w), await mk(tx, w), await mk(tx, w)]
      const b = [await mk(tx, { owner: w.owner, slug: o.slug }), await mk(tx, { owner: w.owner, slug: o.slug })]
      expect(a.map((x) => x.number)).toEqual([1, 2, 3])
      expect(b.map((x) => x.number)).toEqual([1, 2])
      const rows = await tx.select().from(schema.cards).where(eq(schema.cards.projectId, w.id))
      expect(rows.sort((x, y) => x.number - y.number).map((x) => x.position)).toEqual([0, 1, 2])
      const [p] = await tx.select().from(schema.projects).where(eq(schema.projects.id, w.id))
      expect(p!.lastCardNumber).toBe(3)
    })
  })

  it('refuses invalid input with field errors, writes nothing and burns no number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await createCard(tx, { id: w.owner }, w.slug, { title: ' ', type: 'epic', problem: 'x'.repeat(LONG_TEXT_MAX + 1) })
      expect(r).toMatchObject({ ok: false, reason: 'invalid' })
      if (r.ok || r.reason !== 'invalid') throw new Error('unreachable')
      expect(Object.keys(r.fields).sort()).toEqual(['problem', 'title', 'type'])
      const [p] = await tx.select().from(schema.projects).where(eq(schema.projects.id, w.id))
      expect(p!.lastCardNumber).toBe(0)
      expect(await cardAudit(tx, w.id)).toEqual([])
    })
  })

  it('answers no-stage for a project without stages and for one whose Backlog is archived, and burns no number', async () => {
    await inRollback(async (tx) => {
      const owner = await person(tx, { owner: true })
      const [bare] = await tx.insert(schema.projects).values({ slug: `p${uniq()}`, name: 'Bare' }).returning()
      await tx.insert(schema.projectMembers).values({ projectId: bare!.id, userId: owner })
      expect(await createCard(tx, { id: owner }, bare!.slug, { title: 'x', type: 'bug' })).toEqual({ ok: false, reason: 'no-stage' })
      const [b] = await tx.select().from(schema.projects).where(eq(schema.projects.id, bare!.id))
      expect(b!.lastCardNumber).toBe(0)

      const w = await world(tx)
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'backlog'`)
      expect(await createCard(tx, { id: w.owner }, w.slug, { title: 'x', type: 'bug' })).toEqual({ ok: false, reason: 'no-stage' })
      const [p] = await tx.select().from(schema.projects).where(eq(schema.projects.id, w.id))
      expect(p!.lastCardNumber).toBe(0)
      expect(await cardAudit(tx, w.id)).toEqual([])
    })
  })
})

describe('who may write', () => {
  type Call = (tx: Tx, actor: string, w: World) => Promise<{ ok: boolean; reason?: string }>
  const calls: Record<string, Call> = {
    createCard: (tx, a, w) => createCard(tx, { id: a }, w.slug, { title: 'x', type: 'bug' }),
    editCard: (tx, a, w) => editCard(tx, { id: a }, w.slug, 1, 1, { title: 'y', type: 'bug' }),
    setCardLinks: (tx, a, w) => setCardLinks(tx, { id: a }, w.slug, 1, 1, { branch: 'b' }),
    addCriterion: (tx, a, w) => addCriterion(tx, { id: a }, w.slug, 1, 1, { text: 't' }),
    editCriterion: (tx, a, w) => editCriterion(tx, { id: a }, w.slug, 1, 1, 1, { text: 'u' }),
    removeCriterion: (tx, a, w) => removeCriterion(tx, { id: a }, w.slug, 1, 1, 1),
    blockCard: (tx, a, w) => blockCard(tx, { id: a }, w.slug, 1, { reason: 'r' }),
    unblockCard: (tx, a, w) => unblockCard(tx, { id: a }, w.slug, 1),
    archiveCard: (tx, a, w) => archiveCard(tx, { id: a }, w.slug, 1),
  }

  it.each(Object.entries(calls))('%s: a person who is not the owner, and anyone who cannot see the project, are refused, and every refusal writes nothing', async (name, call) => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const before = await cardRow(tx, w.id, 1)
      const auditBefore = (await cardAudit(tx, w.id)).length

      expect(await call(tx, w.member, w)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await call(tx, w.outsider, w)).toEqual({ ok: false, reason: 'not-found' })
      expect(await call(tx, w.disabledMember, w)).toEqual({ ok: false, reason: 'not-found' })
      expect(await call(tx, '00000000-0000-4000-8000-000000000000', w)).toEqual({ ok: false, reason: 'not-found' })
      expect(await call(tx, 'not-a-uuid', w)).toEqual({ ok: false, reason: 'not-found' })
      // A disabled owner is no longer anyone.
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.owner}`)
      expect(await call(tx, w.owner, w)).toEqual({ ok: false, reason: 'not-found' })
      await tx.execute(dsql`update public.users set disabled_at = null where id = ${w.owner}`)
      // An archived project is gone.
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
      expect(await call(tx, w.owner, w)).toEqual({ ok: false, reason: 'not-found' })

      expect(await cardRow(tx, w.id, 1)).toEqual(before)
      expect((await cardAudit(tx, w.id)).length).toBe(auditBefore)
      expect(name).toBeTruthy()
    })
  })

  it('answers not-found for an unknown project slug and a malformed slug', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r1 = await createCard(tx, { id: w.owner }, 'no-such-project', { title: 'x', type: 'bug' })
      const r2 = await createCard(tx, { id: w.owner }, 'Not A Slug!', { title: 'x', type: 'bug' })
      expect(r1).toEqual({ ok: false, reason: 'not-found' })
      expect(r2).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('validates the input before looking at access, so a member who is not the owner learns nothing from it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const r = await createCard(tx, { id: w.member }, w.slug, { title: '', type: 'bug' })
      expect(r).toMatchObject({ ok: false, reason: 'invalid' })
    })
  })
})

describe('text that is not well formed', () => {
  it('createCard and editCard answer invalid for a lone surrogate and write nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const auditBefore = (await cardAudit(tx, w.id)).length
      const before = await cardRow(tx, w.id, 1)
      for (const lone of ['a\uD800', 'a\uDC00', '\uDC00\uD800']) {
        expect(await createCard(tx, { id: w.owner }, w.slug, { title: lone, type: 'bug' })).toEqual({
          ok: false,
          reason: 'invalid',
          fields: { title: 'Use a title without invalid characters' },
        })
        expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: lone, type: 'bug' })).toEqual({
          ok: false,
          reason: 'invalid',
          fields: { title: 'Use a title without invalid characters' },
        })
        expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'A card', type: 'feature', problem: lone })).toMatchObject({
          reason: 'invalid',
          fields: { problem: 'Remove the invalid characters' },
        })
      }
      expect(await cardRow(tx, w.id, 1)).toEqual(before)
      expect((await cardAudit(tx, w.id)).length).toBe(auditBefore)
      const [p] = await tx.select().from(schema.projects).where(eq(schema.projects.id, w.id))
      expect(p!.lastCardNumber).toBe(1)
      // A valid pair is fine, and saving it again changes nothing.
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'a\uD83D\uDE00', type: 'feature' })).toMatchObject({ value: { version: 2, changed: true } })
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 2, { title: 'a\uD83D\uDE00', type: 'feature' })).toMatchObject({ value: { version: 2, changed: false } })
    })
  })
})

describe('the card number', () => {
  it('comes from projects.last_card_number, which it moves', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await tx.execute(dsql`update public.projects set last_card_number = 10 where id = ${w.id}`)
      expect(await createCard(tx, { id: w.owner }, w.slug, { title: 'x', type: 'bug' })).toMatchObject({ ok: true, value: { number: 11 } })
      const [p] = await tx.select().from(schema.projects).where(eq(schema.projects.id, w.id))
      expect(p!.lastCardNumber).toBe(11)
      expect((await cardRow(tx, w.id, 11)).title).toBe('x')
    })
  })
})

describe('editCard', () => {
  it('replaces the content as a set, bumps the version once and audits the names and the short values', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w, { title: 'Old', type: 'chore', priority: 'low', problem: 'p1' })
      const before = await cardRow(tx, w.id, 1)
      const r = await editCard(tx, { id: w.owner }, w.slug, 1, 1, {
        title: 'New',
        type: 'bug',
        priority: 'none',
        problem: 'a very long secret problem text',
        technicalApproach: 'ta',
        testPlan: 'tp',
        qaPlan: 'qa',
        releaseNotes: 'rn',
        designNotes: 'dn',
        touchesUi: true,
        securityRelevant: true,
      })
      expect(r).toEqual({ ok: true, value: { number: 1, version: 2, changed: true, returned: false, entry: expect.any(Number) } })
      const c = await cardRow(tx, w.id, 1)
      expect(c).toMatchObject({
        title: 'New',
        type: 'bug',
        priority: null,
        problem: 'a very long secret problem text',
        technicalApproach: 'ta',
        testPlan: 'tp',
        qaPlan: 'qa',
        releaseNotes: 'rn',
        designNotes: 'dn',
        touchesUi: true,
        securityRelevant: true,
        version: 2,
        stageId: before.stageId,
        position: before.position,
      })
      const rows = await auditRows(tx, w.id, 'card.edit')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.targetId).toBe(c.id)
      expect(rows[0]!.details).toEqual({
        entry: expect.any(Number),
        number: 1,
        version: 2,
        fields: ['title', 'type', 'priority', 'problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes', 'touchesUi', 'securityRelevant'],
        changes: {
          title: { from: 'Old', to: 'New' },
          type: { from: 'chore', to: 'bug' },
          priority: { from: 'low', to: null },
          touchesUi: { from: false, to: true },
          securityRelevant: { from: false, to: true },
        },
      })
      expect(JSON.stringify(rows[0]!.details)).not.toContain('secret')
      const hist = await tx.select().from(schema.cardStageChanges).where(eq(schema.cardStageChanges.cardId, c.id))
      expect(hist).toHaveLength(1)
    })
  })

  it('audits only the fields that changed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w, { problem: 'same' })
      await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'A card', type: 'feature', problem: 'same', testPlan: 'new plan' })
      const [row] = await auditRows(tx, w.id, 'card.edit')
      expect(row!.details).toEqual({ number: 1, version: 2, fields: ['testPlan'], changes: {}, entry: expect.any(Number) })
    })
  })

  it('saving the same values is changed:false, with no version bump and no audit row', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w, { problem: 'p', priority: 'high' })
      const r = await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'A card', type: 'feature', problem: ' p\r\n', priority: 'high' })
      expect(r).toEqual({ ok: true, value: { number: 1, version: 1, changed: false, returned: false } })
      expect((await cardRow(tx, w.id, 1)).version).toBe(1)
      expect(await auditRows(tx, w.id, 'card.edit')).toHaveLength(0)
    })
  })

  it('is refused as stale from an old version, carrying the current one, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'B', type: 'feature' })
      const r = await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'C', type: 'feature' })
      expect(r).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
      expect((await cardRow(tx, w.id, 1)).title).toBe('B')
      expect(await auditRows(tx, w.id, 'card.edit')).toHaveLength(1)
      // A version from the future is stale too.
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 9, { title: 'C', type: 'feature' })).toMatchObject({ reason: 'stale', currentVersion: 2 })
    })
  })

  it('checks the version before noticing that nothing changed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'B', type: 'feature' })
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'B', type: 'feature' })).toMatchObject({ reason: 'stale' })
    })
  })

  it('answers not-found for an unknown or malformed card number, and invalid for a bad version or input', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const ok = { title: 'B', type: 'feature' }
      expect(await editCard(tx, { id: w.owner }, w.slug, 2, 1, ok)).toEqual({ ok: false, reason: 'not-found' })
      expect(await editCard(tx, { id: w.owner }, w.slug, 'x', 1, ok)).toEqual({ ok: false, reason: 'not-found' })
      expect(await editCard(tx, { id: w.owner }, w.slug, 0, 1, ok)).toEqual({ ok: false, reason: 'not-found' })
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 'x', ok)).toEqual({ ok: false, reason: 'invalid', fields: { baseVersion: 'The version is missing or not valid' } })
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 0, ok)).toMatchObject({ reason: 'invalid' })
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: '', type: 'feature' })).toMatchObject({ reason: 'invalid', fields: { title: 'Enter a title' } })
      // A card of another project is not found through this project's slug.
      const o = await otherProject(tx, w.owner)
      expect(await editCard(tx, { id: w.owner }, o.slug, 1, 1, ok)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('refuses an archived card as archived, before the version check', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await archiveCard(tx, { id: w.owner }, w.slug, 1)
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'B', type: 'feature' })).toEqual({ ok: false, reason: 'archived' })
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 2, { title: 'B', type: 'feature' })).toEqual({ ok: false, reason: 'archived' })
    })
  })
})

describe('setCardLinks', () => {
  it('sets the four links, normalizes them, bumps once and audits the names', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const r = await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, {
        branch: ' feature/x ',
        prUrl: ' https://github.com/a/b/pull/1 ',
        stagingUrl: 'http://staging.test/',
        commitSha: ' ABCDEF1234 ',
      })
      expect(r).toEqual({ ok: true, value: { number: 1, version: 2, changed: true, entry: expect.any(Number) } })
      expect(await cardRow(tx, w.id, 1)).toMatchObject({
        branch: 'feature/x',
        prUrl: 'https://github.com/a/b/pull/1',
        stagingUrl: 'http://staging.test/',
        commitSha: 'abcdef1234',
        version: 2,
      })
      const [row] = await auditRows(tx, w.id, 'card.set_links')
      expect(row!.details).toEqual({ number: 1, version: 2, fields: ['branch', 'prUrl', 'stagingUrl', 'commitSha'], entry: expect.any(Number) })
    })
  })

  it('treats empty as null, clears a link, and saving the same links is changed:false', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, {})).toMatchObject({ value: { version: 1, changed: false } })
      await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, { branch: 'b', commitSha: 'abcdef1' })
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 2, { branch: 'b', commitSha: 'ABCDEF1' })).toMatchObject({ value: { version: 2, changed: false } })
      const r = await setCardLinks(tx, { id: w.owner }, w.slug, 1, 2, { branch: ' ', commitSha: 'abcdef1' })
      expect(r).toMatchObject({ value: { version: 3, changed: true } })
      expect(await cardRow(tx, w.id, 1)).toMatchObject({ branch: null, commitSha: 'abcdef1' })
      const rows = await auditRows(tx, w.id, 'card.set_links')
      expect(rows).toHaveLength(2)
      expect(rows[1]!.details).toMatchObject({ fields: ['branch'] })
    })
  })

  it('refuses bad links, stale versions and archived cards', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, { prUrl: 'ftp://x', commitSha: 'zz' })).toMatchObject({
        reason: 'invalid',
        fields: { prUrl: expect.any(String), commitSha: expect.any(String) },
      })
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 5, { branch: 'b' })).toEqual({ ok: false, reason: 'stale', currentVersion: 1 })
      await archiveCard(tx, { id: w.owner }, w.slug, 1)
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 2, { branch: 'b' })).toEqual({ ok: false, reason: 'archived' })
      expect(await auditRows(tx, w.id, 'card.set_links')).toHaveLength(0)
    })
  })
})

describe('acceptance criteria', () => {
  const owner = (w: World) => ({ id: w.owner })

  it('adds criteria with consecutive numbers and positions, and never reuses a number after a removal', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const a = await addCriterion(tx, owner(w), w.slug, 1, 1, { text: 'first' })
      const b = await addCriterion(tx, owner(w), w.slug, 1, 2, { text: 'second\r\nline' })
      const c = await addCriterion(tx, owner(w), w.slug, 1, 3, { text: 'third' })
      expect([a, b, c]).toEqual([
        { ok: true, value: { number: 1, version: 2, changed: true, returned: false, criterionNumber: 1, entry: expect.any(Number) } },
        { ok: true, value: { number: 1, version: 3, changed: true, returned: false, criterionNumber: 2, entry: expect.any(Number) } },
        { ok: true, value: { number: 1, version: 4, changed: true, returned: false, criterionNumber: 3, entry: expect.any(Number) } },
      ])
      expect(await removeCriterion(tx, owner(w), w.slug, 1, 4, 2)).toMatchObject({ ok: true, value: { version: 5, criterionNumber: 2 } })
      const d = await addCriterion(tx, owner(w), w.slug, 1, 5, { text: 'fourth' })
      expect(d).toMatchObject({ ok: true, value: { criterionNumber: 4, version: 6 } })
      // Removing the highest and adding again still does not reuse its number.
      await removeCriterion(tx, owner(w), w.slug, 1, 6, 4)
      expect(await addCriterion(tx, owner(w), w.slug, 1, 7, { text: 'fifth' })).toMatchObject({ value: { criterionNumber: 5 } })

      const card = await cardRow(tx, w.id, 1)
      expect(card.lastCriterionNumber).toBe(5)
      const rows = await tx.select().from(schema.cardAcceptanceCriteria).where(eq(schema.cardAcceptanceCriteria.cardId, card.id))
      expect(rows.sort((x, y) => x.number - y.number).map((r) => [r.number, r.text, r.position])).toEqual([
        [1, 'first', 0],
        [3, 'third', 2],
        [5, 'fifth', 3],
      ])
      expect((await tx.select().from(schema.cardAcceptanceCriteria)).filter((r) => r.cardId === card.id && r.text === 'second\nline')).toHaveLength(0)
    })
  })

  it('writes one audit row per change and none for refused or unchanged ones', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await addCriterion(tx, owner(w), w.slug, 1, 1, { text: 'one' })
      await editCriterion(tx, owner(w), w.slug, 1, 2, 1, { text: 'one' }) // unchanged
      await editCriterion(tx, owner(w), w.slug, 1, 1, 1, { text: 'stale' }) // stale
      await editCriterion(tx, owner(w), w.slug, 1, 2, 1, { text: 'two secret' })
      await removeCriterion(tx, owner(w), w.slug, 1, 3, 1)
      await removeCriterion(tx, owner(w), w.slug, 1, 4, 1) // unknown now
      const add = await auditRows(tx, w.id, 'card.criterion_add')
      const edit = await auditRows(tx, w.id, 'card.criterion_edit')
      const remove = await auditRows(tx, w.id, 'card.criterion_remove')
      expect(add.map((r) => r.details)).toEqual([{ number: 1, criterion: 1, version: 2, entry: expect.any(Number) }])
      expect(edit.map((r) => r.details)).toEqual([{ number: 1, criterion: 1, version: 3, entry: expect.any(Number) }])
      expect(remove.map((r) => r.details)).toEqual([{ number: 1, criterion: 1, version: 4, entry: expect.any(Number) }])
      expect(edit[0]!.targetType).toBe('card')
    })
  })

  it('edits a criterion; the same text is changed:false; an unknown number is not-found', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await addCriterion(tx, owner(w), w.slug, 1, 1, { text: 'one' })
      expect(await editCriterion(tx, owner(w), w.slug, 1, 2, 1, { text: ' one ' })).toEqual({
        ok: true,
        value: { number: 1, version: 2, changed: false, returned: false, criterionNumber: 1 },
      })
      expect(await editCriterion(tx, owner(w), w.slug, 1, 2, 1, { text: 'uno' })).toMatchObject({ value: { version: 3, changed: true } })
      expect(await editCriterion(tx, owner(w), w.slug, 1, 3, 7, { text: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await editCriterion(tx, owner(w), w.slug, 1, 3, 'x', { text: 'x' })).toEqual({ ok: false, reason: 'not-found' })
      expect(await removeCriterion(tx, owner(w), w.slug, 1, 3, 7)).toEqual({ ok: false, reason: 'not-found' })
      expect(await editCriterion(tx, owner(w), w.slug, 1, 3, 1, { text: ' ' })).toMatchObject({ reason: 'invalid', fields: { text: 'Enter the criterion' } })
      const card = await cardRow(tx, w.id, 1)
      const [row] = await tx.select().from(schema.cardAcceptanceCriteria).where(eq(schema.cardAcceptanceCriteria.cardId, card.id))
      expect(row!.text).toBe('uno')
      expect(card.version).toBe(3)
    })
  })

  it('refuses a stale version, an archived card and a criterion of another card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await mk(tx, w)
      await addCriterion(tx, owner(w), w.slug, 1, 1, { text: 'on card 1' })
      expect(await addCriterion(tx, owner(w), w.slug, 1, 1, { text: 'again' })).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
      expect(await removeCriterion(tx, owner(w), w.slug, 1, 1, 1)).toEqual({ ok: false, reason: 'stale', currentVersion: 2 })
      expect(await removeCriterion(tx, owner(w), w.slug, 2, 1, 1)).toEqual({ ok: false, reason: 'not-found' })
      await archiveCard(tx, owner(w), w.slug, 1)
      expect(await addCriterion(tx, owner(w), w.slug, 1, 3, { text: 'x' })).toEqual({ ok: false, reason: 'archived' })
      expect(await editCriterion(tx, owner(w), w.slug, 1, 3, 1, { text: 'x' })).toEqual({ ok: false, reason: 'archived' })
      expect(await removeCriterion(tx, owner(w), w.slug, 1, 3, 1)).toEqual({ ok: false, reason: 'archived' })
    })
  })
})

describe('blockCard, unblockCard and archiveCard', () => {
  const owner = (w: World) => ({ id: w.owner })

  it('blocks, keeps blocked_at when the reason is replaced, and treats the same reason as changed:false', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      expect(await blockCard(tx, owner(w), w.slug, 1, { reason: ' waiting\r\nfor API ' })).toEqual({ ok: true, value: { number: 1, version: 2, changed: true, entry: expect.any(Number) } })
      const first = await cardRow(tx, w.id, 1)
      expect(first.blockedReason).toBe('waiting\nfor API')
      expect(first.blockedAt).toBeInstanceOf(Date)
      // Move blocked_at into the past so "kept" is visible even inside one transaction.
      await tx.execute(dsql`update public.cards set blocked_at = blocked_at - interval '1 day' where id = ${first.id}`)
      const blockedAtText = async () => (await tx.execute<{ t: string }>(dsql`select blocked_at::text as t from public.cards where id = ${first.id}`))[0]!.t
      const old = await blockedAtText()
      expect(await blockCard(tx, owner(w), w.slug, 1, { reason: 'waiting\nfor API' })).toMatchObject({ value: { version: 2, changed: false } })
      expect(await blockCard(tx, owner(w), w.slug, 1, { reason: 'new reason' })).toMatchObject({ value: { version: 3, changed: true } })
      const again = await cardRow(tx, w.id, 1)
      expect(again.blockedReason).toBe('new reason')
      // Compared as text: a JS Date would cut the microseconds and hide a value written back through it.
      expect(await blockedAtText()).toBe(old)
      const rows = await auditRows(tx, w.id, 'card.block')
      expect(rows.map((r) => r.details)).toEqual([
        { number: 1, version: 2, replaced: false, entry: expect.any(Number) },
        { number: 1, version: 3, replaced: true, entry: expect.any(Number) },
      ])
    })
  })

  it('unblocks; an unblocked card is changed:false; invalid reasons are refused', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      expect(await unblockCard(tx, owner(w), w.slug, 1)).toMatchObject({ value: { version: 1, changed: false } })
      expect(await blockCard(tx, owner(w), w.slug, 1, { reason: '  ' })).toMatchObject({ reason: 'invalid', fields: { reason: 'Enter a reason' } })
      await blockCard(tx, owner(w), w.slug, 1, { reason: 'r' })
      expect(await unblockCard(tx, owner(w), w.slug, 1)).toEqual({ ok: true, value: { number: 1, version: 3, changed: true, entry: expect.any(Number) } })
      expect(await cardRow(tx, w.id, 1)).toMatchObject({ blockedReason: null, blockedAt: null, version: 3 })
      expect(await unblockCard(tx, owner(w), w.slug, 1)).toMatchObject({ value: { version: 3, changed: false } })
      expect(await auditRows(tx, w.id, 'card.unblock')).toHaveLength(1)
      expect(await blockCard(tx, owner(w), w.slug, 9, { reason: 'r' })).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('archives once, then reports changed:false; an archived card refuses every other write but can be read', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await addCriterion(tx, owner(w), w.slug, 1, 1, { text: 'c' })
      expect(await archiveCard(tx, owner(w), w.slug, 1)).toEqual({ ok: true, value: { number: 1, version: 3, changed: true, entry: expect.any(Number) } })
      expect((await cardRow(tx, w.id, 1)).archivedAt).toBeInstanceOf(Date)
      expect(await archiveCard(tx, owner(w), w.slug, 1)).toEqual({ ok: true, value: { number: 1, version: 3, changed: false } })
      expect(await auditRows(tx, w.id, 'card.archive')).toHaveLength(1)

      const refused = [
        await editCard(tx, owner(w), w.slug, 1, 3, { title: 'x', type: 'bug' }),
        await setCardLinks(tx, owner(w), w.slug, 1, 3, { branch: 'b' }),
        await addCriterion(tx, owner(w), w.slug, 1, 3, { text: 'x' }),
        await editCriterion(tx, owner(w), w.slug, 1, 3, 1, { text: 'x' }),
        await removeCriterion(tx, owner(w), w.slug, 1, 3, 1),
        await blockCard(tx, owner(w), w.slug, 1, { reason: 'x' }),
        await unblockCard(tx, owner(w), w.slug, 1),
      ]
      for (const r of refused) expect(r).toEqual({ ok: false, reason: 'archived' })
      const got = await getCard(tx, owner(w), w.slug, 1)
      expect(got.ok && got.value.archivedAt).toBeInstanceOf(Date)
      expect((await cardRow(tx, w.id, 1)).version).toBe(3)
    })
  })
})

describe('limits agree with the database on both sides', () => {
  const E = '\u{1F600}'
  const SQL_E = dsql.raw(`E'\\U0001F600'`)
  type Case = {
    name: string
    /** The form field the app's own refusal is reported on. */
    field: string
    max: number
    constraint: string
    /** Runs the write with `value` and returns the function's answer. */
    write: (tx: Tx, w: World, value: string) => Promise<{ ok: boolean; reason?: string }>
    /** The same value written straight to the database. */
    raw: (tx: Tx, w: World, n: number) => ReturnType<typeof dsql>
    prefix?: string
    suffix?: string
  }
  const longField = (field: string, column: string): Case => ({
    name: field,
    field,
    max: LONG_TEXT_MAX,
    constraint: `cards_${column}_check`,
    write: (tx, w, v) => editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'A card', type: 'feature', [field]: v }),
    raw: (_tx, w, n) => dsql`update public.cards set ${dsql.raw(column)} = repeat(${SQL_E}, ${n}) where project_id = ${w.id}`,
  })
  const cases: Case[] = [
    {
      name: 'title',
      field: 'title',
      max: TITLE_MAX,
      constraint: 'cards_title_check',
      write: (tx, w, v) => editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: v, type: 'feature' }),
      raw: (_tx, w, n) => dsql`update public.cards set title = repeat(${SQL_E}, ${n}) where project_id = ${w.id}`,
    },
    longField('problem', 'problem'),
    longField('technicalApproach', 'technical_approach'),
    longField('testPlan', 'test_plan'),
    longField('qaPlan', 'qa_plan'),
    longField('releaseNotes', 'release_notes'),
    longField('designNotes', 'design_notes'),
    {
      name: 'criterion text',
      field: 'text',
      max: CRITERION_TEXT_MAX,
      constraint: 'card_acceptance_criteria_text_check',
      write: (tx, w, v) => addCriterion(tx, { id: w.owner }, w.slug, 1, 1, { text: v }),
      raw: (_tx, w, n) =>
        dsql`insert into public.card_acceptance_criteria (card_id, number, text) select id, 1, repeat(${SQL_E}, ${n}) from public.cards where project_id = ${w.id}`,
    },
    {
      name: 'block reason',
      field: 'reason',
      max: BLOCK_REASON_MAX,
      constraint: 'cards_blocked_reason_check',
      write: (tx, w, v) => blockCard(tx, { id: w.owner }, w.slug, 1, { reason: v }),
      raw: (_tx, w, n) => dsql`update public.cards set blocked_reason = repeat(${SQL_E}, ${n}), blocked_at = now() where project_id = ${w.id}`,
    },
    {
      name: 'branch',
      field: 'branch',
      max: BRANCH_MAX,
      constraint: 'cards_branch_check',
      write: (tx, w, v) => setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, { branch: v }),
      raw: (_tx, w, n) => dsql`update public.cards set branch = repeat(${SQL_E}, ${n}) where project_id = ${w.id}`,
    },
  ]

  it.each(cases)('$name: $max characters accepted by both, one more refused by both (counted as code points)', async (c) => {
    // Emoji are one character for Postgres and two UTF-16 units; the plain 'x' variant checks the ordinary case.
    for (const unit of ['x', E]) {
      await inRollback(async (tx) => {
        const w = await world(tx)
        await mk(tx, w)
        const at = await c.write(tx, w, unit.repeat(c.max))
        expect(at.ok, `${c.name} at the limit with ${JSON.stringify(unit)}`).toBe(true)
      })
      await inRollback(async (tx) => {
        const w = await world(tx)
        await mk(tx, w)
        const over = await c.write(tx, w, unit.repeat(c.max + 1))
        // The app's own sentence, not the "That value is not allowed" a database refusal would be mapped to:
        // if the app let one character too many through, the database would refuse and this would differ.
        expect(over).toEqual({ ok: false, reason: 'invalid', fields: { [c.field]: `Use ${c.max} characters or fewer` } })
      })
    }
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const [card] = await tx.select({ id: schema.cards.id }).from(schema.cards).where(eq(schema.cards.projectId, w.id))
      expect(card).toBeTruthy()
      expect(await dbRefusal(tx, c.raw(tx, w, c.max))).toBeUndefined()
      expect(await dbRefusal(tx, c.raw(tx, w, c.max + 1))).toBe(c.constraint)
    })
  })

  const urlCase = (field: 'prUrl' | 'stagingUrl', column: string) => async () => {
    const head = 'https://x.test/'
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const at = head + 'a'.repeat(URL_MAX - head.length)
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, { [field]: at })).toMatchObject({ ok: true })
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 2, { [field]: at + 'a' })).toEqual({ ok: false, reason: 'invalid', fields: { [field]: `Use ${URL_MAX} characters or fewer` } })
      expect(await dbRefusal(tx, dsql`update public.cards set ${dsql.raw(column)} = ${at}`)).toBeUndefined()
      expect(await dbRefusal(tx, dsql`update public.cards set ${dsql.raw(column)} = ${at + 'a'}`)).toBe(`cards_${column}_check`)
      // The multi-byte case: the head plus emoji up to exactly 2000 characters is accepted by both, although that is almost 4000 UTF-16 units.
      const emoji = head + E.repeat(URL_MAX - head.length)
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 2, { [field]: emoji })).toMatchObject({ ok: true })
    })
  }
  it('prUrl: 2000 characters accepted by both, one more refused by both', urlCase('prUrl', 'pr_url'))
  it('stagingUrl: 2000 characters accepted by both, one more refused by both', urlCase('stagingUrl', 'staging_url'))

  it('commit: 7 and 40 hex characters accepted by both, 6 and 41 refused by both', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, { commitSha: 'a'.repeat(7) })).toMatchObject({ ok: true })
      expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 2, { commitSha: 'F'.repeat(40) })).toMatchObject({ ok: true })
      for (const bad of ['a'.repeat(6), 'a'.repeat(41)]) {
        expect(await setCardLinks(tx, { id: w.owner }, w.slug, 1, 3, { commitSha: bad })).toMatchObject({ reason: 'invalid', fields: { commitSha: expect.stringMatching(/^Use 7 to 40/) } })
        expect(await dbRefusal(tx, dsql`update public.cards set commit_sha = ${bad}`)).toBe('cards_commit_sha_check')
      }
    })
  })

  it('text the app accepts with inner blank lines, tabs and a trailing-trimmed end is stored as given', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'A card', type: 'feature', problem: '\n  a\t\n\n  b \r\n' })
      expect((await cardRow(tx, w.id, 1)).problem).toBe('a\t\n\n  b')
    })
  })

  it('maps a refusal by a known constraint the input rules did not predict to a field error, and rethrows an unknown one', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      // Tighten two rules inside this rolled-back transaction, so the database refuses what the app accepts. `not valid`: the rules
      // apply to new rows only, so cards that other tests (the browser tests seed long texts) left in a shared local database do not break the test.
      await tx.execute(dsql`alter table public.cards drop constraint cards_problem_check, add constraint cards_problem_check check (char_length(problem) <= 3) not valid`)
      await tx.execute(dsql`alter table public.cards add constraint cards_zzz_check check (title <> 'boom') not valid`)
      expect(await editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'A card', type: 'feature', problem: 'toolong' })).toEqual({
        ok: false,
        reason: 'invalid',
        fields: { problem: 'That value is not allowed' },
      })
      await expect(createCard(tx, { id: w.owner }, w.slug, { title: 'boom', type: 'bug' })).rejects.toThrow()
    })
  })
})

describe('listBoard', () => {
  it('lists non-archived stages by position with their non-archived cards by position then number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const c1 = await mk(tx, w, { title: 'one', priority: 'high', touchesUi: true })
      const c2 = await mk(tx, w, { title: 'two', securityRelevant: true })
      const c3 = await mk(tx, w, { title: 'three' })
      await mk(tx, w, { title: 'gone' })
      await archiveCard(tx, { id: w.owner }, w.slug, 4)
      await addCriterion(tx, { id: w.owner }, w.slug, 2, 1, { text: 'a' })
      await addCriterion(tx, { id: w.owner }, w.slug, 2, 2, { text: 'b' })
      await blockCard(tx, { id: w.owner }, w.slug, 3, { reason: 'stuck' })
      // Same position for cards 1 and 3: the number breaks the tie. Card 2 goes first.
      await tx.execute(dsql`update public.cards set position = 5 where project_id = ${w.id} and number in (1, 3)`)
      await tx.execute(dsql`update public.cards set position = 0 where project_id = ${w.id} and number = 2`)
      // Archived stage: its cards are not listed.
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'done'`)
      expect([c1.number, c2.number, c3.number]).toEqual([1, 2, 3])

      const r = await listBoard(tx, { id: w.owner }, w.slug)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.canManage).toBe(true)
      expect(r.value.map((s) => s.key)).toEqual(['backlog', 'refining', 'awaiting-approval', 'ready', 'in-development', 'in-review', 'qa-on-pre'])
      expect(r.value[1]).toMatchObject({ name: 'Refining', wipLimit: 3, cards: [] })
      const backlog = r.value[0]!
      expect(backlog.cards.map((c) => c.number)).toEqual([2, 1, 3])
      expect(backlog.cards[0]).toEqual({
        number: 2,
        title: 'two',
        type: 'feature',
        priority: null,
        blocked: false,
        blockedReason: null,
        touchesUi: false,
        securityRelevant: true,
        version: 3,
        criteriaCount: 2,
        readyDone: 1,
        readyTotal: 7,
        // Backlog's acting role is Product; nothing is open on the card.
        waitingOn: { because: 'stage', kind: null, entry: null, target: { kind: 'role', id: expect.any(String), key: 'product', name: 'Product', inactive: false } },
        openQuestions: 0,
        openDecisions: 0,
        blockingOpen: [],
      })
      expect(backlog.cards[1]).toMatchObject({ number: 1, priority: 'high', touchesUi: true, criteriaCount: 0, version: 1 })
      expect(backlog.cards[2]).toMatchObject({ number: 3, blocked: true, blockedReason: 'stuck', version: 2 })
    })
  })

  it('lists cards of another project not at all, and an empty list for a project without stages', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const o = await otherProject(tx, w.owner)
      await mk(tx, { owner: w.owner, slug: o.slug })
      const r = await listBoard(tx, { id: w.owner }, w.slug)
      expect(r.ok && r.value.every((s) => s.cards.length === 0)).toBe(true)
      const [bare] = await tx.insert(schema.projects).values({ slug: `p${uniq()}`, name: 'Bare' }).returning()
      expect(await listBoard(tx, { id: w.owner }, bare!.slug)).toEqual({ ok: true, value: [], canManage: true, canApprove: false })
    })
  })

  it('lets a member read (canManage false) and answers not-found for everyone else', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const member = await listBoard(tx, { id: w.member }, w.slug)
      expect(member).toMatchObject({ ok: true, canManage: false })
      expect(member.ok && member.value[0]!.cards).toHaveLength(1)
      for (const who of [w.outsider, w.disabledMember, 'not-a-uuid']) {
        expect(await listBoard(tx, { id: who }, w.slug)).toEqual({ ok: false, reason: 'not-found' })
      }
      expect(await listBoard(tx, { id: w.owner }, 'nope')).toEqual({ ok: false, reason: 'not-found' })
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
      expect(await listBoard(tx, { id: w.owner }, w.slug)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('runs the same number of queries for one card as for many', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const count = async () => {
        queries.length = 0
        await listBoard(tx, { id: w.owner }, w.slug)
        return queries.length
      }
      const few = await count()
      for (let i = 0; i < 12; i++) {
        await mk(tx, w)
        await addCriterion(tx, { id: w.owner }, w.slug, i + 2, 1, { text: 'c' })
      }
      expect(await count()).toBe(few)
      expect(few).toBe(5) // stages, cards, the approver look for canApprove, and the open questions of the whole project (waitingOn, openQuestions, blockingOpen)
    })
  })
})

describe('getCard', () => {
  it('returns every field, the stage, the creator, the criteria and the history', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w, { title: 'Full', type: 'content', priority: 'low', problem: 'P', technicalApproach: 'T', testPlan: 'TP', qaPlan: 'Q', releaseNotes: 'R', designNotes: 'D', touchesUi: true })
      await setCardLinks(tx, { id: w.owner }, w.slug, 1, 1, { branch: 'b', prUrl: 'https://x.test/1', stagingUrl: 'https://s.test', commitSha: 'abcdef1' })
      await addCriterion(tx, { id: w.owner }, w.slug, 1, 2, { text: 'second by position' })
      await addCriterion(tx, { id: w.owner }, w.slug, 1, 3, { text: 'first by position' })
      await addCriterion(tx, { id: w.owner }, w.slug, 1, 4, { text: 'tie, higher number' })
      await tx.execute(dsql`update public.card_acceptance_criteria set position = 0 where text = 'first by position'`)
      await tx.execute(dsql`update public.card_acceptance_criteria set position = 5 where text in ('second by position', 'tie, higher number')`)
      await blockCard(tx, { id: w.owner }, w.slug, 1, { reason: 'why' })
      const card = await cardRow(tx, w.id, 1)
      await tx.execute(dsql`update public.cards set approved_by_user_id = ${w.owner}, approved_at = now(), approved_version = 2 where id = ${card.id}`)
      // More history, with explicit times, inserted out of order.
      const [refining] = await tx.select().from(schema.projectStages).where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, 'refining')))
      const [backlog] = await tx.select().from(schema.projectStages).where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, 'backlog')))
      await tx.insert(schema.cardStageChanges).values({
        cardId: card.id, projectId: w.id, fromStageId: backlog!.id, toStageId: refining!.id, actorUserId: w.member, kind: 'move', note: 'pulled', cardVersion: 8, createdAt: new Date('2030-03-01T00:00:00Z'),
      })
      await tx.insert(schema.cardStageChanges).values({
        cardId: card.id, projectId: w.id, fromStageId: refining!.id, toStageId: backlog!.id, actorUserId: w.owner, kind: 'send_back', note: null, cardVersion: 9, createdAt: new Date('2030-02-01T00:00:00Z'),
      })

      const r = await getCard(tx, { id: w.owner }, w.slug, '1')
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.canManage).toBe(true)
      expect(r.value).toMatchObject({
        number: 1,
        title: 'Full',
        type: 'content',
        priority: 'low',
        problem: 'P',
        technicalApproach: 'T',
        testPlan: 'TP',
        qaPlan: 'Q',
        releaseNotes: 'R',
        designNotes: 'D',
        touchesUi: true,
        securityRelevant: false,
        stage: { key: 'backlog', name: 'Backlog' },
        blockedReason: 'why',
        branch: 'b',
        prUrl: 'https://x.test/1',
        stagingUrl: 'https://s.test',
        commitSha: 'abcdef1',
        version: 6,
        approvedByUserId: w.owner,
        approvedVersion: 2,
        archivedAt: null,
        createdBy: { id: w.owner, displayName: 'Test person' },
      })
      expect(r.value.blockedAt).toBeInstanceOf(Date)
      expect(r.value.approvedAt).toBeInstanceOf(Date)
      expect(r.value.criteria.map((c) => [c.number, c.text])).toEqual([
        [2, 'first by position'],
        [1, 'second by position'],
        [3, 'tie, higher number'],
      ])
      expect(r.value.history.map((h) => [h.kind, h.fromStage, h.toStage, h.actor, h.note, h.cardVersion])).toEqual([
        ['create', null, 'Backlog', 'Test person', null, 1],
        ['send_back', 'Refining', 'Backlog', 'Test person', null, 9],
        ['move', 'Backlog', 'Refining', 'Test person', 'pulled', 8],
      ])
      expect(r.value.history[0]!.at).toBeInstanceOf(Date)
    })
  })

  it('answers for members and not-found for the rest, including a malformed number and a card of another project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const o = await otherProject(tx, w.owner)
      expect(await getCard(tx, { id: w.member }, w.slug, 1)).toMatchObject({ ok: true, canManage: false })
      for (const who of [w.outsider, w.disabledMember]) expect(await getCard(tx, { id: who }, w.slug, 1)).toEqual({ ok: false, reason: 'not-found' })
      for (const n of [2, 0, 'x', null]) expect(await getCard(tx, { id: w.owner }, w.slug, n)).toEqual({ ok: false, reason: 'not-found' })
      expect(await getCard(tx, { id: w.owner }, o.slug, 1)).toEqual({ ok: false, reason: 'not-found' })
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
      expect(await getCard(tx, { id: w.owner }, w.slug, 1)).toEqual({ ok: false, reason: 'not-found' })
    })
  })

  it('runs a fixed number of queries however many criteria and history rows there are', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      const count = async () => {
        queries.length = 0
        await getCard(tx, { id: w.owner }, w.slug, 1)
        return queries.length
      }
      const few = await count()
      for (let i = 0; i < 10; i++) await addCriterion(tx, { id: w.owner }, w.slug, 1, i + 1, { text: `c${i}` })
      const card = await cardRow(tx, w.id, 1)
      const [backlog] = await tx.select().from(schema.projectStages).where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, 'backlog')))
      const [refining] = await tx.select().from(schema.projectStages).where(and(eq(schema.projectStages.projectId, w.id), eq(schema.projectStages.key, 'refining')))
      for (let i = 0; i < 10; i++) {
        await tx.insert(schema.cardStageChanges).values({
          cardId: card.id, projectId: w.id, fromStageId: i % 2 ? refining!.id : backlog!.id, toStageId: i % 2 ? backlog!.id : refining!.id, actorUserId: w.owner, kind: 'move', cardVersion: card.version + i,
        })
      }
      expect(await count()).toBe(few)
      expect(few).toBe(7) // and the approver look for canApprove, the project's stages for the card page's Move options, and the open questions of the card (waitingOn, openBlocking)
    })
  })
})

describe('the audit row is part of the write', () => {
  it('a failing audit insert leaves the card as it was', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await mk(tx, w)
      await tx.execute(dsql`
        create function public.tmp_fail_audit() returns trigger language plpgsql as $$
        begin if new.action = 'card.edit' then raise exception 'audit refused'; end if; return new; end $$;
        create trigger tmp_fail_audit before insert on public.audit_log for each row execute function public.tmp_fail_audit();`)
      await expect(editCard(tx, { id: w.owner }, w.slug, 1, 1, { title: 'Changed', type: 'feature' })).rejects.toThrow()
      const c = await cardRow(tx, w.id, 1)
      expect(c.title).toBe('A card')
      expect(c.version).toBe(1)
    })
  })
})
