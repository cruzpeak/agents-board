// Runs the pinned Supabase CLI against one database: a dry run (for the log only), then
// `db push`, then a check of the history table over our own connection. Used by
// scripts/migrate-production.ts (production build) and by tests/db/migration-runner.test.ts
// (a throwaway database on the local stack). Never prints the URL: all CLI output is scrubbed.
//
// What decides success is not the CLI's text but (1) its exit code and (2) the history table:
// every migration file the CLI would read must be listed in supabase_migrations.schema_migrations
// afterwards. A pending migration therefore cannot be skipped silently.

import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import postgres from 'postgres'
import { buildConnectionConfig } from './connection.ts'
import { explainFailure, migrationNames, scrub, type Failure, type FailureKind } from './production-migrate.ts'

export const DRY_RUN_TIMEOUT_MS = 2 * 60 * 1000
export const PUSH_TIMEOUT_MS = 5 * 60 * 1000
export const LOCK_WAIT_MS = 6 * 60 * 1000

export type RunOptions = {
  /**
   * The database URL, passed to the CLI as --remote. Never logged. Must have no query other than
   * `sslmode`, and a host that is not local must say `sslmode=require` or stricter: in production
   * it comes from `decideMigration`, which builds it that way.
   */
  url: string
  /** Other forms of the URL to remove from output (the variable as it was set). */
  secretUrls?: string[]
  host: string
  port: number
  /** The directory that holds `supabase/`. */
  workdir: string
  /** The repository root, where node_modules/supabase lives. */
  repoRoot: string
  log: (line: string) => void
  dryRunTimeoutMs?: number
  pushTimeoutMs?: number
  /** Cancels the run: the CLI is stopped and its session ended (SIGTERM or SIGINT of the build). */
  signal?: AbortSignal
  /** Extra environment for the CLI. Tests only. */
  extraEnv?: Record<string, string>
  /** How long to wait after ending the session before reading the history again. */
  settleMs?: number
  /**
   * DB_TLS_VERIFY is on: this module's own connections (history, server time, ending sessions) verify
   * the server certificate against the Supabase roots, and the CLI URL must say `sslmode=verify-full`
   * with `sslrootcert` equal to `caFile`.
   */
  verifyTls?: boolean
  /** The absolute path of lib/db/supabase-ca.crt, the only `sslrootcert` the CLI URL may carry. */
  caFile?: string
}

export type RunResult =
  | { ok: true; expected: string[]; applied: string[] }
  | { ok: false; failure: Failure }

export type CliResult = { code: number | null; timedOut: boolean; aborted: boolean; spawnError: boolean; output: string }

/**
 * The CLI's own pattern for a migration file name (read from the pinned binary, case-sensitive):
 * the version is the digits before the first underscore, the name is everything up to `.sql`
 * (it may be empty). The CLI stores both in the history table.
 */
const MIGRATION_FILE = /^([0-9]+)_(.*)\.sql$/

export type MigrationFile = { file: string; version: string; name: string }

/**
 * The migration files the CLI will read, and what is wrong with the folder: any entry that does
 * not match the CLI's pattern (the CLI would ignore it silently, so a typo in a file name would
 * deploy code without its migration) and any version used by two files. No other entry is allowed.
 */
export function expectedMigrations(workdir: string): { files: MigrationFile[]; problems: string[] } {
  const names = readdirSync(path.join(workdir, 'supabase', 'migrations')).sort()
  const files: MigrationFile[] = []
  const problems: string[] = []
  for (const file of names) {
    const m = MIGRATION_FILE.exec(file)
    if (m?.[1] !== undefined && m[2] !== undefined) files.push({ file, version: m[1], name: m[2] })
    else problems.push(`${file}: the name must match ^[0-9]+_.*\\.sql$ (digits, underscore, name, lower-case .sql); the CLI would ignore this entry. No other entry is allowed in supabase/migrations.`)
  }
  const seen = new Map<string, string>()
  for (const f of files) {
    const other = seen.get(f.version)
    if (other !== undefined) problems.push(`${f.file}: the version ${f.version} is already used by ${other}.`)
    else seen.set(f.version, f.file)
  }
  return { files, problems }
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/**
 * Refuses a URL that could reach the CLI in a weak shape: a query other than `sslmode`, or a
 * remote host without TLS. The local test path passes a plain URL to a local host; in production
 * nothing reaches here except what `decideMigration` built.
 */
export function assertCliUrl(raw: string, opts: { verifyTls?: boolean | undefined; caFile?: string | undefined } = {}): URL {
  const u = new URL(raw)
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error('The migration URL is not a postgres URL.')
  for (const key of u.searchParams.keys()) {
    if (key === 'sslrootcert' && opts.caFile !== undefined && u.searchParams.get('sslmode') === 'verify-full' && u.searchParams.get(key) === opts.caFile) continue
    if (key !== 'sslmode') throw new Error(`The migration URL has the query parameter "${key}"; only sslmode is allowed.`)
  }
  if (opts.verifyTls) {
    // Verification on: nothing weaker than verify-full against the committed file, for any host.
    if (u.searchParams.get('sslmode') !== 'verify-full' || opts.caFile === undefined || u.searchParams.get('sslrootcert') !== opts.caFile) {
      throw new Error('With DB_TLS_VERIFY on, the migration URL must say sslmode=verify-full and sslrootcert=<the committed CA file>.')
    }
  }
  if (!LOCAL_HOSTS.has(u.hostname)) {
    const mode = u.searchParams.get('sslmode')
    if (mode !== 'require' && mode !== 'verify-ca' && mode !== 'verify-full') throw new Error('The migration URL for a remote host must say sslmode=require or stricter.')
  }
  return u
}

function cliPath(repoRoot: string): string {
  return path.join(repoRoot, 'node_modules', 'supabase', 'dist', 'supabase.js')
}

function cliEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Nothing from the build's environment may steer the CLI: libpq-style variables (PGHOST, PGSSLMODE,
  // PGPASSWORD, PGSERVICE, ...), the app's own URLs, a token, a binary override.
  for (const key of Object.keys(env)) {
    if (/^PG[A-Z_]*$/.test(key) || key.startsWith('POSTGRES_')) delete env[key]
  }
  for (const key of ['SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD', 'SUPABASE_CLI_BINARY_OVERRIDE']) delete env[key]
  // Nothing may change which authorities the CLI trusts or whether it verifies. While DB_TLS_VERIFY is
  // off this matters only when the URL says verify-ca or verify-full: the CLI then verifies against
  // the system authorities, and Bun honours NODE_EXTRA_CA_CERTS. With `require` it changes nothing.
  for (const key of ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SUPABASE_CA_SKIP_VERIFY', 'SUPABASE_SSL_DEBUG']) delete env[key]
  Object.assign(env, extra)
  env.NO_COLOR = '1'
  env.SUPABASE_YES = '1'
  // The CLI sends analytics to a third party.
  env.SUPABASE_TELEMETRY_DISABLED = '1'
  env.DO_NOT_TRACK = '1'
  return env
}

/**
 * One CLI call: no shell, stdin closed (no prompt can wait for an answer), its own process
 * group so a timeout or a cancel stops the shim and the binary behind it. Output is captured.
 */
export function runCli(opts: RunOptions, args: string[], timeoutMs: number): Promise<CliResult> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve({ code: null, timedOut: false, aborted: true, spawnError: false, output: '' })
    // The CLI is a Bun binary and reads `.env` files and `bunfig.toml` from its working directory.
    // It runs in a fresh empty directory (`--workdir` already points at the repository), so nothing
    // beside the repository can add environment or configuration after cliEnv has cleaned it.
    let cwd: string | undefined
    // The directory is removed on every path, and removing it can never keep the promise from settling.
    const removeCwd = () => {
      if (cwd === undefined) return
      try {
        rmSync(cwd, { recursive: true, force: true })
      } catch {
        // A leftover empty directory in the temp folder is harmless; a build that never finishes is not.
      }
    }
    let child: ReturnType<typeof spawn>
    try {
      cwd = mkdtempSync(path.join(tmpdir(), 'ao-cli-'))
      child = spawn(process.execPath, [cliPath(opts.repoRoot), ...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cliEnv(opts.extraEnv),
        detached: true,
      })
    } catch {
      // spawn (or the temp directory) failed synchronously: report it like a CLI that cannot start.
      removeCwd()
      return resolve({ code: null, timedOut: false, aborted: false, spawnError: true, output: '' })
    }
    let output = ''
    let timedOut = false
    let aborted = false
    let spawnError = false
    const take = (chunk: Buffer) => {
      output += chunk.toString('utf8')
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal)
      } catch {
        // Already gone.
      }
    }
    let hardKill: NodeJS.Timeout | undefined
    const stop = () => {
      kill('SIGTERM')
      hardKill = setTimeout(() => kill('SIGKILL'), 3000)
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      stop()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const done = (code: number | null) => {
      removeCwd()
      clearTimeout(timer)
      if (hardKill) clearTimeout(hardKill)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ code, timedOut, aborted, spawnError, output })
    }
    child.on('error', () => {
      spawnError = true
      done(null)
    })
    child.on('close', (code) => done(code))
  })
}

async function withClient<T>(url: string, verifyTls: boolean, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const config = buildConnectionConfig(url, { verify: verifyTls })
  const sql = postgres(config.url, { ssl: config.ssl, prepare: false, max: 1, connect_timeout: 15, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {})
  }
}

type HistoryRow = { version: string; name: string }

/** The CLI's history table: version and the name it derived from the file. A missing table (nothing ever applied) is an empty list. */
async function readHistory(url: string, verifyTls: boolean): Promise<HistoryRow[]> {
  return withClient(url, verifyTls, async (sql) => {
    try {
      const rows = await sql<{ version: string; name: string | null }[]>`select version, name from supabase_migrations.schema_migrations`
      return rows.map((r) => ({ version: r.version, name: r.name ?? '' }))
    } catch (error) {
      if ((error as { code?: string }).code === '42P01' || (error as { code?: string }).code === '3F000') return []
      throw error
    }
  })
}

/**
 * The name the pinned CLI (3.3.0) gives its own sessions: it replaces any `application_name` in
 * the URL, so a session cannot be tagged from here. See `endCliSessions`.
 */
const CLI_APPLICATION_NAME = '@effect/sql-pg'

/** The database server's clock, as an ISO string. */
async function serverNow(url: string, verifyTls: boolean): Promise<string> {
  return withClient(url, verifyTls, async (sql) => {
    const [row] = await sql<{ now: string }[]>`select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as now`
    return row!.now
  })
}

export type EndResult = { found: number; ended: number; failed: number }

/**
 * Ends each session in its own call with its own error handling: one that cannot be ended (a
 * session of another role, one that vanished) is counted as failed and does not stop the others.
 */
export async function endEach(pids: number[], terminate: (pid: number) => Promise<boolean>): Promise<EndResult> {
  let ended = 0
  let failed = 0
  for (const pid of pids) {
    try {
      if (await terminate(pid)) ended++
      else failed++
    } catch {
      failed++
    }
  }
  return { found: pids.length, ended, failed }
}

/**
 * Ends the CLI's server sessions (best effort): same database, same role as this connection,
 * `application_name` of the CLI, opened after `since`. This build holds the migration lock, so no
 * other CLI should be running; the app's own connections have another name or another role.
 * Returns null when it could not even list them.
 */
async function endCliSessions(url: string, since: string, verifyTls: boolean): Promise<EndResult | null> {
  try {
    return await withClient(url, verifyTls, async (sql) => {
      const rows = await sql<{ pid: number }[]>`
        select pid from pg_stat_activity
        where pid <> pg_backend_pid() and datname = current_database() and usename = current_user
          and application_name = ${CLI_APPLICATION_NAME} and backend_start >= ${since}::timestamptz
        order by pid`
      return endEach(
        rows.map((r) => r.pid),
        async (pid) => {
          const [row] = await sql<{ ended: boolean }[]>`select pg_terminate_backend(${pid}) as ended`
          return row?.ended === true
        },
      )
    })
  } catch {
    return null
  }
}

/** True when the history has this file: its version and its name. A file reused under a recorded version, or renamed, is not there. */
const recorded = (history: HistoryRow[], f: MigrationFile) => history.some((h) => h.version === f.version && h.name === f.name)

/** What the build knows when its own connection failed before the CLI ran: nothing was changed. */
export const NOTHING_CHANGED_BEFORE_CLI = 'Nothing was changed: the build stopped before the CLI ran.'
/** After `db push` finished: the migrations were probably applied, so nothing can be said about the schema. */
export const HISTORY_UNREADABLE_AFTER_PUSH =
  'The CLI finished `db push`, but the history table could not be read afterwards, so whether every migration was applied is unknown. Check supabase_migrations.schema_migrations in the production database before redeploying.'

/** `notes` say what is known at the call site; the text never claims more. */
export function connectionFailure(error: unknown, opts: RunOptions, notes: string[]): Failure {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: string }).code ?? ''
  return explainFailure(null, scrub(`${code} ${message}`, [opts.url, ...(opts.secretUrls ?? [])]), opts, notes, { verifyTls: opts.verifyTls === true })
}

/** Dry run (log only), then always `db push`, then verify the history. The CLI's exit code and the history decide. */
export async function runMigrations(opts: RunOptions): Promise<RunResult> {
  const secrets = [opts.url, ...(opts.secretUrls ?? [])]
  const clean = (t: string) => scrub(t, secrets)
  const verifyTls = opts.verifyTls === true
  const base = assertCliUrl(opts.url, { verifyTls, caFile: opts.caFile })
  const common = ['--agent', 'no', '--workdir', opts.workdir, '--remote=' + base.toString(), '--yes']

  // Before anything runs: an entry the CLI would ignore, or two files with one version, fails the build.
  const { files, problems } = expectedMigrations(opts.workdir)
  if (problems.length > 0) return { ok: false, failure: explainFailure('bad-files', '', opts, problems) }

  // The binary comes from an optional per-platform package; say so early if it is missing.
  const version = await runCli(opts, ['--version', '--agent', 'no'], 30_000)
  if (version.code !== 0) {
    const missing = version.spawnError || version.timedOut || /No matching Supabase CLI binary/.test(version.output)
    return { ok: false, failure: explainFailure(missing ? 'cli-missing' : null, clean(version.output), opts, [], { verifyTls }) }
  }

  let before: HistoryRow[]
  let startedAt: string
  try {
    startedAt = await serverNow(opts.url, verifyTls)
    before = await readHistory(opts.url, verifyTls)
  } catch (error) {
    return { ok: false, failure: connectionFailure(error, opts, [NOTHING_CHANGED_BEFORE_CLI]) }
  }

  // After a time-out or a cancel: end the CLI's session, then say what the history shows.
  const afterInterruption = async (result: CliResult): Promise<RunResult> => {
    const ended = await endCliSessions(opts.url, startedAt, verifyTls)
    const notes: string[] = []
    if (ended === null) notes.push('Could not look for the CLI session from this build.')
    else if (ended.found === 0) notes.push('No session of the CLI was found to end (it may already be gone, or the pooler hides its sessions from this connection).')
    else {
      notes.push(`Ended ${ended.ended} database session(s) of the CLI.`)
      if (ended.failed > 0) notes.push(`Could not end ${ended.failed} session(s) that looked like the CLI's.`)
    }
    await new Promise((r) => setTimeout(r, opts.settleMs ?? 2000))
    try {
      const now = await readHistory(opts.url, verifyTls)
      const missing = files.filter((f) => !recorded(now, f)).map((f) => f.file)
      notes.push(missing.length === 0 ? 'The history now lists every migration file of this commit.' : `The history does not list: ${missing.join(', ')}.`)
    } catch {
      notes.push('Could not read the history afterwards.')
    }
    for (const n of notes) opts.log(n)
    return { ok: false, failure: explainFailure(result.aborted ? 'aborted' : 'timeout', clean(result.output), opts, notes, { verifyTls }) }
  }

  opts.log(`Checking pending migrations on ${opts.host}:${opts.port} (dry run, for the log only).`)
  const dry = await runCli(opts, ['db', 'push', '--dry-run', ...common], opts.dryRunTimeoutMs ?? DRY_RUN_TIMEOUT_MS)
  if (dry.timedOut || dry.aborted) return afterInterruption(dry)
  if (dry.code !== 0) {
    const kind: FailureKind | null = dry.spawnError ? 'cli-missing' : null
    return { ok: false, failure: explainFailure(kind, clean(dry.output), opts, ['Nothing was changed: this was the dry run.'], { verifyTls }) }
  }
  const listed = migrationNames(clean(dry.output))
  const pending = listed.length > 0 ? listed : files.filter((f) => !recorded(before, f)).map((f) => f.file)
  if (pending.length === 0) opts.log('No pending migrations according to the history table and the dry run.')
  else {
    opts.log(`Pending migrations (${pending.length}):`)
    for (const name of pending) opts.log(`  ${name}`)
  }

  // Always push: with nothing pending it is a no-op, and what is pending is never decided by parsing text.
  opts.log('Running db push.')
  const push = await runCli(opts, ['db', 'push', ...common], opts.pushTimeoutMs ?? PUSH_TIMEOUT_MS)
  if (push.timedOut || push.aborted) return afterInterruption(push)
  if (push.code !== 0) {
    const kind: FailureKind | null = push.spawnError ? 'cli-missing' : null
    return { ok: false, failure: explainFailure(kind, clean(push.output), opts, [], { verifyTls }) }
  }

  let after: HistoryRow[]
  try {
    after = await readHistory(opts.url, verifyTls)
  } catch (error) {
    return { ok: false, failure: connectionFailure(error, opts, [HISTORY_UNREADABLE_AFTER_PUSH]) }
  }
  const missing = files.filter((f) => !recorded(after, f)).map((f) => f.file)
  if (missing.length > 0) {
    return { ok: false, failure: explainFailure('not-recorded', clean(push.output), opts, [`Not in the history: ${missing.join(', ')}.`], { verifyTls }) }
  }
  const applied = files.filter((f) => !recorded(before, f)).map((f) => f.file)
  if (applied.length === 0) opts.log('Nothing was applied. Every migration file of this commit is in the history.')
  else {
    opts.log(`Applied migrations (${applied.length}):`)
    for (const name of applied) opts.log(`  ${name}`)
  }
  return { ok: true, expected: files.map((f) => f.file), applied }
}

/**
 * Two production builds at once take turns: a session-level advisory lock on the target
 * database, held while the CLI runs and released when the connection closes (also if this
 * process dies). Waits up to `waitMs`; a time-out throws the driver's error (SQLSTATE 57014),
 * which the caller scrubs.
 */
export async function acquireMigrationLock(url: string, waitMs = LOCK_WAIT_MS, verifyTls = false): Promise<{ release: () => Promise<void> }> {
  const config = buildConnectionConfig(url, { verify: verifyTls })
  const client = postgres(config.url, {
    ssl: config.ssl,
    prepare: false,
    max: 1,
    connect_timeout: 15,
    onnotice: () => {},
    connection: { application_name: 'ao-migrate-lock' },
  })
  try {
    await client.unsafe(`set statement_timeout = ${Math.floor(waitMs)}`)
    // The key keeps the app's old name on purpose: a release and the one before it must take
    // the same lock, or two builds could migrate at once.
    await client`select pg_advisory_lock(hashtextextended('agents-office:migrations', 0))`
    await client.unsafe('set statement_timeout = 0')
  } catch (error) {
    await client.end({ timeout: 2 }).catch(() => {})
    throw error
  }
  return { release: () => client.end({ timeout: 5 }).catch(() => {}) }
}

/**
 * Connects with certificate verification (always on, whatever the switch says; the caller only asks
 * when DB_TLS_VERIFY is on) and runs `select 1`. Throws the driver's error on any failure, with no
 * retry and no fallback. Used by the build to prove the app's own URL verifies before release.
 */
export async function checkVerifiedConnection(url: string): Promise<void> {
  await withClient(url, true, async (sql) => {
    await sql`select 1`
  })
}
