import { randomUUID } from 'node:crypto'
import { sql as dsql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { withReadTimeout } from '@/lib/db/read-timeout'
import { isDbTimeout } from '@/lib/db/timeout'
import { decisionsStamp, projectStamp } from '@/lib/threads/data'
import { bulkItems, nworld } from './notifications-support'
import { sql } from './helpers'
import { O, db, inRollback } from './threads-support'

// What one poll costs (task A9b): the loaders of `lib/live/loaders.ts` run for real against the local database, with only the sign-in check
// and the database handle replaced. One poll is one read-only transaction that reads the stamp and each header count exactly once.

const user = vi.hoisted(() => ({ id: '' }))
vi.mock('@/lib/auth/dal', () => ({ requireUser: async () => user }))
vi.mock('@/lib/db/client', async () => {
  const { db } = await import('./threads-support')
  return { getDb: () => db }
})
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))

const { loadDecisionsLive, loadInboxLive } = await import('@/lib/live/loaders')

beforeEach(() => {
  // An id no row has: every statement runs, none finds anything, and nothing in the shared database is read by a name.
  user.id = randomUUID()
})

afterAll(async () => {
  await sql.end()
})

/** The statements the driver ran while `run` ran, in order. */
async function logged(run: () => Promise<unknown>): Promise<string[]> {
  const queries: string[] = []
  // A transaction makes its own session from the options of the handle's session, so the logger goes there too.
  const session = (db as unknown as { session: { logger: unknown; options: { logger?: unknown } } }).session
  const original = { logger: session.logger, option: session.options.logger }
  const logger = { logQuery: (query: string) => queries.push(query) }
  session.logger = logger
  session.options.logger = logger
  try {
    await run()
  } finally {
    session.logger = original.logger
    session.options.logger = original.option
  }
  return queries
}

describe('one poll', () => {
  it.each([
    ['the Decisions page', () => loadDecisionsLive()],
    ['the inbox page', () => loadInboxLive()],
  ])('%s reads the stamp, the Inbox count and the Decisions count once each, after the one set_config of the bound', async (_name, run) => {
    const queries = await logged(run)
    const real = queries.filter((q) => !/^\s*(begin|commit|rollback|set transaction)\b/i.test(q))
    expect(real[0], 'the bound comes first').toMatch(/set_config\('statement_timeout'/)
    expect(real).toHaveLength(4)
    const counts = real.filter((q) => /count\(\*\)/i.test(q))
    // The Inbox count reads `notifications`, the Decisions count `card_entries`: one statement each, and the stamp is neither.
    expect(counts.filter((q) => /"notifications"/.test(q))).toHaveLength(1)
    expect(counts.filter((q) => /"card_entries"/.test(q) && !/"notifications"/.test(q))).toHaveLength(1)
  })

  it('answers the shapes the pages compare: a hex stamp and `forYou` (the count of an unknown user is 0.0)', async () => {
    const decisions = await loadDecisionsLive()
    expect(decisions).toMatchObject({ ok: true, value: { forYou: '0.0' } })
    if (decisions.ok) expect(decisions.value.stamp).toMatch(/^[0-9a-f]+$/)
    const inbox = await loadInboxLive()
    expect(inbox).toMatchObject({ ok: true, value: { forYou: '0.0' } })
  })
})

describe('the bound of a stamp read', () => {
  it('a stamp read over its bound is cancelled by the database (57014), here with 30,000 rows to read and a bound of 1 ms', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await bulkItems(tx, w, w.card, w.owner, 30_000)
      await tx.execute(dsql`select set_config('statement_timeout', '1ms', true)`)
      const failure = await projectStamp(tx, O(w), w.slug).then(
        () => null,
        (e: unknown) => e,
      )
      expect(failure, 'the project stamp reads every entry of the project').not.toBeNull()
      expect(isDbTimeout(failure)).toBe(true)
    })
  })

  it('withReadTimeout runs a stamp read in a read-only transaction under the bound it was given', async () => {
    const shown = await withReadTimeout(db, 2000, async (tx) => {
      const [row] = await (tx as unknown as typeof db).execute<{ statement_timeout: string; transaction_read_only: string }>(
        dsql`select current_setting('statement_timeout') as statement_timeout, current_setting('transaction_read_only') as transaction_read_only`,
      )
      return row
    })
    expect(shown).toEqual({ statement_timeout: '2s', transaction_read_only: 'on' })
    // The decisions stamp is a read: it runs inside.
    const stamp = await withReadTimeout(db, 2000, (tx) => decisionsStamp(tx, { id: randomUUID() }))
    expect(stamp.stamp).toMatch(/^[0-9a-f]{32}$/)
  })
})
