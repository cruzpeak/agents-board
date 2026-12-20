// Applies pending database migrations in the Vercel PRODUCTION build, before `next build`:
//
//   pnpm migrate:production && pnpm build      (vercel.json, buildCommand)
//
// Preview and development builds only print that they skipped. A production build of `main`
// refuses a database URL that is not the production project's, runs the pinned Supabase CLI
// (dry run, then `db push`), checks the history table, and exits non-zero on any failure or any
// environment it does not recognise, so the build stops and the previous release keeps serving.
// It never prints the connection string. See docs/tech/database.md, "Production". Agents never run
// this against production: the build does.

import path from 'node:path'
import { cancelOnSignals } from '../lib/db/cancel.ts'
import { acquireMigrationLock, checkVerifiedConnection, runMigrations } from '../lib/db/migration-runner.ts'
import { scrub } from '../lib/db/production-migrate.ts'
import { runProductionStep } from '../lib/db/production-step.ts'
import { peekMigrationEnv } from '../lib/env.ts'

const repoRoot = path.resolve(import.meta.dirname, '..')

// A cancelled or terminated build stops the CLI and ends its database session before exiting.
const cancel = cancelOnSignals()

runProductionStep(
  peekMigrationEnv(),
  {
    acquireLock: (url, verifyTls) => acquireMigrationLock(url, undefined, verifyTls),
    checkAppConnection: checkVerifiedConnection,
    run: runMigrations,
    workdir: repoRoot,
    repoRoot,
    caFile: path.join(repoRoot, 'lib', 'db', 'supabase-ca.crt'),
    signal: cancel,
  },
  { log: (line) => console.log(line), error: (line) => console.error(line) },
)
  .then((code) => process.exit(code))
  .catch((error) => {
    // Only reached if the step itself threw outside its own handler.
    const text = error instanceof Error ? error.message : String(error)
    console.error(`Migration step crashed: ${scrub(text, process.env.POSTGRES_URL_NON_POOLING ?? '')}`)
    process.exit(1)
  })
