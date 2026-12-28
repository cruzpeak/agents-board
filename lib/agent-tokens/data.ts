import 'server-only'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { generateToken, hashToken, OneTimeSecret, tokenPrefix } from '@/lib/agent-auth/token'
import { writeAudit } from '@/lib/audit'
import type { Db, Tx } from '@/lib/db/types'
import { agentTokens, projectMembers, projects, users } from '@/lib/db/schema'
import { activeActor, dbFailure, type Actor } from '@/lib/projects/data'
import { MAX_ACTIVE_TOKENS } from './limits'
import { TOKEN_REVOKE } from './revoke-all'
import { parseCreateTokenFields, parseId, parseSlug, type FieldErrors } from './input'

// The owner's side of agent tokens: create, list and revoke. Pure data functions, same conventions as
// lib/members/data.ts: they take the database handle and the acting user, never read the session, re-check the actor
// (before and inside the transaction) and answer `forbidden` before `not-found`. Owner only: the owner creates the token
// and revokes it, and nobody else touches tokens (spec decisions 33 and 35). Malformed identifiers are `not-found`.
// The agent's side (authenticating a request with a token) is lib/agent-auth/.
//
// Lock order is the one of specs/features/members.md: the member's user row first (`for share`), then the project row
// (`for no key update`), so a token is never made for an agent that `disableUser` is disabling, and token creation is
// serialised per project. The unique index on (member, slot) is the backstop for the count of two.

export const TOKEN_CREATE = 'token.create'
// `TOKEN_REVOKE` lives in ./revoke-all.ts (disableUser writes it too); re-exported here for the callers that import it from this file.
export { TOKEN_REVOKE }

// The limit lives in limits.ts so the screen can read it in the browser; it is re-exported here.
export { MAX_ACTIVE_TOKENS }
const SLOTS = [1, 2] as const

export type Refusal =
  | { ok: false; reason: 'forbidden' | 'not-found' }
  /** The member is a person: tokens are for agents. */
  | { ok: false; reason: 'not-an-agent' }
  /** The agent is disabled, so no token is made for it. */
  | { ok: false; reason: 'user-disabled' }
  /** The membership already holds two active tokens. */
  | { ok: false; reason: 'too-many-tokens' }
  | { ok: false; reason: 'invalid'; fields: FieldErrors }
export type Result<T> = { ok: true; value: T } | Refusal

const NOT_FOUND = { ok: false, reason: 'not-found' } as const
const FORBIDDEN = { ok: false, reason: 'forbidden' } as const

export type CreatedToken = {
  tokenId: string
  /** Shown once. Never in a database column, an audit row or a log; `reveal()` is called by the one place that shows it. */
  token: OneTimeSecret
  prefix: string
  label: string
  createdAt: Date
}

export type TokenSummary = {
  tokenId: string
  memberId: string
  userId: string
  handle: string
  displayName: string
  label: string
  prefix: string
  createdAt: Date
  lastUsedAt: Date | null
  expiresAt: Date | null
  revokedAt: Date | null
  /** Not revoked and not expired: the token works right now (apart from the agent being disabled or the project archived). */
  active: boolean
}

async function lockProject(tx: Tx, slug: string): Promise<{ id: string } | null> {
  const [row] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.slug, slug), isNull(projects.archivedAt)))
    .for('no key update')
    .limit(1)
  return row ?? null
}

// ---------------------------------------------------------------- creating

/**
 * Makes a token for an agent's membership and returns it once, in ONE transaction: 1. re-check the actor; 2. lock the
 * member's user row (`for share`); 3. lock the project row (not archived); 4. re-read the membership (it must be in this
 * project and be this user's); 5. refuse a person (`not-an-agent`) and a disabled agent (`user-disabled`); 6. take the
 * free place of the two (`too-many-tokens` when none); 7. insert the row (only the SHA-256 and the 12-character prefix);
 * 8. audit `token.create`. The audit row never holds the token or its hash.
 */
export async function createAgentToken(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawMemberId: string,
  raw: unknown,
): Promise<Result<CreatedToken>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const slug = parseSlug(rawSlug)
  const memberId = parseId(rawMemberId)
  if (!slug || !memberId) return NOT_FOUND
  const fields = parseCreateTokenFields(raw)
  if (!fields.ok) return { ok: false, reason: 'invalid', fields: fields.fields }
  const { label } = fields.data

  // The member's user is read first so its row can be locked BEFORE the project (user, then project).
  // `project_members.user_id` never changes (trigger), so the unlocked read is safe.
  const [found] = await db
    .select({ userId: projectMembers.userId })
    .from(projectMembers)
    .where(eq(projectMembers.id, memberId))
    .limit(1)
  if (!found) return NOT_FOUND

  try {
    return await db.transaction(async (tx): Promise<Result<CreatedToken>> => {
      const again = await activeActor(tx, actor.id)
      if (!again?.isOwner) return FORBIDDEN
      const [target] = await tx
        .select({ kind: users.kind, handle: users.handle, disabledAt: users.disabledAt })
        .from(users)
        .where(eq(users.id, found.userId))
        .for('share')
        .limit(1)
      if (!target) return NOT_FOUND
      const project = await lockProject(tx, slug)
      if (!project) return NOT_FOUND
      const [membership] = await tx
        .select({ id: projectMembers.id })
        .from(projectMembers)
        .where(
          and(
            eq(projectMembers.id, memberId),
            eq(projectMembers.projectId, project.id),
            eq(projectMembers.userId, found.userId),
          ),
        )
        .limit(1)
      if (!membership) return NOT_FOUND
      if (target.kind !== 'agent') return { ok: false, reason: 'not-an-agent' }
      if (target.disabledAt !== null) return { ok: false, reason: 'user-disabled' }

      const taken = await tx
        .select({ slot: agentTokens.slot })
        .from(agentTokens)
        .where(and(eq(agentTokens.memberId, memberId), isNull(agentTokens.revokedAt)))
      const slot = SLOTS.find((s) => !taken.some((t) => t.slot === s))
      if (slot === undefined) return { ok: false, reason: 'too-many-tokens' }

      const secret = generateToken()
      const prefix = tokenPrefix(secret)
      const [row] = await tx
        .insert(agentTokens)
        .values({
          projectId: project.id,
          memberId,
          slot,
          tokenHash: hashToken(secret),
          displayPrefix: prefix,
          label,
          createdByUserId: actor.id,
        })
        .returning({ id: agentTokens.id, createdAt: agentTokens.createdAt })
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: TOKEN_CREATE,
        targetType: 'agent_token',
        targetId: row!.id,
        projectId: project.id,
        details: { memberId, userId: found.userId, handle: target.handle, label, prefix },
      })
      return {
        ok: true,
        value: { tokenId: row!.id, token: new OneTimeSecret(secret), prefix, label, createdAt: row!.createdAt },
      }
    })
  } catch (error) {
    // A race that slipped past the read: the database refused a second token in a place. (A clash of two random hashes
    // cannot happen in practice, so a duplicate hash is not handled: it is rethrown.)
    const { code, constraint } = dbFailure(error)
    if (code === '23505' && constraint === 'agent_tokens_active_slot_idx') return { ok: false, reason: 'too-many-tokens' }
    throw error
  }
}

// ---------------------------------------------------------------- reading

/**
 * The project's tokens, active and revoked, newest first. Owner only (`forbidden` before `not-found`); an unknown or
 * archived project is `not-found`. Never the hash. Two queries.
 */
export async function listAgentTokens(db: Db, actor: Actor, rawSlug: string): Promise<Result<TokenSummary[]>> {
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
  const rows = await db
    .select({
      tokenId: agentTokens.id,
      memberId: agentTokens.memberId,
      userId: users.id,
      handle: users.handle,
      displayName: users.displayName,
      label: agentTokens.label,
      prefix: agentTokens.displayPrefix,
      createdAt: agentTokens.createdAt,
      lastUsedAt: agentTokens.lastUsedAt,
      expiresAt: agentTokens.expiresAt,
      revokedAt: agentTokens.revokedAt,
      active: sql<boolean>`(${agentTokens.revokedAt} is null and (${agentTokens.expiresAt} is null or ${agentTokens.expiresAt} > now()))`,
    })
    .from(agentTokens)
    .innerJoin(
      projectMembers,
      and(eq(projectMembers.id, agentTokens.memberId), eq(projectMembers.projectId, agentTokens.projectId)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(agentTokens.projectId, project.id))
    .orderBy(desc(agentTokens.createdAt), desc(agentTokens.id))
  return { ok: true, value: rows }
}

// ---------------------------------------------------------------- revoking

/**
 * Revokes a token, in one transaction: 1. re-check the actor; 2. lock the project row (not archived); 3. lock the token row,
 * which must belong to this project (a token of another project is `not-found`); 4. an already revoked token stops here
 * (`changed: false`, nothing written); 5. set `revoked_at` and `revoked_by_user_id`; 6. audit `token.revoke`. It works for a
 * disabled agent's token too: the owner can always stop a token (a token left over from before decision 56, when disabling began to revoke every token, is the case that remains). It takes effect on the agent's next request.
 */
export async function revokeAgentToken(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawTokenId: string,
): Promise<Result<{ changed: boolean }>> {
  const me = await activeActor(db, actor.id)
  if (!me?.isOwner) return FORBIDDEN
  const slug = parseSlug(rawSlug)
  const tokenId = parseId(rawTokenId)
  if (!slug || !tokenId) return NOT_FOUND

  return db.transaction(async (tx): Promise<Result<{ changed: boolean }>> => {
    const again = await activeActor(tx, actor.id)
    if (!again?.isOwner) return FORBIDDEN
    const project = await lockProject(tx, slug)
    if (!project) return NOT_FOUND
    const [token] = await tx
      .select({
        id: agentTokens.id,
        memberId: agentTokens.memberId,
        label: agentTokens.label,
        prefix: agentTokens.displayPrefix,
        revokedAt: agentTokens.revokedAt,
      })
      .from(agentTokens)
      .where(and(eq(agentTokens.id, tokenId), eq(agentTokens.projectId, project.id)))
      .for('no key update')
      .limit(1)
    if (!token) return NOT_FOUND
    if (token.revokedAt !== null) return { ok: true, value: { changed: false } }

    const [holder] = await tx
      .select({ userId: users.id, handle: users.handle })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(eq(projectMembers.id, token.memberId))
      .limit(1)
    await tx
      .update(agentTokens)
      .set({ revokedAt: sql`now()`, revokedByUserId: actor.id })
      .where(eq(agentTokens.id, token.id))
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: TOKEN_REVOKE,
      targetType: 'agent_token',
      targetId: token.id,
      projectId: project.id,
      details: {
        memberId: token.memberId,
        userId: holder!.userId,
        handle: holder!.handle,
        label: token.label,
        prefix: token.prefix,
      },
    })
    return { ok: true, value: { changed: true } }
  })
}
