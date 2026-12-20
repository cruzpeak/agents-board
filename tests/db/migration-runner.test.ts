import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireMigrationLock, endEach, expectedMigrations, runMigrations, type RunOptions } from '../../lib/db/migration-runner'
import { sql as admin, TEST_DATABASE_URL } from './helpers'
import { createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The CLI step of the production build, against a throwaway database on the local stack: the
// same `supabase db push --remote=<url> --yes` the build runs, with the CLI itself applying
// the migrations (the throwaway database holds only the Supabase stubs). The production gate
// (decideMigration) refuses a local URL by design, so it is covered by unit tests instead.

const REPO = path.resolve(import.meta.dirname, '../..')
const ALL = listMigrations()
const VERSIONS = ALL.map((f) => f.split('_')[0]!)
let lines: string[] = []

function options(db: Throwaway, over: Partial<RunOptions> = {}): RunOptions {
  const u = new URL(db.url)
  return { url: db.url, host: u.hostname, port: Number(u.port), workdir: REPO, repoRoot: REPO, log: (l) => lines.push(l), settleMs: 300, ...over }
}

async function query<T>(url: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

const history = (url: string) =>
  query(url, async (sql) => (await sql<{ version: string }[]>`select version from supabase_migrations.schema_migrations order by version`).map((r) => r.version))
const hasTable = (url: string, name: string) =>
  query(url, async (sql) => (await sql`select 1 from information_schema.tables where table_schema = 'public' and table_name = ${name}`).length > 0)

/** A migration that creates a table and then sleeps in the database for `seconds`. */
const slowMigration = (seconds: number) => ({ '29990101000000_slow.sql': `create table public.t_slow (id int);\nselect pg_sleep(${seconds});\n` })

/** Sessions of the throwaway database that are running the slow migration's pg_sleep right now. */
const sleepers = (url: string, seconds: number) =>
  query(url, async (sql) => sql`select pid from pg_stat_activity where query like ${'%pg_sleep(' + seconds + ')%'} and state = 'active' and pid <> pg_backend_pid()`)

/**
 * Waits until the migration is really running in the database (the CLI has started, connected and
 * sent the statement). No fixed delay stands in for that: how long the CLI takes to start depends
 * on the machine. Fails with a clear message if it never runs, so the test does not hang or pass
 * for the wrong reason.
 */
async function waitForMigrationRunning(url: string, seconds: number, limitMs = 90_000): Promise<void> {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) {
    if ((await sleepers(url, seconds)).length > 0) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`The migration (pg_sleep(${seconds})) was not running in the database after ${limitMs} ms: the CLI never got as far as the slow statement.`)
}

/** Runs the migrations, aborts through a signal once the slow migration is running, and returns the result. */
async function runAndAbortWhenRunning(db: Throwaway, workdir: string, seconds: number, whileRunning?: () => Promise<void>) {
  const controller = new AbortController()
  const run = runMigrations(options(db, { workdir, signal: controller.signal }))
  try {
    await waitForMigrationRunning(db.url, seconds)
    await whileRunning?.()
  } finally {
    controller.abort()
  }
  return run
}

const dbs: Throwaway[] = []
const dirs: string[] = []
async function fresh(): Promise<Throwaway> {
  const db = await createThrowawayDatabase([])
  dbs.push(db)
  return db
}

/** A workdir with the real migrations plus the extra files given, and optionally an extra config. */
function workdirWith(extra: Record<string, string>, config = ''): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-migrate-'))
  dirs.push(dir)
  mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true })
  writeFileSync(path.join(dir, 'supabase', 'config.toml'), readFileSync(path.join(REPO, 'supabase', 'config.toml'), 'utf8') + config)
  for (const f of ALL) copyFileSync(path.join(REPO, 'supabase', 'migrations', f), path.join(dir, 'supabase', 'migrations', f))
  for (const [name, body] of Object.entries(extra)) writeFileSync(path.join(dir, 'supabase', 'migrations', name), body)
  return dir
}

/** A stand-in for the CLI binary (the shim honours SUPABASE_CLI_BINARY_OVERRIDE). */
function fakeCli(script: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ao-fakecli-'))
  dirs.push(dir)
  const file = path.join(dir, 'supabase')
  writeFileSync(file, `#!/bin/sh\n${script}\n`)
  chmodSync(file, 0o755)
  return file
}

afterAll(async () => {
  for (const db of dbs) await db.drop()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  await admin.unsafe('drop role if exists ao_leak_test')
  await admin.unsafe('drop role if exists ao_decoy')
  await admin.end()
})

describe('the migration run (CLI, local throwaway database)', () => {
  it('applies every migration with no terminal, records them, and a second run applies nothing', async () => {
    const db = await fresh()
    // No terminal: the test runner's stdin is not a TTY, and the CLI is started with stdin closed.
    expect(process.stdin.isTTY).not.toBe(true)
    lines = []
    const first = await runMigrations(options(db))
    expect(first).toEqual({ ok: true, expected: ALL, applied: ALL })
    expect(await history(db.url)).toEqual(VERSIONS)
    expect(await hasTable(db.url, 'projects')).toBe(true)
    expect(await hasTable(db.url, 'cards')).toBe(true)
    for (const f of ALL) expect(lines.join('\n')).toContain(f)
    expect(lines.join('\n')).not.toContain('postgres:postgres')

    lines = []
    const second = await runMigrations(options(db))
    expect(second).toEqual({ ok: true, expected: ALL, applied: [] })
    expect(lines.join('\n')).toContain('Nothing was applied')
    expect(await history(db.url)).toHaveLength(ALL.length)
  }, 120_000)

  it('applies files whose names the CLI accepts although they are not 14 digits, have a space, or have an empty name', async () => {
    const db = await fresh()
    const workdir = workdirWith({
      '2999_short.sql': 'create table public.t_short (id int);\n',
      '299901010000001_fifteen.sql': 'create table public.t_fifteen (id int);\n',
      '29990102000000_with space.sql': 'create table public.t_space (id int);\n',
      '2998_.sql': 'select 1;\n',
    })
    lines = []
    const result = await runMigrations(options(db, { workdir }))
    expect(result.ok).toBe(true)
    expect(await history(db.url)).toEqual([...VERSIONS, '2998', '2999', '299901010000001', '29990102000000'].sort())
    // The CLI stores the name it derived from the file; an empty name is an empty string.
    const names = await query(db.url, (sql) => sql<{ version: string; name: string }[]>`select version, name from supabase_migrations.schema_migrations where version in ('2998', '29990102000000')`)
    expect(Object.fromEntries(names.map((r) => [r.version, r.name]))).toEqual({ '2998': '', '29990102000000': 'with space' })
    for (const t of ['t_short', 't_fifteen', 't_space']) expect(await hasTable(db.url, t)).toBe(true)
    expect(expectedMigrations(workdir).files.map((f) => f.version)).toContain('2999')
  }, 120_000)

  it('fails when the CLI succeeds but a migration is missing from the history', async () => {
    const db = await fresh()
    // A CLI that does nothing and says nothing, exit 0.
    const result = await runMigrations(options(db, { extraEnv: { SUPABASE_CLI_BINARY_OVERRIDE: fakeCli('exit 0') } }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('not-recorded')
    expect(result.failure.lines.join('\n')).toContain(ALL[0]!)
  }, 60_000)

  it('fails when supabase/config.toml switches migrations off, instead of reporting success', async () => {
    const db = await fresh()
    const workdir = workdirWith({}, '\n[db.migrations]\nenabled = false\n')
    const result = await runMigrations(options(db, { workdir }))
    expect(await history(db.url).catch(() => [])).toEqual([])
    // Either the CLI refuses (non-zero exit) or it does nothing and the history check catches it: never ok.
    expect(result.ok).toBe(false)
  }, 60_000)

  it('refuses a URL with a query parameter or a remote host without TLS, before any CLI call', async () => {
    const db = await fresh()
    await expect(runMigrations(options(db, { url: `${db.url}?supa=base-pooler.x` }))).rejects.toThrow(/query parameter "supa"/)
    await expect(runMigrations(options(db, { url: `${db.url}?host=evil.example.com&sslmode=require` }))).rejects.toThrow(/only sslmode/)
    await expect(runMigrations(options(db, { url: 'postgresql://u:p@aws-0.pooler.supabase.com:5432/postgres' }))).rejects.toThrow(/sslmode=require/)
    await expect(runMigrations(options(db, { url: 'postgresql://u:p@aws-0.pooler.supabase.com:5432/postgres?sslmode=disable' }))).rejects.toThrow(/sslmode=require/)
    expect(await history(db.url).catch(() => [])).toEqual([])
  }, 60_000)

  it('gives the CLI a clean environment, a URL with only sslmode, and no telemetry', async () => {
    const db = await fresh()
    const dump = path.join(mkdtempSync(path.join(tmpdir(), 'ao-dump-')), 'env.txt')
    dirs.push(path.dirname(dump))
    const saved = { ...process.env }
    Object.assign(process.env, { PGSSLMODE: 'disable', PGPASSWORD: 'x', PGSERVICE: 'x', PGHOST: 'evil.example.com', POSTGRES_URL: 'postgresql://a:b@c/d', SUPABASE_ACCESS_TOKEN: 'tok' })
    try {
      await runMigrations(options(db, { extraEnv: { SUPABASE_CLI_BINARY_OVERRIDE: fakeCli(`env > '${dump}'; echo "$@" >> '${dump}'; exit 0`) } }))
    } finally {
      for (const k of ['PGSSLMODE', 'PGPASSWORD', 'PGSERVICE', 'PGHOST', 'POSTGRES_URL', 'SUPABASE_ACCESS_TOKEN']) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
    const text = readFileSync(dump, 'utf8')
    const names = text.split('\n').map((l) => l.split('=')[0])
    expect(names.filter((n) => /^PG[A-Z_]*$/.test(n ?? '') || n === 'POSTGRES_URL' || n === 'SUPABASE_ACCESS_TOKEN')).toEqual([])
    expect(text).toContain('SUPABASE_TELEMETRY_DISABLED=1')
    expect(text).toContain('DO_NOT_TRACK=1')
    expect(text).toMatch(/--remote=postgresql:\/\/[^ ]*\/[a-z0-9_]+(\?sslmode=[a-z-]+)?( |$)/m)
  }, 60_000)

  it('fails with the CLI error, scrubbed, when a statement fails, and keeps the file out of the history', async () => {
    const db = await fresh()
    const workdir = workdirWith({ '29990101000000_bad.sql': 'create table public.t_bad (id int);\nselect 1/0;\n' })
    const result = await runMigrations(options(db, { workdir }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('statement')
    expect(result.failure.lines.join('\n')).toContain('division by zero')
    expect(await history(db.url)).toEqual(VERSIONS)
    expect(await hasTable(db.url, 't_bad')).toBe(false)
  }, 120_000)

  it('refuses to run when the database holds a migration this commit does not have', async () => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    await query(db.url, (sql) => sql`insert into supabase_migrations.schema_migrations (version, name) values ('29990101000000', 'from_the_future')`)
    const result = await runMigrations(options(db))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('history-ahead')
    expect(result.failure.lines.join('\n')).toContain('promote the previous deployment')
  }, 120_000)

  it('names host and port when it cannot connect, and leaves the password out', async () => {
    const result = await runMigrations({
      url: 'postgresql://postgres:p%40ss%2Fw0rd-secret@127.0.0.1:1/postgres',
      host: '127.0.0.1',
      port: 1,
      workdir: REPO,
      repoRoot: REPO,
      log: () => {},
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    const text = result.failure.lines.join('\n')
    expect(result.failure.kind).toBe('connect')
    expect(text).toContain('127.0.0.1:1')
    expect(text).toContain('IPv6 only')
    for (const leak of ['w0rd-secret', 'p%40ss', 'p@ss', 'postgres:p']) expect(text).not.toContain(leak)
  }, 60_000)

  it('names a refused password without printing it', async () => {
    const db = await fresh()
    const u = new URL(db.url)
    u.password = 'wr0ng/pass word'
    const result = await runMigrations(options(db, { url: u.toString() }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    const text = result.failure.lines.join('\n')
    expect(result.failure.kind).toBe('auth')
    for (const leak of ['wr0ng', 'pass word', 'pass%20word']) expect(text).not.toContain(leak)
  }, 60_000)

  it('scrubs the URL out of the CLI output when the CLI itself prints it (a shim that cannot start the binary does)', async () => {
    const db = await fresh()
    await admin.unsafe("drop role if exists ao_leak_test; create role ao_leak_test login password 'p@ss/w0rd secret'")
    const u = new URL(db.url)
    u.username = 'ao_leak_test'
    u.password = 'p@ss/w0rd secret'
    // Reaches the CLI only past the version check, then prints its arguments like the shim's spawn error does.
    const printer = fakeCli('case "$1" in --version) exit 0;; esac; echo "Error: spawn failed spawnargs: [$@]" >&2; exit 3')
    for (const mode of ['dry', 'push']) {
      const script = mode === 'dry' ? printer : fakeCli('case "$1" in --version) exit 0;; esac; case "$*" in *--dry-run*) exit 0;; esac; echo "Error: spawn failed spawnargs: [$@]" >&2; exit 3')
      const result = await runMigrations(options(db, { url: u.toString(), extraEnv: { SUPABASE_CLI_BINARY_OVERRIDE: script } }))
      expect(result.ok).toBe(false)
      if (result.ok) continue
      const text = result.failure.lines.join('\n')
      // The fake did print the URL (so the test would see a leak) ...
      expect(text).toContain('spawnargs')
      // ... and nothing of it is left.
      for (const leak of ['w0rd', encodeURIComponent('p@ss/w0rd secret'), 'p%40ss', 'ao_leak_test', 'p@ss']) expect(text, mode).not.toContain(leak)
    }
  }, 60_000)

  it('stops the CLI and fails when the time limit passes, and says it may still complete', async () => {
    const db = await fresh()
    const started = Date.now()
    const result = await runMigrations(options(db, { dryRunTimeoutMs: 1 }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('timeout')
    expect(result.failure.lines.join('\n')).toContain('may still complete on the server')
    expect(result.failure.lines.join('\n')).not.toMatch(/rolled back/i)
    expect(Date.now() - started).toBeLessThan(30_000)
  }, 60_000)
})

describe('a time-out or a cancel during a running migration', () => {
  // The time-out test needs a limit that the CLI's start-up cannot reach on a slow machine (it is
  // measured from the moment the CLI is started), and a migration that is still sleeping when it
  // passes. The cancel tests do not depend on either: they abort once the migration is running,
  // or from the runner's own log line.
  const TIMEOUT_MS = 10_000
  const TIMEOUT_SLEEP = 60
  const CANCEL_SLEEP = 8

  it('ends the CLI session so the migration does not commit, and says what the history shows', async () => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    const workdir = workdirWith(slowMigration(TIMEOUT_SLEEP))
    lines = []
    const result = await runMigrations(options(db, { workdir, pushTimeoutMs: TIMEOUT_MS }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('timeout')
    const text = result.failure.lines.join('\n')
    expect(text).toContain('Ended 1 database session')
    expect(text).toContain('does not list: 29990101000000_slow.sql')
    expect(lines.join('\n')).toContain('The history does not list')
    // The session that ran the migration is gone, so it can never commit (waiting out the sleep would only prove it slowly).
    expect(await sleepers(db.url, TIMEOUT_SLEEP)).toHaveLength(0)
    expect(await hasTable(db.url, 't_slow')).toBe(false)
    expect(await history(db.url)).toEqual(VERSIONS)
    // The next run applies it (the file is rewritten without the long sleep so the run is short; it was never recorded).
    writeFileSync(path.join(workdir, 'supabase', 'migrations', '29990101000000_slow.sql'), 'create table public.t_slow (id int);\nselect pg_sleep(0.1);\n')
    const again = await runMigrations(options(db, { workdir }))
    expect(again).toMatchObject({ ok: true, applied: ['29990101000000_slow.sql'] })
    expect(await hasTable(db.url, 't_slow')).toBe(true)
  }, 120_000)

  it('does the same when the build is cancelled', async () => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    const workdir = workdirWith(slowMigration(CANCEL_SLEEP))
    const result = await runAndAbortWhenRunning(db, workdir, CANCEL_SLEEP)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('aborted')
    expect(result.failure.lines.join('\n')).toContain('Ended 1 database session')
    await new Promise((r) => setTimeout(r, (CANCEL_SLEEP + 1) * 1000))
    expect(await hasTable(db.url, 't_slow')).toBe(false)
    expect(await history(db.url)).toEqual(VERSIONS)
  }, 120_000)

  // Cancelled before the CLI has a session: nothing to end, and the output says so. Triggered
  // from the runner's own log lines, so it is exact, not a race against a timer.
  it.each([
    ['the dry run', 'Checking pending migrations'],
    ['the push', 'Running db push.'],
  ])('says there was no session to end when the build is cancelled just before %s starts', async (_name, trigger) => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    const workdir = workdirWith(slowMigration(CANCEL_SLEEP))
    const controller = new AbortController()
    const result = await runMigrations(
      options(db, {
        workdir,
        signal: controller.signal,
        log: (l) => {
          if (l.startsWith(trigger)) controller.abort()
        },
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('aborted')
    const text = result.failure.lines.join('\n')
    expect(text).toContain('No session of the CLI was found to end')
    expect(text).not.toContain('Ended')
    expect(text).toContain('does not list: 29990101000000_slow.sql')
    expect(await sleepers(db.url, CANCEL_SLEEP)).toHaveLength(0)
    expect(await hasTable(db.url, 't_slow')).toBe(false)
    expect(await history(db.url)).toEqual(VERSIONS)
  }, 60_000)

  it('reports a migration that did complete before the time-out was acted on', async () => {
    const db = await fresh()
    // The CLI is slow to answer, the work is done: the history afterwards lists the file.
    const workdir = workdirWith({})
    const slowCli = fakeCli(`case "$*" in *--version*) exit 0;; esac; sleep 5`)
    // Apply for real first (history complete), then time out a "CLI" that does nothing.
    expect((await runMigrations(options(db, { workdir }))).ok).toBe(true)
    lines = []
    const result = await runMigrations(options(db, { workdir, pushTimeoutMs: 800, dryRunTimeoutMs: 120_000, extraEnv: { SUPABASE_CLI_BINARY_OVERRIDE: slowCli } }))
    expect(result.ok).toBe(false)
    expect(lines.join('\n')).toContain('The history now lists every migration file of this commit.')
  }, 60_000)
})

describe('the migration folder', () => {
  const refused = async (extra: Record<string, string>, expectText: string) => {
    const db = await fresh()
    const workdir = workdirWith(extra)
    lines = []
    const result = await runMigrations(options(db, { workdir }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('bad-files')
    expect(result.failure.lines.join('\n')).toContain(expectText)
    // Nothing ran: no CLI call, so no history table and no migration.
    expect(await history(db.url).catch(() => 'no table')).toBe('no table')
    expect(lines.join('\n')).not.toContain('Running db push')
  }

  it('fails the build, before anything runs, on a file the CLI would ignore', async () => {
    await refused({ '20261201090000-hyphen.sql': 'create table public.t_hyphen (id int);\n' }, '20261201090000-hyphen.sql')
    await refused({ '20261201090000_upper.SQL': 'create table public.t_upper (id int);\n' }, '20261201090000_upper.SQL')
    await refused({ '20261201090000.sql': 'create table public.t_bare (id int);\n' }, '20261201090000.sql')
  }, 120_000)

  it('fails the build on a stray file that is not SQL', async () => {
    await refused({ 'notes.txt': 'hello\n' }, 'notes.txt')
    await refused({ '.keep': '' }, '.keep')
  }, 120_000)

  it('fails the build when two files share a version', async () => {
    await refused({ '20261124120000_other.sql': 'select 1;\n' }, 'already used by')
  }, 60_000)

  it('lists the CLI pattern exactly (empty names allowed, case-sensitive)', () => {
    const dir = workdirWith({ '2999_.sql': 'select 1;\n', '3000_Name With Space.sql': 'select 1;\n' })
    const { files, problems } = expectedMigrations(dir)
    expect(problems).toEqual([])
    expect(files.find((f) => f.version === '2999')).toMatchObject({ name: '' })
    expect(files.find((f) => f.version === '3000')).toMatchObject({ name: 'Name With Space' })
  })

  it('fails when a recorded version is reused by a file with another name', async () => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    // Same version as the board migration, another name: the CLI sees the version as applied and does nothing.
    const dir = workdirWith({})
    rmSync(path.join(dir, 'supabase', 'migrations', ALL[1]!))
    writeFileSync(path.join(dir, 'supabase', 'migrations', `${VERSIONS[1]}_renamed.sql`), 'create table public.t_renamed (id int);\n')
    const result = await runMigrations(options(db, { workdir: dir }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.kind).toBe('not-recorded')
    expect(result.failure.lines.join('\n')).toContain(`${VERSIONS[1]}_renamed.sql`)
    expect(await hasTable(db.url, 't_renamed')).toBe(false)
  }, 120_000)
})

describe('ending the CLI sessions', () => {
  const CLI_NAME = '@effect/sql-pg'
  async function decoy(url: string, applicationName: string, role?: { user: string; password: string }): Promise<postgres.Sql> {
    const u = new URL(url)
    if (role) {
      u.username = role.user
      u.password = role.password
    }
    const sql = postgres(u.toString(), { prepare: false, max: 1, onnotice: () => {}, connection: { application_name: applicationName } })
    await sql`select 1`
    return sql
  }
  const alive = async (sql: postgres.Sql) => {
    try {
      await sql`select 1`
      return true
    } catch {
      return false
    }
  }

  it('ends only the CLI session of this run, and spares every look-alike', async () => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    await admin.unsafe("drop role if exists ao_decoy; create role ao_decoy login password 'decoy'")
    const workdir = workdirWith(slowMigration(8))
    const opened: Record<string, postgres.Sql> = {}
    // Same name, same database, same role, but opened before the run began.
    opened.before = await decoy(db.url, CLI_NAME)
    await new Promise((r) => setTimeout(r, 100))
    lines = []
    // The other look-alikes are opened while the migration is running, then the build is cancelled.
    const result = await runAndAbortWhenRunning(db, workdir, 8, async () => {
      opened.otherDatabase = await decoy(TEST_DATABASE_URL, CLI_NAME)
      opened.otherName = await decoy(db.url, 'some-other-application')
      opened.otherRole = await decoy(db.url, CLI_NAME, { user: 'ao_decoy', password: 'decoy' })
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(Object.keys(opened).sort()).toEqual(['before', 'otherDatabase', 'otherName', 'otherRole'])
    expect(result.failure.lines.join('\n')).toContain('Ended 1 database session(s) of the CLI.')
    expect(result.failure.lines.join('\n')).not.toContain('Could not end')
    for (const [name, sql] of Object.entries(opened)) expect(await alive(sql), name).toBe(true)
    for (const sql of Object.values(opened)) await sql.end({ timeout: 2 })
    await new Promise((r) => setTimeout(r, 8000))
    expect(await hasTable(db.url, 't_slow')).toBe(false)
  }, 120_000)

  it('counts the sessions it could not end and goes on with the rest, in either order', async () => {
    for (const order of [[1, 2, 3], [3, 2, 1]]) {
      const tried: number[] = []
      const result = await endEach(order, async (pid) => {
        tried.push(pid)
        if (pid === 2) throw new Error('must be a superuser to terminate superuser process')
        if (pid === 3) return false
        return true
      })
      expect(tried).toEqual(order)
      expect(result).toEqual({ found: 3, ended: 1, failed: 2 })
    }
    expect(await endEach([], async () => true)).toEqual({ found: 0, ended: 0, failed: 0 })
  })
})

describe('a cancelled build (the real signal handlers)', () => {
  it('exits non-zero on SIGTERM, leaves no CLI process, and the migration does not commit', async () => {
    const db = await fresh()
    expect((await runMigrations(options(db))).ok).toBe(true)
    const workdir = workdirWith({ '29990101000000_slow.sql': 'create table public.t_cancel (id int);\nselect pg_sleep(10);\n' })
    const child = spawn(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(REPO, 'tests/db/support/cancel-harness.ts')], {
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', HARNESS_URL: db.url, HARNESS_WORKDIR: workdir, HARNESS_REPO: REPO },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (c: Buffer) => (out += c.toString()))
    child.stderr.on('data', (c: Buffer) => (out += c.toString()))
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))

    // Wait until the slow statement is running in the database.
    let running = false
    for (let i = 0; i < 60 && !running; i++) {
      await new Promise((r) => setTimeout(r, 500))
      running = (await query(db.url, (sql) => sql`select 1 from pg_stat_activity where query like '%pg_sleep(10)%' and pid <> pg_backend_pid()`)).length > 0
    }
    expect(running, out).toBe(true)
    const sent = Date.now()
    child.kill('SIGTERM')
    const end = await Promise.race([exited, new Promise<'late'>((r) => setTimeout(() => r('late'), 25_000))])
    expect(end, out).not.toBe('late')
    if (end === 'late') return
    expect(Date.now() - sent).toBeLessThan(25_000)
    expect(end.code, out).toBe(1)
    expect(out).toContain('Ended 1 database session(s) of the CLI.')

    // No CLI process left (its command line names the unique work directory).
    let left = ''
    try {
      left = execFileSync('pgrep', ['-f', workdir], { encoding: 'utf8' })
    } catch {
      left = ''
    }
    expect(left.trim()).toBe('')
    // The statement would have finished by now if the session had not been ended.
    await new Promise((r) => setTimeout(r, 11_000))
    expect(await hasTable(db.url, 't_cancel')).toBe(false)
    expect(await history(db.url)).toEqual(VERSIONS)
  }, 120_000)
})

describe('the migration lock', () => {
  it('makes a second build wait, and lets it in once the first is done', async () => {
    const db = await fresh()
    const first = await acquireMigrationLock(db.url, 5000)
    await expect(acquireMigrationLock(db.url, 400)).rejects.toMatchObject({ code: '57014' })
    await first.release()
    const third = await acquireMigrationLock(db.url, 5000)
    await third.release()
  }, 60_000)
})
