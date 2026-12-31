import 'server-only'
import { timingSafeEqual } from 'node:crypto'
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { unstable_rethrow } from 'next/navigation'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { getDb } from '@/lib/db/client'
import { agentTokens, projectMembers, projects, users } from '@/lib/db/schema'
import type { Db, Tx } from '@/lib/db/types'
import { peekDatabaseUrl } from '@/lib/env'
import { unauthorizedResponse, unavailableResponse } from './responses'
import { hashToken, parseBearer } from './token'

// How an agent's request is authenticated (specs/features/agents.md, "Authenticating a request"). It reads ONE thing, the
// `Authorization` header: no cookie, no query string, no body, no other header, so the browser's sign-in can never
// stand in for it. This is the agent side only: nothing here may import the cookie session (eslint.config.mjs keeps the
// two apart), and nothing under `app/(app)` may import this.

/** The handle authentication needs: the app's client, or a transaction (a test's). `Db` plus `update`, for `last_used_at`. */
export type AuthDb = Pick<Db, 'select'> & Pick<Tx, 'update'>

/** Who an authenticated request is. Nothing about rights: those are read from the database by each data function. */
export type AgentContext = {
  /** The agent's `users.id`. Fits `Actor` of `lib/projects/data.ts`. */
  actor: { id: string }
  projectId: string
  slug: string
  tokenId: string
  memberId: string
}

/** The one refusal: unknown, revoked, expired, a disabled agent, a person, an archived project, a removed membership, or a bad header all look the same. */
export type AuthResult = { ok: true; context: AgentContext } | { ok: false; reason: 'unauthorized' }

/** `last_used_at` moves at most once in this long. */
const LAST_USED_EVERY_MS = 60_000

/**
 * One log line for a failed database call during authentication. The database's message could hold anything the driver
 * echoed back, so the credential and its hash are removed first (as secrets, before the message is shortened), then any
 * token-, hash- or long-secret-shaped text that is left.
 */
export function describeAuthFailure(error: unknown, authorization: string | null): string {
  const credential = parseBearer(authorization)
  const secrets = secretsFromUrl(peekDatabaseUrl())
  const own = credential ? [credential, hashToken(credential)] : []
  const line = describeDbError(error, secrets === null ? null : [...secrets, ...own])
  return line
    .replace(/aoa_[A-Za-z0-9_-]+/g, '[token]')
    .replace(/\b[0-9a-f]{64}\b/g, '[hash]')
    .replace(/[A-Za-z0-9_-]{40,}/g, '[secret]')
}

/**
 * Looks the token up and answers who it is. The header is parsed first, and anything that is not exactly `Bearer <token>`
 * is refused with NO database query. Then ONE query joins token, membership, user and project, with every condition in
 * its `where` (not revoked, not expired, the user is an agent and not disabled, the project is not archived), so every
 * failure takes the same path and the same time. A database error is thrown, not turned into `unauthorized`.
 */
export async function authenticateToken(db: AuthDb, authorization: string | null): Promise<AuthResult> {
  const token = parseBearer(authorization)
  if (token === null) return { ok: false, reason: 'unauthorized' }
  const hash = hashToken(token)

  const [row] = await db
    .select({
      tokenId: agentTokens.id,
      tokenHash: agentTokens.tokenHash,
      lastUsedAt: agentTokens.lastUsedAt,
      memberId: projectMembers.id,
      userId: users.id,
      projectId: projects.id,
      slug: projects.slug,
    })
    .from(agentTokens)
    .innerJoin(
      projectMembers,
      and(eq(projectMembers.id, agentTokens.memberId), eq(projectMembers.projectId, agentTokens.projectId)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .innerJoin(projects, eq(projects.id, agentTokens.projectId))
    .where(
      and(
        eq(agentTokens.tokenHash, hash),
        isNull(agentTokens.revokedAt),
        or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, sql`now()`)),
        eq(users.kind, 'agent'),
        isNull(users.disabledAt),
        isNull(projects.archivedAt),
      ),
    )
    .limit(1)
  if (!row) return { ok: false, reason: 'unauthorized' }

  // Belt and braces: the lookup was by this hash, so the stored one is equal. A difference cannot happen; if it ever did, refuse.
  const stored = Buffer.from(row.tokenHash, 'hex')
  const computed = Buffer.from(hash, 'hex')
  if (stored.length !== computed.length || !timingSafeEqual(stored, computed)) return { ok: false, reason: 'unauthorized' }

  // Bookkeeping, at most once a minute, outside any transaction. Not audited (it is not a change by a person) and never
  // a reason to refuse the request: a failure is logged as one redacted line.
  if (row.lastUsedAt === null || Date.now() - row.lastUsedAt.getTime() >= LAST_USED_EVERY_MS) {
    try {
      await touchLastUsed(db, row.tokenId)
    } catch (error) {
      console.error(`agent token last-used update failed: ${describeAuthFailure(error, authorization)}`)
    }
  }

  return {
    ok: true,
    context: {
      actor: { id: row.userId },
      projectId: row.projectId,
      slug: row.slug,
      tokenId: row.tokenId,
      memberId: row.memberId,
    },
  }
}

/**
 * The bookkeeping of `last_used_at`: at most once a minute, and never on a revoked token. The lookup above saw the token unrevoked,
 * but a revocation may commit before this UPDATE runs; under READ COMMITTED an UPDATE that waited on the revoking transaction
 * re-checks its `where` on the new row version, so `revoked_at is null` here makes a revocation that committed first always win
 * and the time never lands after `revoked_at`.
 */
export async function touchLastUsed(db: Pick<Tx, 'update'>, tokenId: string): Promise<void> {
  await db
    .update(agentTokens)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(agentTokens.id, tokenId),
        isNull(agentTokens.revokedAt),
        or(isNull(agentTokens.lastUsedAt), lt(agentTokens.lastUsedAt, sql`now() - interval '1 minute'`)),
      ),
    )
}

export type RequestAuth = { ok: true; context: AgentContext } | { ok: false; response: Response }

/**
 * `authenticateAgent` with the database handle passed in (the route and the tests share it). 401 for a bad or unknown
 * token; 503 when the database fails, so an outage does not look like a revoked token. Neither echoes anything.
 */
export async function authenticateWith(db: AuthDb, request: Request): Promise<RequestAuth> {
  const authorization = request.headers.get('authorization')
  try {
    const result = await authenticateToken(db, authorization)
    return result.ok ? result : { ok: false, response: unauthorizedResponse() }
  } catch (error) {
    // Next's own control-flow errors must go through.
    unstable_rethrow(error)
    console.error(`agent auth failed: ${describeAuthFailure(error, authorization)}`)
    return { ok: false, response: unavailableResponse() }
  }
}

/**
 * Every API and MCP route calls this FIRST, before it reads a parameter or a body (AGENTS.md). The route guard
 * (proxy.ts) does not run for `/api/v1/` and `/api/mcp`, so this is the only check.
 */
export function authenticateAgent(request: Request): Promise<RequestAuth> {
  return authenticateWith(getDb(), request)
}
