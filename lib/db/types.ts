import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from './schema'

type Database = PostgresJsDatabase<typeof schema>

/** The Drizzle handle data functions take: the app's client, or a transaction (a test's, for instance). */
export type Db = Pick<Database, 'select' | 'transaction'>

/**
 * The handle inside `db.transaction(...)`. The client itself has no `rollback`, so
 * it does not fit this type: a function that asks for a `Tx` cannot be called outside a transaction.
 */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]
