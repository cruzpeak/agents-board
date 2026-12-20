import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { withDatabaseName } from '../support/local-stack-check'
import { TEST_DATABASE_URL } from './helpers'

// Tests that must COMMIT (races between real connections) run in a database made for the run,
// inside the local stack's Postgres, and never in the main database. Dropping the database is
// the whole cleanup, so no row, trigger or function is ever left in the main one, even when the
// run is killed. A killed run leaves its database behind; a later run drops it once it is
// more than ten minutes old (so two runs at once do not drop each other's database).

const PREFIX = 'agents_board_race_'
const MIGRATIONS = path.resolve(import.meta.dirname, '../../supabase/migrations')

// The minimum of what Supabase provides that the migration needs: the `auth` schema with a
// `users` table to point at (the roles anon, authenticated and service_role exist cluster-wide).
const STUBS = `
  create schema auth;
  create table auth.users (id uuid primary key, aud text, role text, email text);
`

export type Throwaway = { url: string; name: string; drop: () => Promise<void> }

/** Runs a statement whose identifier Postgres quotes itself (`format('%I')`), never by string interpolation. */
async function runDdl(admin: postgres.Sql, template: string, identifier: string): Promise<void> {
  const [row] = await admin<{ stmt: string }[]>`select format(${template}::text, ${identifier}::text) as stmt`
  await admin.unsafe(row!.stmt)
}

const NAME = /^agents_board_race_\d+_([0-9a-z]+)$/
/** A leftover is only dropped when it is older than this, so a run in progress elsewhere is left alone. */
export const STALE_AFTER_MS = 10 * 60 * 1000

/** True for a throwaway database name made more than `STALE_AFTER_MS` before `now`. Any other name is never stale. */
export function isStaleThrowawayName(name: string, now: number): boolean {
  const made = NAME.exec(name)?.[1]
  return made !== undefined && now - parseInt(made, 36) > STALE_AFTER_MS
}

/**
 * Drops throwaway databases left by killed runs and older than STALE_AFTER_MS. The prefix is
 * matched literally (`_` is a wildcard in `like`), names are quoted by Postgres (`%I`), and a
 * database made by a run still in progress is left alone.
 */
export async function dropLeftoverThrowawayDatabases(admin: postgres.Sql, now = Date.now()): Promise<string[]> {
  const rows = await admin<{ datname: string; stmt: string }[]>`
    select datname, format('drop database if exists %I with (force)', datname) as stmt
    from pg_database where starts_with(datname, ${PREFIX})`
  const stale = rows.filter((r) => isStaleThrowawayName(r.datname, now))
  for (const r of stale) await admin.unsafe(r.stmt)
  return stale.map((r) => r.datname)
}

export function listMigrations(): string[] {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
}

/** Applies one migration file (by name) to the database at `url`. */
export async function applyMigration(url: string, file: string): Promise<void> {
  const db = postgres(url, { prepare: false, max: 1, onnotice: () => {} })
  try {
    await db.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
  } finally {
    await db.end()
  }
}

/**
 * Drops leftovers of earlier runs, then creates a database with the migrations applied.
 * `migrations` names the files to apply, in order; the default is all of them.
 */
export async function createThrowawayDatabase(migrations: string[] = listMigrations()): Promise<Throwaway> {
  const admin = postgres(TEST_DATABASE_URL, { prepare: false, max: 1, onnotice: () => {} })
  const name = `${PREFIX}${process.pid}_${Date.now().toString(36)}`
  try {
    await dropLeftoverThrowawayDatabases(admin)
    await runDdl(admin, 'create database %I', name)
  } finally {
    await admin.end()
  }
  const url = withDatabaseName(TEST_DATABASE_URL, name)
  const setup = postgres(url, { prepare: false, max: 1, onnotice: () => {} })
  try {
    await setup.unsafe(STUBS)
    for (const file of migrations) {
      await setup.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    }
  } finally {
    await setup.end()
  }
  const drop = async () => {
    const again = postgres(TEST_DATABASE_URL, { prepare: false, max: 1, onnotice: () => {} })
    try {
      await runDdl(again, 'drop database if exists %I with (force)', name)
    } finally {
      await again.end()
    }
  }
  return { url, name, drop }
}
