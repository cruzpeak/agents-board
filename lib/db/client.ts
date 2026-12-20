import 'server-only'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { getDatabaseEnv } from '@/lib/env'
import { buildConnectionConfig } from './connection'
import * as schema from './schema'

type Sql = ReturnType<typeof postgres>
type Db = ReturnType<typeof drizzle<typeof schema>>

// Kept on globalThis so Next dev hot reload reuses one pool instead of opening
// a new one on every module reload.
const globalForDb = globalThis as unknown as { __agentsOfficeDb?: { sql: Sql; db: Db } }

/** The shared Drizzle client. Created on first use, so importing it never needs a URL. */
export function getDb(): Db {
  if (!globalForDb.__agentsOfficeDb) {
    const env = getDatabaseEnv()
    const { url, ssl } = buildConnectionConfig(env.POSTGRES_URL, { verify: env.DB_TLS_VERIFY })
    const sql = postgres(url, {
      ssl,
      prepare: false, // required by the transaction pooler
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
    })
    globalForDb.__agentsOfficeDb = { sql, db: drizzle(sql, { schema }) }
  }
  return globalForDb.__agentsOfficeDb.db
}
