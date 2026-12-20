import { sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { withReadTimeout } from '@/lib/db/read-timeout'
import { COUNT_TIMEOUT_MS } from '@/lib/notifications/limits'
import { sql } from './helpers'
import { db } from './threads-support'

// The header's count runs in a read-only transaction with a statement_timeout of its own (task A9): a read over the bound is cancelled
// by the database (57014) and the setting does not outlive the transaction. Real connection, no mocks.

afterAll(async () => {
  await sql.end()
})

type Show = { statement_timeout: string }

describe('withReadTimeout', () => {
  it('cancels a read that runs over the bound with the database\'s own error (57014), and the page-level fallback is the caller\'s', async () => {
    const started = Date.now()
    const failure = await withReadTimeout(db, 100, (tx) => (tx as unknown as typeof db).execute(dsql`select pg_sleep(5)`)).then(
      () => null,
      (e: { cause?: { code?: string }; code?: string }) => e,
    )
    expect(failure).not.toBeNull()
    expect(failure!.cause?.code ?? failure!.code).toBe('57014')
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('the setting does not outlive the transaction: the same pool then shows no timeout, in a read that succeeds and in one that failed', async () => {
    const before = await sql<Show[]>`show statement_timeout`
    expect(before[0]!.statement_timeout).toBe('0')
    const inside = await withReadTimeout(db, 1500, async (tx) => (await (tx as unknown as typeof db).execute<Show>(dsql`show statement_timeout`))[0]!.statement_timeout)
    expect(inside).toBe('1500ms')
    await withReadTimeout(db, 50, (tx) => (tx as unknown as typeof db).execute(dsql`select pg_sleep(2)`)).catch(() => undefined)
    // Both pool connections are checked, so the one that ran the transaction is among them.
    const after = await Promise.all([sql<Show[]>`show statement_timeout`, sql<Show[]>`show statement_timeout`])
    for (const rows of after) expect(rows[0]!.statement_timeout).toBe('0')
  })

  it('is read only: a write inside is refused', async () => {
    const failure = await withReadTimeout(db, 1000, (tx) => (tx as unknown as typeof db).execute(dsql`create temp table a9_nope (x int)`)).then(
      () => null,
      (e: { cause?: { code?: string }; code?: string }) => e,
    )
    expect(failure).not.toBeNull()
    expect(failure!.cause?.code ?? failure!.code).toBe('25006')
  })

  it('the header\'s bound is two seconds', () => {
    expect(COUNT_TIMEOUT_MS).toBe(2000)
  })
})
