import { sql } from 'drizzle-orm'
import type { Db } from './types'

/**
 * Runs one read in a read-only transaction with a short `statement_timeout` that lives only inside it (`set_config(..., true)` is
 * `set local`): a read that runs over the bound is cancelled by the database (code 57014) and the error reaches the caller, and the
 * setting is gone when the transaction ends, so it never leaks onto the pooled connection. For reads a page can do without (the
 * header's count). The handle given to `run` is the transaction's, usable wherever a `Db` is.
 */
// Why this is not `inReadTransaction` (lib/agent-api/frame.ts, task A8d): that one is the agent API's read frame. It runs at REPEATABLE
// READ (one snapshot for several statements), also sets a lock timeout and an idle-in-transaction limit, always rolls back through
// a private `ReadDone` and turns a cut connection into `ReadCut` for the frame's 503. None of that belongs to a page's one count, and
// pages and `lib/db` may not import `lib/agent-api` (`tests/lint-boundaries.test.ts`). Moving the shared part down would change
// what the agent API's reads do (their isolation, their settings) for no gain here, so the two stay apart: this is the small one,
// a read-only transaction with a local `statement_timeout`. `isDbTimeout` (lib/db/timeout.ts) is the shared test for "the database gave up".
export async function withReadTimeout<T>(db: Db, ms: number, run: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', ${`${Math.max(1, Math.floor(ms))}ms`}, true)`)
      return run(tx as unknown as Db)
    },
    { accessMode: 'read only' },
  )
}
