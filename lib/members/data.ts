import 'server-only'
import { and, asc, eq, inArray, isNull, notExists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { revokeTokensOfUser } from '@/lib/agent-tokens/revoke-all'
import { writeAudit } from '@/lib/audit'
import { isDbTimeout } from '@/lib/db/timeout'
import type { Db, Tx } from '@/lib/db/types'
import { projectMemberRoles, projectMembers, projectRoles, projects, users } from '@/lib/db/schema'
import { activeActor, dbFailure, visibleTo, type Actor } from '@/lib/projects/data'
import { parseUuid } from '@/lib/uuid'
import { handleMatchesAnyRoleKey, lockHandleRoleKeyNamespace } from './handles'
import {
  HANDLE_IS_ROLE_KEY,
  HANDLE_TAKEN,
  ROLES_NOT_ALLOWED,
  ROLES_REQUIRED,
  parseAddAgentFields,
  parseId,
  parseRoleIds,
  parseSlug,
  type FieldErrors,
} from './input'
import { MEMBER_LOCK_TIMEOUT_MS } from './limits'

// Pure data functions, same conventions as lib/projects/data.ts: they take the database
// handle and the acting user, never read the session, and enforce the rules themselves.
// Writing functions are owner only, re-check the actor inside the transaction, and
// answer `forbidden` before `not-found`.
//
// Lock order (specs/features/members.md): user row first, then project rows in ascending id order, then
// the handle/role-key advisory lock. Any function that changes which roles a user holds in
// ANY project takes that user's row lock first (`for share` or `for no key update`), so
// `disableUser`, which holds the user's row, sees a membership set that cannot change under
// it. Everything that decides "is this the last approver" counts AFTER the project lock.
// Row locks are never `for update` on users or projects here: that mode conflicts with the
// key-share lock every audit insert takes on its actor's and project's rows (deadlock).
// The last-approver rule counts enabled PEOPLE holding the approver role (`enabledPersonApprovers`): an agent never
// approves (decision 33), so it never counts.

export const USER_CREATE_AGENT = 'user.create_agent'
export const MEMBER_ADD = 'member.add'
export const MEMBER_SET_ROLES = 'member.set_roles'
export const USER_DISABLE = 'user.disable'
export const USER_ENABLE = 'user.enable'

export const APPROVER_KEY = 'approver'

export type RoleRef = { id: string; key: string; name: string; position: number }
export type HeldRole = RoleRef & { archived: boolean }
export type Member = {
  memberId: string
  userId: string
  displayName: string
  handle: string
  kind: 'human' | 'agent'
  agentKind: string | null
  disabled: boolean
  roles: HeldRole[]
}

export type Refusal =
  | { ok: false; reason: 'forbidden' | 'not-found' }
  /** The user is already a member of the project. */
  | { ok: false; reason: 'already-member' }
  /** The user is disabled, so cannot be added. */
  | { ok: false; reason: 'user-disabled' }
  /** Only agents can be disabled or enabled here. */
  | { ok: false; reason: 'not-an-agent' }
  /** The change would leave these projects (slugs) without an enabled approver. */
  | { ok: false; reason: 'last-approver'; projects: string[] }
  /** A disable or enable gave up waiting for a lock (an agent write in flight). Nothing was changed. */
  | { ok: false; reason: 'busy' }
  | { ok: false; reason: 'invalid'; fields: FieldErrors }
export type Result<T> = { ok: true; value: T } | Refusal
export type ReadResult<T> = { ok: true; value: T } | { ok: false; reason: 'not-found' }

const NOT_FOUND = { ok: false, reason: 'not-found' } as const
const FORBIDDEN = { ok: false, reason: 'forbidden' } as const
const invalid = (fields: FieldErrors): Refusal => ({ ok: false, reason: 'invalid', fields })

// ---------------------------------------------------------------- reading

/**
 * The project's members with the roles each holds, in a stable order (display name
 * without case, handle, member id; roles by position then key). One query. Visible
 * under the same rule as the project itself: an unknown, archived or forbidden
 * project all answer `not-found`. `canManage` is whether the actor may change members (the
 * owner rule), the way `getProject` returns `canRename`; the screen shows its controls from it.
 */
export async function listMembers(
  db: Db,
  actor: Actor,
  rawSlug: string,
): Promise<{ ok: true; value: Member[]; canManage: boolean } | { ok: false; reason: 'not-found' }> {
  const slug = parseSlug(rawSlug)
  if (!slug || !parseUuid(actor.id)) return NOT_FOUND
  const rule = visibleTo(db, actor.id)
  const mu = alias(users, 'member_user')
  const rows = await db
    .select({
      canManage: users.isOwner,
      memberId: projectMembers.id,
      userId: mu.id,
      displayName: mu.displayName,
      handle: mu.handle,
      kind: mu.kind,
      agentKind: mu.agentKind,
      disabledAt: mu.disabledAt,
      roleId: projectRoles.id,
      roleKey: projectRoles.key,
      roleName: projectRoles.name,
      rolePosition: projectRoles.position,
      roleArchivedAt: projectRoles.archivedAt,
    })
    .from(projects)
    .innerJoin(users, rule.join)
    .leftJoin(projectMembers, eq(projectMembers.projectId, projects.id))
    .leftJoin(mu, eq(mu.id, projectMembers.userId))
    .leftJoin(projectMemberRoles, eq(projectMemberRoles.memberId, projectMembers.id))
    .leftJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .where(and(eq(projects.slug, slug), rule.where))
    .orderBy(
      asc(sql`lower(${mu.displayName})`),
      asc(mu.handle),
      asc(projectMembers.id),
      asc(projectRoles.position),
      asc(projectRoles.key),
    )
  if (rows.length === 0) return NOT_FOUND

  const members = new Map<string, Member>()
  for (const r of rows) {
    if (!r.memberId) continue // a visible project with no members yields one row of nulls
    let m = members.get(r.memberId)
    if (!m) {
      m = {
        memberId: r.memberId,
        userId: r.userId!,
        displayName: r.displayName!,
        handle: r.handle!,
        kind: r.kind!,
        agentKind: r.agentKind,
        disabled: r.disabledAt !== null,
        roles: [],
      }
      members.set(r.memberId, m)
    }
    if (r.roleId) {
      m.roles.push({
        id: r.roleId,
        key: r.roleKey!,
        name: r.roleName!,
        position: r.rolePosition!,
        archived: r.roleArchivedAt !== null,
      })
    }
  }
  return { ok: true, value: [...members.values()], canManage: rows[0]!.canManage }
}

/** The project's roles that are not archived, by position then key. One query; same visibility as `listMembers`. */
export async function listRoles(db: Db, actor: Actor, rawSlug: string): Promise<ReadResult<RoleRef[]>> {
  const slug = parseSlug(rawSlug)
  if (!slug || !parseUuid(actor.id)) return NOT_FOUND
  const rule = visibleTo(db, actor.id)
  const rows = await db
    .select({
      id: projectRoles.id,
      key: projectRoles.key,
      name: projectRoles.name,
      position: projectRoles.position,
    })
    .from(projects)
    .innerJoin(users, rule.join)
    .leftJoin(projectRoles, and(eq(projectRoles.projectId, projects.id), isNull(projectRoles.archivedAt)))
    .where(and(eq(projects.slug, slug), rule.where))
    .orderBy(asc(projectRoles.position), asc(projectRoles.key))
  if (rows.length === 0) return NOT_FOUND
  return {
    ok: true,
    value: rows.flatMap((r) => (r.id ? [{ id: r.id, key: r.key!, name: r.name!, position: r.position! }] : [])),
  }
}

export type AddableUser = { userId: string; displayName: string; handle: string; agentKind: string | null }

/**
 * Who the owner can still add to this project with `addExistingUser`: active (not disabled)
 * AGENTS that are not yet members of it, by display name (no case) then handle. People are left
 * out on purpose: the only person today is the owner, who is a member of every project he
 * creates; when more people exist, widen this on purpose. Owner only (`forbidden` before
 * `not-found`); an unknown or archived project is `not-found`. Two queries.
 */
export async function listAddableUsers(db: Db, actor: Actor, rawSlug: string): Promise<Result<AddableUser[]>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const slug = parseSlug(rawSlug)
  if (!slug) return NOT_FOUND
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.slug, slug), isNull(projects.archivedAt)))
    .limit(1)
  if (!project) return NOT_FOUND
  const member = db
    .select({ one: sql`1` })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, users.id)))
  const rows = await db
    .select({ userId: users.id, displayName: users.displayName, handle: users.handle, agentKind: users.agentKind })
    .from(users)
    .where(and(eq(users.kind, 'agent'), isNull(users.disabledAt), notExists(member)))
    .orderBy(asc(sql`lower(${users.displayName})`), asc(users.handle))
  return { ok: true, value: rows }
}

// ---------------------------------------------------------------- helpers

async function lockProject(tx: Tx, slug: string): Promise<{ id: string; slug: string } | null> {
  const [row] = await tx
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(and(eq(projects.slug, slug), isNull(projects.archivedAt)))
    .for('no key update')
    .limit(1)
  return row ?? null
}

/** The named roles when all of them belong to the project and are not archived, else null. */
async function projectRolesById(tx: Tx, projectId: string, ids: string[]): Promise<RoleRef[] | null> {
  const rows = await tx
    .select({ id: projectRoles.id, key: projectRoles.key, name: projectRoles.name, position: projectRoles.position })
    .from(projectRoles)
    .where(and(eq(projectRoles.projectId, projectId), isNull(projectRoles.archivedAt), inArray(projectRoles.id, ids)))
  return rows.length === ids.length ? rows : null
}

/** The enabled users holding the (not archived) approver role in the project; `peopleOnly` keeps `kind = 'human'` only. */
async function approverIds(tx: Pick<Db, 'select'>, projectId: string, peopleOnly: boolean): Promise<string[]> {
  const rows = await tx
    .select({ userId: users.id })
    .from(projectMemberRoles)
    .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(
      and(
        eq(projectMemberRoles.projectId, projectId),
        eq(projectRoles.key, APPROVER_KEY),
        isNull(projectRoles.archivedAt),
        isNull(users.disabledAt),
        peopleOnly ? eq(users.kind, 'human') : undefined,
      ),
    )
    .groupBy(users.id)
  return rows.map((r) => r.userId)
}

/** Ids of the enabled users holding the (not archived) approver role in the project, of any kind. Used for `canApprove` (the person check is `canApproveCards`'s). */
export const enabledApprovers = (tx: Pick<Db, 'select'>, projectId: string): Promise<string[]> => approverIds(tx, projectId, false)

/** Same, people only (`kind = 'human'`): the count the last-approver rule uses (decision 33, an agent never approves). */
export const enabledPersonApprovers = (tx: Pick<Db, 'select'>, projectId: string): Promise<string[]> => approverIds(tx, projectId, true)

const byKey = (roles: { key: string }[]) => roles.map((r) => r.key).sort()

// ---------------------------------------------------------------- writing

/**
 * Creates an agent and adds it to the project with the given roles, in ONE transaction:
 *   1. re-check the actor; 2. lock the project row; 3. check the roles, take the handle/role-key
 *   advisory lock and check the handle against the roles' keys; 4. insert the `users` row (kind agent, no auth account);
 *   5. insert the membership; 6. insert the member's roles; 7. audit `user.create_agent`;
 *   8. audit `member.add`.
 * A taken handle comes back as a field error (the unique constraint decides, no pre-check).
 */
export async function addAgent(
  db: Db,
  actor: Actor,
  rawSlug: string,
  raw: unknown,
): Promise<Result<{ userId: string; memberId: string; handle: string }>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const slug = parseSlug(rawSlug)
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const ids = parseRoleIds(input.roleIds)
  if (!slug || (!ids.ok && ids.reason === 'malformed')) return NOT_FOUND
  const fields = parseAddAgentFields(raw)
  if (!fields.ok || !ids.ok) {
    return invalid({ ...(fields.ok ? {} : fields.fields), ...(ids.ok ? {} : { roleIds: ROLES_REQUIRED }) })
  }
  const data = fields.data

  try {
    return await db.transaction(async (tx): Promise<Result<{ userId: string; memberId: string; handle: string }>> => {
      const again = await activeActor(tx, actor.id)
      if (!again?.isOwner) return FORBIDDEN
      const project = await lockProject(tx, slug)
      if (!project) return NOT_FOUND
      const roles = await projectRolesById(tx, project.id, ids.ids)
      if (!roles) return invalid({ roleIds: ROLES_NOT_ALLOWED })
      await lockHandleRoleKeyNamespace(tx)
      if (await handleMatchesAnyRoleKey(tx, data.handle)) return invalid({ handle: HANDLE_IS_ROLE_KEY })

      const [user] = await tx
        .insert(users)
        .values({ kind: 'agent', displayName: data.displayName, handle: data.handle, agentKind: data.agentKind })
        .returning({ id: users.id })
      const [member] = await tx
        .insert(projectMembers)
        .values({ projectId: project.id, userId: user!.id })
        .returning({ id: projectMembers.id })
      await tx
        .insert(projectMemberRoles)
        .values(roles.map((r) => ({ projectId: project.id, memberId: member!.id, roleId: r.id })))

      await writeAudit(tx, {
        actorUserId: actor.id,
        action: USER_CREATE_AGENT,
        targetType: 'user',
        targetId: user!.id,
        projectId: project.id,
        details: { handle: data.handle, displayName: data.displayName, agentKind: data.agentKind },
      })
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: MEMBER_ADD,
        targetType: 'member',
        targetId: member!.id,
        projectId: project.id,
        details: { userId: user!.id, handle: data.handle, roles: byKey(roles) },
      })
      return { ok: true, value: { userId: user!.id, memberId: member!.id, handle: data.handle } }
    })
  } catch (error) {
    const { code, constraint } = dbFailure(error)
    if (code === '23505' && constraint === 'users_handle_key') return invalid({ handle: HANDLE_TAKEN })
    if (code === '23514' && (constraint === 'users_handle_format_check' || constraint === 'users_handle_reserved_check')) {
      return invalid({ handle: 'That value is not allowed' })
    }
    throw error
  }
}

/**
 * Adds a user that already exists (an agent made for another project, say) to this
 * project with roles, in one transaction: 1. re-check the actor; 2. lock the user
 * row (`for no key update`); 3. lock the project row; 4. check the roles; 5. refuse a disabled user or an
 * existing member; 6. insert the membership; 7. insert its roles; 8. audit `member.add`.
 */
export async function addExistingUser(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawUserId: string,
  rawRoleIds: unknown,
): Promise<Result<{ memberId: string }>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const slug = parseSlug(rawSlug)
  const userId = parseId(rawUserId)
  const ids = parseRoleIds(rawRoleIds)
  if (!slug || !userId || (!ids.ok && ids.reason === 'malformed')) return NOT_FOUND
  if (!ids.ok) return invalid({ roleIds: ROLES_REQUIRED })

  try {
    return await db.transaction(async (tx): Promise<Result<{ memberId: string }>> => {
      const again = await activeActor(tx, actor.id)
      if (!again?.isOwner) return FORBIDDEN
      const [target] = await tx
        .select({ id: users.id, handle: users.handle, disabledAt: users.disabledAt })
        .from(users)
        .where(eq(users.id, userId))
        .for('no key update')
        .limit(1)
      if (!target) return NOT_FOUND
      const project = await lockProject(tx, slug)
      if (!project) return NOT_FOUND
      const roles = await projectRolesById(tx, project.id, ids.ids)
      if (!roles) return invalid({ roleIds: ROLES_NOT_ALLOWED })
      if (target.disabledAt !== null) return { ok: false, reason: 'user-disabled' }
      const [existing] = await tx
        .select({ id: projectMembers.id })
        .from(projectMembers)
        .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)))
        .limit(1)
      if (existing) return { ok: false, reason: 'already-member' }

      const [member] = await tx
        .insert(projectMembers)
        .values({ projectId: project.id, userId })
        .returning({ id: projectMembers.id })
      await tx
        .insert(projectMemberRoles)
        .values(roles.map((r) => ({ projectId: project.id, memberId: member!.id, roleId: r.id })))
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: MEMBER_ADD,
        targetType: 'member',
        targetId: member!.id,
        projectId: project.id,
        details: { userId, handle: target.handle, roles: byKey(roles) },
      })
      return { ok: true, value: { memberId: member!.id } }
    })
  } catch (error) {
    const { code, constraint } = dbFailure(error)
    if (code === '23505' && constraint === 'project_members_project_user_key') return { ok: false, reason: 'already-member' }
    throw error
  }
}

/**
 * Replaces the set of roles a member holds, in one transaction: 1. re-check the actor;
 * 2. find the member and lock its user row (`for share`); 3. lock the project row and check
 * the member belongs to it; 4. check the roles; 5. read the non-archived roles held now (archived
 * ones are never touched); an unchanged set stops here (no write, no audit row); 6. refuse
 * removing the approver role from the last enabled person holding it (agents do not count); 7. delete the removed roles;
 * 8. insert the added ones; 9. audit `member.set_roles` with before and after keys.
 */
export async function setMemberRoles(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawMemberId: string,
  rawRoleIds: unknown,
): Promise<Result<{ memberId: string; changed: boolean }>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const slug = parseSlug(rawSlug)
  const memberId = parseId(rawMemberId)
  const ids = parseRoleIds(rawRoleIds)
  if (!slug || !memberId || (!ids.ok && ids.reason === 'malformed')) return NOT_FOUND
  if (!ids.ok) return invalid({ roleIds: ROLES_REQUIRED })

  return db.transaction(async (tx): Promise<Result<{ memberId: string; changed: boolean }>> => {
    const again = await activeActor(tx, actor.id)
    if (!again?.isOwner) return FORBIDDEN
    // The member's user is read first so its row can be locked BEFORE the project (user, then
    // project). `project_members.user_id` and `project_id` never change (trigger), so the
    // unlocked read is safe. `disableUser` holds the same user row while it counts approvers.
    const [found] = await tx
      .select({ id: projectMembers.id, userId: projectMembers.userId, projectId: projectMembers.projectId })
      .from(projectMembers)
      .where(eq(projectMembers.id, memberId))
      .limit(1)
    if (!found) return NOT_FOUND
    await tx.select({ id: users.id }).from(users).where(eq(users.id, found.userId)).for('share')
    const project = await lockProject(tx, slug)
    if (!project || project.id !== found.projectId) return NOT_FOUND
    const member = found
    const wanted = await projectRolesById(tx, project.id, ids.ids)
    if (!wanted) return invalid({ roleIds: ROLES_NOT_ALLOWED })

    // The set governs the roles that are not archived. An archived role a member still holds is
    // left alone (the screen cannot show it, so it must not be dropped by saving) and is not a change.
    const held = await tx
      .select({ id: projectRoles.id, key: projectRoles.key })
      .from(projectMemberRoles)
      .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
      .where(and(eq(projectMemberRoles.memberId, member.id), isNull(projectRoles.archivedAt)))
    const wantedIds = new Set(wanted.map((r) => r.id))
    const heldIds = new Set(held.map((r) => r.id))
    const removed = held.filter((r) => !wantedIds.has(r.id))
    const added = wanted.filter((r) => !heldIds.has(r.id))
    if (removed.length === 0 && added.length === 0) return { ok: true, value: { memberId: member.id, changed: false } }

    if (removed.some((r) => r.key === APPROVER_KEY)) {
      const approvers = await enabledPersonApprovers(tx, project.id)
      if (approvers.includes(member.userId) && approvers.every((id) => id === member.userId)) {
        return { ok: false, reason: 'last-approver', projects: [project.slug] }
      }
    }

    if (removed.length > 0) {
      await tx.delete(projectMemberRoles).where(
        and(eq(projectMemberRoles.memberId, member.id), inArray(projectMemberRoles.roleId, removed.map((r) => r.id))),
      )
    }
    if (added.length > 0) {
      await tx
        .insert(projectMemberRoles)
        .values(added.map((r) => ({ projectId: project.id, memberId: member.id, roleId: r.id })))
    }
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: MEMBER_SET_ROLES,
      targetType: 'member',
      targetId: member.id,
      projectId: project.id,
      details: { userId: member.userId, before: byKey(held), after: byKey(wanted) },
    })
    return { ok: true, value: { memberId: member.id, changed: true } }
  })
}

/**
 * Disables an agent. GLOBAL: `users.disabled_at` belongs to the user, so the agent is
 * disabled in every project it belongs to. One transaction: 1. re-check the actor;
 * 2. lock the user row (`for no key update`); 3. refuse anything that is not an agent; an
 * already disabled agent stops here; 4. lock, in one statement ordered by id, every active
 * project where it is an approver; 5. refuse when it is the last enabled person approver of any of
 * them (never true for an agent: it does not count, so this cannot refuse today); 6. set `disabled_at`; 7. audit `user.disable`;
 * 8. revoke every token of the agent that is not revoked, in every project (archived ones and expired tokens included), with one
 * `token.revoke` audit row each (decision 56). `enableUser` brings none back.
 */
export async function disableUser(db: Db, actor: Actor, rawUserId: string): Promise<Result<{ changed: boolean }>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const userId = parseId(rawUserId)
  if (!userId) return NOT_FOUND

  return inBoundedTransaction(db, async (tx): Promise<Result<{ changed: boolean }>> => {
    const again = await activeActor(tx, actor.id)
    if (!again?.isOwner) return FORBIDDEN
    const target = await lockAgent(tx, userId)
    if (!target.ok) return target
    if (target.value.disabledAt !== null) return { ok: true, value: { changed: false } }

    // With the user row held, nobody can change which roles this agent holds (every function that
    // does takes the same row first), so this set is final: no repeat is needed. The projects are
    // locked in ONE statement ordered by id, the same order any other multi-project lock would use.
    const candidates = await tx
      .selectDistinct({ id: projects.id, slug: projects.slug })
      .from(projectMemberRoles)
      .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
      .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
      .innerJoin(projects, eq(projects.id, projectMemberRoles.projectId))
      .where(
        and(
          eq(projectMembers.userId, userId),
          eq(projectRoles.key, APPROVER_KEY),
          isNull(projectRoles.archivedAt),
          isNull(projects.archivedAt),
        ),
      )
      .orderBy(asc(projects.id))
    if (candidates.length > 0) {
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(inArray(projects.id, candidates.map((c) => c.id)))
        .orderBy(asc(projects.id))
        .for('no key update')
    }

    const blocked: string[] = []
    for (const { id: projectId, slug } of candidates) {
      // Only agents can be disabled, and an agent is never in the people list, so this cannot refuse today. It stays, with
      // the project locks above, so the rule applies by itself the day a person can be disabled (decision 11).
      const approvers = await enabledPersonApprovers(tx, projectId)
      if (approvers.includes(userId) && approvers.every((id) => id === userId)) blocked.push(slug)
    }
    if (blocked.length > 0) return { ok: false, reason: 'last-approver', projects: blocked.sort() }

    await tx.update(users).set({ disabledAt: sql`now()` }).where(eq(users.id, userId))
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: USER_DISABLE,
      targetType: 'user',
      targetId: userId,
      details: { handle: target.value.handle },
    })
    // Decision 56: disabling revokes every token of the agent, everywhere. After the user row and the project locks (user ->
    // projects -> tokens), in this transaction, so nothing of it survives a rollback and no token survives a committed disable.
    await revokeTokensOfUser(tx, { actorId: actor.id, userId, handle: target.value.handle, via: 'user.disable' })
    return { ok: true, value: { changed: true } }
  })
}

/**
 * Clears `disabled_at` of an agent (global, like `disableUser`) and writes `user.enable`. Before it clears, it revokes any token
 * the agent still holds, in every project, with a `token.revoke` row each (`via: "user.enable"`; normally none: decision 56).
 * Already enabled: nothing is written.
 */
export async function enableUser(db: Db, actor: Actor, rawUserId: string): Promise<Result<{ changed: boolean }>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const userId = parseId(rawUserId)
  if (!userId) return NOT_FOUND

  return inBoundedTransaction(db, async (tx): Promise<Result<{ changed: boolean }>> => {
    const again = await activeActor(tx, actor.id)
    if (!again?.isOwner) return FORBIDDEN
    const target = await lockAgent(tx, userId)
    if (!target.ok) return target
    if (target.value.disabledAt === null) return { ok: true, value: { changed: false } }
    // Decision 56: enabling revokes any token the agent still holds (one disabled before disabling revoked tokens, or by SQL), so
    // enabling can never bring a token back. Lock order: the user row (held), then the token rows (this UPDATE); no project lock.
    await revokeTokensOfUser(tx, { actorId: actor.id, userId, handle: target.value.handle, via: 'user.enable' })
    await tx.update(users).set({ disabledAt: null }).where(eq(users.id, userId))
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: USER_ENABLE,
      targetType: 'user',
      targetId: userId,
      details: { handle: target.value.handle },
    })
    return { ok: true, value: { changed: true } }
  })
}

/**
 * The transaction of `disableUser` and `enableUser`: no lock wait inside it lasts longer than `MEMBER_LOCK_TIMEOUT_MS`. A wait that
 * runs out (a write of the agent still holds its user row) has rolled the whole transaction back, so nothing was changed and
 * nothing is audited; it is answered as the refusal `busy`, not thrown. Any other error is rethrown.
 */
async function inBoundedTransaction<T>(db: Db, fn: (tx: Tx) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('lock_timeout', ${`${MEMBER_LOCK_TIMEOUT_MS}ms`}, true)`)
      return fn(tx)
    })
  } catch (error) {
    if (isDbTimeout(error)) return { ok: false, reason: 'busy' }
    throw error
  }
}

/** Locks the user row; `not-found` when missing, `not-an-agent` for a person (the owner included). */
async function lockAgent(
  tx: Tx,
  userId: string,
): Promise<{ ok: true; value: { handle: string; disabledAt: Date | null } } | Refusal> {
  const [row] = await tx
    .select({ kind: users.kind, handle: users.handle, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .for('no key update')
    .limit(1)
  if (!row) return NOT_FOUND
  if (row.kind !== 'agent') return { ok: false, reason: 'not-an-agent' }
  return { ok: true, value: { handle: row.handle, disabledAt: row.disabledAt } }
}
