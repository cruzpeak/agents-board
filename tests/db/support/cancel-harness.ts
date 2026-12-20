// Test harness (tests/db/migration-runner.test.ts): the runner with the same signal wiring as
// scripts/migrate-production.ts (lib/db/cancel.ts), against a database given in the environment.
// The production gate refuses a local URL, so the script itself cannot be pointed at a throwaway
// database; this runs everything below the gate. Exit code: 0 ok, 1 failed or cancelled.

import { cancelOnSignals } from '../../../lib/db/cancel.ts'
import { runMigrations } from '../../../lib/db/migration-runner.ts'

const url = process.env.HARNESS_URL
const workdir = process.env.HARNESS_WORKDIR
const repoRoot = process.env.HARNESS_REPO
if (!url || !workdir || !repoRoot) throw new Error('HARNESS_URL, HARNESS_WORKDIR and HARNESS_REPO are required')

const u = new URL(url)
const signal = cancelOnSignals()
console.log('harness started')
runMigrations({ url, host: u.hostname, port: Number(u.port), workdir, repoRoot, log: (l) => console.log(l), signal, settleMs: 300 })
  .then((result) => {
    if (!result.ok) for (const line of result.failure.lines) console.error(line)
    process.exit(result.ok ? 0 : 1)
  })
  .catch((error) => {
    console.error(`harness crashed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
