import { eq } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { users } from '@/lib/db/schema'

// Only what pages need. Never the Auth user object.
export type CurrentUser = {
  id: string
  displayName: string
  handle: string
  isOwner: boolean
}

export type Lookup = { status: 'ok'; user: CurrentUser } | { status: 'no-access' }

type Db = Pick<PostgresJsDatabase<Record<string, unknown>>, 'select'>

/**
 * Finds the app's own `users` row for a verified Auth user id.
 * A missing row, or one with `disabled_at` set, gives no access.
 */
export async function lookupUserByAuthId(db: Db, authUserId: string): Promise<Lookup> {
  const [row] = await db
    .select({
      id: users.id,
      displayName: users.displayName,
      handle: users.handle,
      isOwner: users.isOwner,
      disabledAt: users.disabledAt,
    })
    .from(users)
    .where(eq(users.authUserId, authUserId))
    .limit(1)
  if (!row || row.disabledAt !== null) return { status: 'no-access' }
  return {
    status: 'ok',
    user: { id: row.id, displayName: row.displayName, handle: row.handle, isOwner: row.isOwner },
  }
}
