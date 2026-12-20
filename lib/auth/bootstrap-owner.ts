import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { authFailureReason, databaseFailure, type AuthFailureReason, type DatabaseFailure } from './failure-reasons.ts'

// Database step of scripts/create-user.ts. No `@/` imports: Node runs the
// script directly, without the bundler's path aliases.

type Db = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export async function ownerExists(db: Db): Promise<boolean> {
  const rows = await db.execute(sql`select 1 from public.users where is_owner limit 1`)
  return rows.length > 0
}

export type AuthAdmin = {
  createUser(email: string, password: string): Promise<string>
  deleteUser(id: string): Promise<void>
}

export type CreateOwnerResult =
  | { ok: true; id: string; handle: string }
  | {
      ok: false
      stage: 'auth' | 'database'
      authUserRemoved: boolean
      /** Auth stage only: status, code and policy words (safe to print, never the raw message). */
      reason?: AuthFailureReason
      /** Database stage only: the error code and a redacted one-line description (no query parameters, no stack). */
      database?: DatabaseFailure
    }

/**
 * Creates the Auth account, then the board user and audit row. If the
 * database step fails, the Auth account just created is removed again.
 * Errors are reduced before they are returned: Auth to a status, code, class
 * name and reason words; the database to its code and a description redacted
 * with `deps.secrets` (host, user, password from the URL; omit it and the
 * description has no message at all). Raw errors never leave this function,
 * because their messages can carry query parameters.
 */
export async function createOwner(
  deps: { admin: AuthAdmin; db: Db; secrets?: string[] | null },
  input: { email: string; password: string; displayName: string; handle: string },
): Promise<CreateOwnerResult> {
  let authUserId: string
  try {
    authUserId = await deps.admin.createUser(input.email, input.password)
  } catch (error) {
    return { ok: false, stage: 'auth', authUserRemoved: false, reason: authFailureReason(error) }
  }
  try {
    const row = await insertFirstOwner(deps.db, {
      authUserId,
      displayName: input.displayName,
      handle: input.handle,
    })
    return { ok: true, ...row }
  } catch (error) {
    let removed = false
    try {
      await deps.admin.deleteUser(authUserId)
      removed = true
    } catch {
      removed = false
    }
    return { ok: false, stage: 'database', authUserRemoved: removed, database: databaseFailure(error, deps.secrets ?? null) }
  }
}

/**
 * Inserts the first owner and its audit row in one statement (the one in
 * docs/tech/database.md, plus `returning` so the caller gets the id). The first
 * owner is its own actor because audit_log.actor_user_id is NOT NULL.
 * Fails if an owner exists (unique index) or any users rule is broken.
 */
export async function insertFirstOwner(
  db: Db,
  input: { authUserId: string; displayName: string; handle: string },
): Promise<{ id: string; handle: string }> {
  const rows = await db.execute<{ id: string }>(sql`
    with new_owner as (
      insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
      values ('human', ${input.authUserId}, ${input.displayName}, ${input.handle}, true)
      returning id
    )
    insert into public.audit_log (actor_user_id, action, target_type, target_id, details)
    select id, 'user.bootstrap_owner', 'user', id, '{}'::jsonb from new_owner
    returning actor_user_id as id`)
  const row = rows[0]
  if (!row) throw new Error('Owner insert returned no row')
  return { id: row.id, handle: input.handle }
}
