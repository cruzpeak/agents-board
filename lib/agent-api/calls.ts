import 'server-only'
import { and, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { agentApiWrites, agentTokens, projectMembers, projects, users } from '@/lib/db/schema'
import type { Db, Tx } from '@/lib/db/types'
import { KEY_TTL_HOURS, WRITES_PER_HOUR, WRITES_PER_MINUTE } from './limits'

// The database side of a write (specs/features/agents.md, "The call log and the lock order"): the re-check of the token under locks, the
// idempotency store, the exact rate count and the call log. All of it runs inside the write transaction of `write-frame.ts`,
// except `ratePrecheck`'s unlocked read. Statement order matters: see `lockForWrite`.

const TTL = sql.raw(`interval '${KEY_TTL_HOURS} hours'`)

/**
 * The re-check of the authentication, inside the write transaction, as THREE statements in this order (each a fresh statement
 * after the previous lock, so READ COMMITTED sees what committed while it waited):
 *   1. the agent's user row `for no key update`, the mode a disable takes (a disable only locks the projects where the agent is an
 *      approver, so the project lock alone would not order a disable before a write). The SAME mode on purpose: requests for
 *      conflicting row locks queue in order, so a write that starts after a queued disable waits behind it and is then refused.
 *      With `for share` a new write passed a queued disable and could hold it off for as long as writes overlapped;
 *   2. the project row `for no key update` (the lock every card and thread write takes first; an archive updates this row);
 *   3. the token row `for share of` it (a revocation takes the project, then this row `for no key update`).
 * The order is the members lock order (user, then project) with the token last. False when any row is gone: revoked, expired,
 * disabled, archived, or the membership removed. Only the token row is locked, never the membership.
 */
export async function lockForWrite(tx: Tx, agent: AgentContext): Promise<boolean> {
  const user = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, agent.actor.id), eq(users.kind, 'agent'), isNull(users.disabledAt)))
    .for('no key update')
  if (user.length === 0) return false

  const project = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, agent.projectId), isNull(projects.archivedAt)))
    .for('no key update')
  if (project.length === 0) return false

  const token = await tx
    .select({ id: agentTokens.id })
    .from(agentTokens)
    .innerJoin(projectMembers, and(eq(projectMembers.id, agentTokens.memberId), eq(projectMembers.projectId, agentTokens.projectId)))
    .where(
      and(
        eq(agentTokens.id, agent.tokenId),
        eq(agentTokens.memberId, agent.memberId),
        eq(agentTokens.projectId, agent.projectId),
        isNull(agentTokens.revokedAt),
        // The real clock, not the transaction's start: a token that expires while this write waited on a lock is refused. (Key expiry
        // and the key lookup stay on `now()`, which they must agree on with each other.)
        or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, sql`clock_timestamp()`)),
      ),
    )
    .for('share', { of: agentTokens })
  return token.length > 0
}

/**
 * Clears the key, the hash and the answer of this membership's rows older than 24 hours (the row stays as the log). Bookkeeping,
 * like `last_used_at`: not audited. Runs under the project lock, so it never races a lookup.
 */
export async function expireKeys(tx: Tx, memberId: string): Promise<void> {
  await tx
    .update(agentApiWrites)
    .set({ idempotencyKey: null, requestHash: null, response: null })
    .where(and(eq(agentApiWrites.memberId, memberId), isNotNull(agentApiWrites.idempotencyKey), lte(agentApiWrites.createdAt, sql`now() - ${TTL}`)))
}

export type PriorCall = { status: number; requestHash: string; response: Record<string, unknown> }

/** The live answer stored under this key for this membership (the scope of a key), or null. */
export async function findCall(db: Pick<Db, 'select'>, memberId: string, key: string): Promise<PriorCall | null> {
  const [row] = await db
    .select({ status: agentApiWrites.status, requestHash: agentApiWrites.requestHash, response: agentApiWrites.response })
    .from(agentApiWrites)
    .where(and(eq(agentApiWrites.memberId, memberId), eq(agentApiWrites.idempotencyKey, key), gt(agentApiWrites.createdAt, sql`now() - ${TTL}`)))
    .limit(1)
  if (!row || row.requestHash === null || row.response === null) return null
  return { status: row.status, requestHash: row.requestHash, response: row.response }
}

export type RateState = { ok: true } | { ok: false; retryAfter: number }

/**
 * A token's writes of the last minute and the last hour, from the call log (a row is a write that counts). Over either limit:
 * the whole seconds until the oldest counted row leaves its window, the larger when both are full. Reads no lock; inside the
 * write transaction it is exact because every write of the token holds the project lock.
 */
export async function rateWindow(db: Pick<Db, 'select'>, tokenId: string): Promise<RateState> {
  const inMinute = sql`${agentApiWrites.createdAt} > now() - interval '1 minute'`
  const [r] = await db
    .select({
      minute: sql<number>`(count(*) filter (where ${inMinute}))::int`,
      hour: sql<number>`count(*)::int`,
      minuteWait: sql<number | null>`ceil(extract(epoch from (min(${agentApiWrites.createdAt}) filter (where ${inMinute}) + interval '60 seconds' - now())))::int`,
      hourWait: sql<number | null>`ceil(extract(epoch from (min(${agentApiWrites.createdAt}) + interval '3600 seconds' - now())))::int`,
    })
    .from(agentApiWrites)
    .where(and(eq(agentApiWrites.tokenId, tokenId), gt(agentApiWrites.createdAt, sql`now() - interval '1 hour'`)))
  const waits: number[] = []
  if ((r?.minute ?? 0) >= WRITES_PER_MINUTE) waits.push(r?.minuteWait ?? 60)
  if ((r?.hour ?? 0) >= WRITES_PER_HOUR) waits.push(r?.hourWait ?? 3600)
  return waits.length === 0 ? { ok: true } : { ok: false, retryAfter: Math.max(1, ...waits) }
}

export type CallRecord = {
  agent: AgentContext
  /** `rest` or, from task A10, `mcp`. Required: there is no default. */
  via: 'rest' | 'mcp'
  operation: string
  status: number
  cardNumber: number | null
  entryNumber: number | null
  key: string
  requestHash: string
  response: Record<string, unknown>
}

/**
 * The call log row, with the key, the hash and the answer. Never the request body, the token or its hash. Returns the answer as
 * the database stores it (jsonb reorders object keys), so the first answer and every replay are the same bytes.
 */
export async function recordCall(tx: Tx, call: CallRecord): Promise<Record<string, unknown>> {
  const [row] = await tx
    .insert(agentApiWrites)
    .values({
      projectId: call.agent.projectId,
      userId: call.agent.actor.id,
      memberId: call.agent.memberId,
      tokenId: call.agent.tokenId,
      via: call.via,
      operation: call.operation,
      status: call.status,
      cardNumber: call.cardNumber,
      entryNumber: call.entryNumber,
      idempotencyKey: call.key,
      requestHash: call.requestHash,
      response: call.response,
    })
    .returning({ response: agentApiWrites.response })
  return row!.response!
}

/** True when Postgres gave up a wait: a lock timeout (55P03) or a statement timeout (57014). Lives in `lib/db/timeout.ts` (the `me` read uses it too). */
export { isDbTimeout } from '@/lib/db/timeout'

/** True for the unique index on (member, live key) refusing an insert: two calls with one key that did not serialize. A backstop. */
export function isKeyRace(error: unknown): boolean {
  let e: unknown = error
  for (let i = 0; i < 5 && e && typeof e === 'object'; i++) {
    const err = e as { code?: unknown; constraint_name?: unknown; cause?: unknown }
    if (typeof err.code === 'string') return err.code === '23505' && err.constraint_name === 'agent_api_writes_member_key_key'
    e = err.cause
  }
  return false
}
