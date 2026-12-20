import 'server-only'
import { and, asc, eq, exists, isNull, or, sql } from 'drizzle-orm'
import { writeAudit } from '@/lib/audit'
import { parseUuid } from '@/lib/uuid'
import type { Db } from '@/lib/db/types'
import { projectMemberRoles, projectMembers, projectRoles, projectStages, projects, users } from '@/lib/db/schema'
import { parseCreateInput, parseRenameInput, type FieldErrors } from './input'

// Pure data functions: they take the database handle and the acting user, never
// read the session, and enforce the rules themselves. Pages and server actions
// call requireUser() first (lib/projects/loaders.ts, actions.ts) and pass the result in.
// The actor's own row is read again here, so a disabled or demoted person is
// refused even if the caller holds a stale user object.

export const PROJECT_CREATE = 'project.create'
export const PROJECT_RENAME = 'project.rename'

export const DEFAULT_ROLES = [
  { key: 'product', name: 'Product' },
  { key: 'developer', name: 'Developer' },
  { key: 'qa', name: 'QA' },
  { key: 'approver', name: 'Approver' },
] as const

// Keep in step with the backfill in supabase/migrations/*_board.sql
// (tests/db/stages-backfill.test.ts compares them). Position is the index.
// `actingRole` is the key of the role that acts in the stage (null: nobody does).
export const DEFAULT_STAGES = [
  { key: 'backlog', name: 'Backlog', wipLimit: null, actingRole: 'product' },
  { key: 'refining', name: 'Refining', wipLimit: 3, actingRole: 'product' },
  { key: 'awaiting-approval', name: 'Awaiting approval', wipLimit: null, actingRole: 'approver' },
  { key: 'ready', name: 'Ready', wipLimit: null, actingRole: 'developer' },
  { key: 'in-development', name: 'In development', wipLimit: null, actingRole: 'developer' },
  { key: 'in-review', name: 'In review', wipLimit: null, actingRole: null },
  { key: 'qa-on-pre', name: 'QA on PRE', wipLimit: null, actingRole: 'qa' },
  { key: 'done', name: 'Done', wipLimit: null, actingRole: null },
] as const satisfies readonly { key: string; name: string; wipLimit: number | null; actingRole: string | null }[]

export type Actor = { id: string }
export type ProjectSummary = { id: string; slug: string; name: string; description: string }
export type ProjectDetail = ProjectSummary & { canRename: boolean }

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'forbidden' | 'not-found' }
  | { ok: false; reason: 'invalid'; fields: FieldErrors }

const SLUG_TAKEN = 'That slug is already taken'
const BAD_VALUE = 'That value is not allowed'

type Reader = Pick<Db, 'select'>

/** The actor's current rights, or null when the row is missing or disabled. */
export async function activeActor(db: Reader, actorId: string): Promise<{ isOwner: boolean } | null> {
  const id = parseUuid(actorId)
  if (!id) return null // a malformed id is "no such user", not a database error
  const [row] = await db
    .select({ isOwner: users.isOwner, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, id))
    .limit(1)
  if (!row || row.disabledAt !== null) return null
  return { isOwner: row.isOwner }
}

type DbFailure = { code?: string; constraint?: string }

/** postgres.js errors carry `code` and `constraint_name`; Drizzle wraps them as `cause`. */
export function dbFailure(error: unknown): DbFailure {
  for (let e: unknown = error, i = 0; e && typeof e === 'object' && i < 4; i++) {
    const err = e as { code?: unknown; constraint_name?: unknown; cause?: unknown }
    if (typeof err.code === 'string') {
      return { code: err.code, constraint: typeof err.constraint_name === 'string' ? err.constraint_name : undefined }
    }
    e = err.cause
  }
  return {}
}

/** Turns the database's own refusals into field errors. Anything else is rethrown. */
function toFieldErrors(error: unknown): FieldErrors {
  const { code, constraint } = dbFailure(error)
  if (code === '23505' && constraint === 'projects_slug_key') return { slug: SLUG_TAKEN }
  if (code === '23514') {
    if (constraint === 'projects_name_check') return { name: BAD_VALUE }
    if (constraint === 'projects_slug_check') return { slug: BAD_VALUE }
    if (constraint === 'projects_description_check') return { description: BAD_VALUE }
  }
  throw error
}

const summaryColumns = {
  id: projects.id,
  slug: projects.slug,
  name: projects.name,
  description: projects.description,
}

/**
 * The visibility rule, in SQL and in one query: the actor must exist and not be
 * disabled (the join), the project must not be archived, and the actor must be
 * the owner or a member of it. A disabled or unknown actor matches nothing.
 */
export function visibleTo(db: Reader, actorId: string) {
  const member = db
    .select({ one: sql`1` })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, users.id)))
  return {
    join: and(eq(users.id, actorId), isNull(users.disabledAt)),
    where: and(isNull(projects.archivedAt), or(eq(users.isOwner, true), exists(member))),
  }
}

/**
 * Projects the actor can see, archived ones left out. The owner sees all;
 * any other active user only the ones they are a member of; a disabled user none.
 */
export async function listProjects(db: Db, actor: Actor): Promise<ProjectSummary[]> {
  if (!parseUuid(actor.id)) return []
  const rule = visibleTo(db, actor.id)
  return db
    .select(summaryColumns)
    .from(projects)
    .innerJoin(users, rule.join)
    .where(rule.where)
    .orderBy(asc(sql`lower(${projects.name})`), asc(projects.slug))
}

/** One project by slug, or null when it does not exist, is archived, or the actor cannot see it. One query. */
export async function getProject(db: Db, actor: Actor, slug: string): Promise<ProjectDetail | null> {
  if (!parseUuid(actor.id)) return null
  const rule = visibleTo(db, actor.id)
  const [row] = await db
    .select({ ...summaryColumns, canRename: users.isOwner })
    .from(projects)
    .innerJoin(users, rule.join)
    .where(and(eq(projects.slug, slug), rule.where))
    .limit(1)
  return row ?? null
}

/**
 * Creates a project in ONE transaction: the project, its four default roles,
 * its eight default stages, the creator as a member holding Approver, and the audit row. Owner only.
 * A taken slug comes back as a field error (the unique constraint decides, no pre-check).
 */
export async function createProject(db: Db, actor: Actor, raw: unknown): Promise<Result<ProjectSummary>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return { ok: false, reason: 'forbidden' }
  const parsed = parseCreateInput(raw)
  if (!parsed.ok) return { ok: false, reason: 'invalid', fields: parsed.fields }
  const input = parsed.data

  try {
    return await db.transaction(async (tx): Promise<Result<ProjectSummary>> => {
      const again = await activeActor(tx, actor.id)
      if (!again?.isOwner) return { ok: false, reason: 'forbidden' }

      const [project] = await tx
        .insert(projects)
        .values({ slug: input.slug, name: input.name, description: input.description })
        .returning({ id: projects.id, slug: projects.slug, name: projects.name, description: projects.description })
      const created = project!

      const roles = await tx
        .insert(projectRoles)
        .values(
          DEFAULT_ROLES.map((r, position) => ({
            projectId: created.id,
            key: r.key,
            name: r.name,
            kind: 'participant' as const,
            position,
          })),
        )
        .returning({ id: projectRoles.id, key: projectRoles.key })

      await tx.insert(projectStages).values(
        DEFAULT_STAGES.map((s, position) => ({
          projectId: created.id,
          key: s.key,
          name: s.name,
          position,
          wipLimit: s.wipLimit,
          actingRoleId: s.actingRole ? roles.find((r) => r.key === s.actingRole)!.id : null,
        })),
      )

      const [member] = await tx
        .insert(projectMembers)
        .values({ projectId: created.id, userId: actor.id })
        .returning({ id: projectMembers.id })

      const approver = roles.find((r) => r.key === 'approver')!
      await tx
        .insert(projectMemberRoles)
        .values({ projectId: created.id, memberId: member!.id, roleId: approver.id })

      await writeAudit(tx, {
        actorUserId: actor.id,
        action: PROJECT_CREATE,
        targetType: 'project',
        targetId: created.id,
        projectId: created.id,
        details: {
          slug: created.slug,
          name: created.name,
          roles: DEFAULT_ROLES.map((r) => r.key),
          stages: DEFAULT_STAGES.map((s) => s.key),
        },
      })
      return { ok: true, value: created }
    })
  } catch (error) {
    return { ok: false, reason: 'invalid', fields: toFieldErrors(error) }
  }
}

/**
 * Changes a project's name and description and writes the audit row in the
 * same transaction. Owner only. The slug never changes. Saving the values it
 * already has changes nothing and writes no audit row.
 */
export async function renameProject(db: Db, actor: Actor, slug: string, raw: unknown): Promise<Result<ProjectSummary>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return { ok: false, reason: 'forbidden' }
  const parsed = parseRenameInput(raw)
  if (!parsed.ok) return { ok: false, reason: 'invalid', fields: parsed.fields }
  const input = parsed.data

  try {
    return await db.transaction(async (tx): Promise<Result<ProjectSummary>> => {
      const again = await activeActor(tx, actor.id)
      if (!again?.isOwner) return { ok: false, reason: 'forbidden' }

      const [current] = await tx
        .select({ id: projects.id, slug: projects.slug, name: projects.name, description: projects.description })
        .from(projects)
        .where(and(eq(projects.slug, slug), isNull(projects.archivedAt)))
        .for('no key update')
        .limit(1)
      if (!current) return { ok: false, reason: 'not-found' }

      const changes: Record<string, { from: string; to: string }> = {}
      if (current.name !== input.name) changes.name = { from: current.name, to: input.name }
      if (current.description !== input.description) changes.description = { from: current.description, to: input.description }
      if (Object.keys(changes).length === 0) return { ok: true, value: current }

      await tx.update(projects).set({ name: input.name, description: input.description }).where(eq(projects.id, current.id))
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: PROJECT_RENAME,
        targetType: 'project',
        targetId: current.id,
        projectId: current.id,
        details: { changes },
      })
      return { ok: true, value: { ...current, name: input.name, description: input.description } }
    })
  } catch (error) {
    return { ok: false, reason: 'invalid', fields: toFieldErrors(error) }
  }
}
