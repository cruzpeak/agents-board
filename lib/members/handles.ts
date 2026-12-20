import { eq, sql } from 'drizzle-orm'
import { projectRoles, users } from '@/lib/db/schema'
import type { Db, Tx } from '@/lib/db/types'

// A tag like `@developer` must never be ambiguous between a role and a user, so a
// handle may not equal the key of any role in any project, and a role key may not
// equal any handle. The two checks are mirrors; each feature that creates the thing
// calls its own. Neither is a database rule (no schema change in this task), so
// they are checked inside the transaction that creates the row.

type Reader = Pick<Db, 'select'>

/**
 * Key of the transaction-scoped advisory lock that serializes "a handle is created" against
 * "a role key is created". The rule has no database constraint behind it, so the two checks
 * would otherwise race (each sees the other's row only after it commits).
 *
 * Whoever creates a role (the future "add a custom role" feature) MUST take this same lock
 * with `lockHandleRoleKeyNamespace`, inside its transaction and before calling
 * `roleKeyMatchesAnyHandle`. Lock order: the project row first, then this lock.
 */
export const HANDLE_ROLE_KEY_LOCK = 7_240_001

/** Takes the advisory lock above until the end of the transaction. */
export async function lockHandleRoleKeyNamespace(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${HANDLE_ROLE_KEY_LOCK})`)
}

/** True when some role (archived ones too, in any project) has this key. Used when a handle is created. */
export async function handleMatchesAnyRoleKey(db: Reader, handle: string): Promise<boolean> {
  const rows = await db.select({ one: sql<number>`1` }).from(projectRoles).where(eq(projectRoles.key, handle)).limit(1)
  return rows.length > 0
}

/**
 * The mirror, for the future "add a custom role" feature: true when some user already has this
 * handle. Call it after `lockHandleRoleKeyNamespace(tx)`, or it races with `addAgent`.
 */
export async function roleKeyMatchesAnyHandle(db: Reader, key: string): Promise<boolean> {
  const rows = await db.select({ one: sql<number>`1` }).from(users).where(eq(users.handle, key)).limit(1)
  return rows.length > 0
}
