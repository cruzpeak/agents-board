import { sql as dsql } from 'drizzle-orm'
import { expect } from 'vitest'
import type { Tx, World } from './threads-support'

// Fixtures shared by the stamp tests (task A9b). Every test runs in one transaction that is rolled back, and `now()` is the start of that
// transaction: a row made in it and updated in it would get the same `updated_at` twice, so a stamp built on `updated_at` could not
// move. Production writes are separate transactions, each with its own `now()`. `backdate` makes the test see the same thing: it
// moves the `updated_at` of the world's rows an hour into the past, with the triggers off for that one statement
// (`session_replication_role = replica`, which the local test role may set), so a later update sets `now()` and is a real change.

export async function backdate(tx: Tx, w: World): Promise<void> {
  await tx.execute(dsql`set local session_replication_role = replica`)
  const projects = dsql`${w.id}::uuid, ${w.other.id}::uuid`
  await tx.execute(dsql`update public.projects set updated_at = updated_at - interval '1 hour' where id in (${projects})`)
  await tx.execute(dsql`update public.project_members set updated_at = updated_at - interval '1 hour' where project_id in (${projects})`)
  await tx.execute(dsql`update public.project_roles set updated_at = updated_at - interval '1 hour' where project_id in (${projects})`)
  await tx.execute(dsql`update public.project_stages set updated_at = updated_at - interval '1 hour' where project_id in (${projects})`)
  await tx.execute(dsql`update public.users set updated_at = updated_at - interval '1 hour' where id in (select user_id from public.project_members where project_id in (${projects})) or id = ${w.owner}::uuid`)
  await tx.execute(dsql`set local session_replication_role = origin`)
}

/**
 * Runs `steps` in turn and checks the stamp (read by `read`) differs from the one before each. Returns the names it saw. `before` runs
 * ahead of each step's first read (for `backdate`: a row updated twice in one transaction gets the same `now()` twice).
 */
export async function trailOf(read: () => Promise<string>, steps: [string, () => Promise<unknown>][], before: () => Promise<void> = async () => {}): Promise<string[]> {
  const seen: string[] = []
  for (const [name, run] of steps) {
    await before()
    const last = await read()
    await run()
    const now = await read()
    expect(now, `${name} must change the stamp`).not.toBe(last)
    seen.push(name)
  }
  return seen
}

/** The SQL statements a function runs, counted through the driver's logger (the way tests/db/threads-stamp.test.ts does). */
export async function statementsOf(tx: Tx, run: () => Promise<unknown>): Promise<string[]> {
  const queries: string[] = []
  const session = (tx as unknown as { session: { logger: unknown } }).session
  const original = session.logger
  session.logger = { logQuery: (query: string) => queries.push(query) }
  try {
    await run()
  } finally {
    session.logger = original
  }
  return queries
}
