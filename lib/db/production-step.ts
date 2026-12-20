// The production migration step as a function with its collaborators injected, so the wiring
// (skip, fail closed, the lock, the exit code) is tested without a database or a CLI.
// scripts/migrate-production.ts calls it with the real ones.

import { secretsFromUrl, describeDbError } from './connection.ts'
import { decideMigration, explainFailure, scrub, TLS_FAILURE, type FailureKind, type MigrationEnv } from './production-migrate.ts'
import type { RunOptions, RunResult } from './migration-runner.ts'

export type StepDeps = {
  acquireLock: (url: string, verifyTls: boolean) => Promise<{ release: () => Promise<void> }>
  /** Connects to the app's own URL (POSTGRES_URL) with verification and runs `select 1`; throws on any failure. Called only when DB_TLS_VERIFY is on. */
  checkAppConnection?: (url: string) => Promise<void>
  /** The absolute path of lib/db/supabase-ca.crt. */
  caFile?: string
  run: (options: RunOptions) => Promise<RunResult>
  workdir: string
  repoRoot: string
  signal?: AbortSignal
}

export type StepIo = { log: (line: string) => void; error: (line: string) => void }

/** Returns the process exit code: 0 to go on with the build, 1 to stop it. */
export async function runProductionStep(env: MigrationEnv, deps: StepDeps, io: StepIo): Promise<number> {
  const decision = decideMigration(env, deps.caFile !== undefined ? { caFile: deps.caFile } : {})
  if (decision.action === 'skip') {
    io.log(decision.message)
    return 0
  }
  if (decision.action === 'fail') {
    io.error(decision.message)
    return 1
  }
  const secrets = [decision.url, decision.originalUrl]
  try {
    io.log(`Production build: applying migrations to the database at ${decision.host}:${decision.port} (project ${decision.projectRef}).`)
    io.log(
      decision.verifyTls
        ? 'Database certificate check: on (verify-full against lib/db/supabase-ca.crt).'
        : 'Database certificate check: off (DB_TLS_VERIFY is not 1; encrypted, certificate not verified).',
    )
    if (decision.verifyTls) {
      // The runtime must verify too: prove the app's own pooler passes before this release can go live.
      const appUrl = env.POSTGRES_URL
      if (appUrl === undefined || appUrl.trim() === '') {
        io.error('Build refused: DB_TLS_VERIFY=1 but POSTGRES_URL (the app\'s transaction pooler) is missing or empty in the Production environment. Nothing was changed; the previous release keeps serving.')
        return 1
      }
      try {
        if (!deps.checkAppConnection) throw new Error('no app connection check was given')
        await deps.checkAppConnection(appUrl.trim())
      } catch (error) {
        const line = describeDbError(error, secretsFromUrl(appUrl.trim()))
        const text = scrub(line, [appUrl.trim(), ...secrets])
        io.error('Build refused: POSTGRES_URL (the app\'s transaction pooler) could not be reached with certificate verification (DB_TLS_VERIFY=1).')
        io.error(`  ${text}`)
        io.error('Nothing was changed; the previous release keeps serving. Run pnpm db:tls-check locally to see why; to deploy without the check set DB_TLS_VERIFY=0 in Vercel Production and redeploy.')
        return 1
      }
      io.log('The app database connection (POSTGRES_URL) verified.')
    }
    let lock: { release: () => Promise<void> }
    try {
      io.log('Taking the migration lock (waits if another production build is migrating).')
      lock = await deps.acquireLock(decision.url, decision.verifyTls)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = (error as { code?: string }).code ?? ''
      const text = scrub(`${code} ${message}`, secrets)
      // 57014 is the statement time-out that bounds the wait for the lock.
      const kind: FailureKind =
        code === '57014' || /57014|statement timeout/i.test(text)
          ? 'lock-timeout'
          : /28P01|28000|password authentication/i.test(text)
            ? 'auth'
            : decision.verifyTls && (TLS_FAILURE.test(text) || TLS_FAILURE.test(code))
              ? 'tls'
              : 'connect'
      const notes = kind === 'tls' ? ['Nothing was changed: the migration lock was not taken.'] : []
      for (const line of explainFailure(kind, kind === 'lock-timeout' ? '' : text, decision, notes).lines) io.error(line)
      return 1
    }
    try {
      const result = await deps.run({
        url: decision.url,
        secretUrls: [decision.originalUrl],
        host: decision.host,
        port: decision.port,
        workdir: deps.workdir,
        repoRoot: deps.repoRoot,
        log: io.log,
        verifyTls: decision.verifyTls,
        ...(decision.verifyTls && deps.caFile !== undefined ? { caFile: deps.caFile } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
      if (!result.ok) {
        for (const line of result.failure.lines) io.error(line)
        return 1
      }
      io.log('Migrations done. Continuing with the build.')
      return 0
    } finally {
      await lock.release()
    }
  } catch (error) {
    // An unexpected error: its text may carry the URL, so scrub it before it is printed.
    const text = error instanceof Error ? error.message : String(error)
    io.error(`Migration step crashed: ${scrub(text, secrets)}`)
    return 1
  }
}
