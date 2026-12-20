// The pure part of the production migration step (scripts/migrate-production.ts): whether to
// run, against what, how to keep the connection string out of the log, and what a failure
// means. No environment access and no process spawning here, so it is unit tested without a
// database. See docs/tech/database.md, "Production".

import { parseTlsSwitch, TLS_SWITCH_MESSAGE } from './connection.ts'

/** The Supabase project that production is. Not a secret. Both URLs must belong to it. */
export const EXPECTED_PROJECT_REF = 'nqryqlxoqrwrybthkltj'

export type MigrationEnv = {
  VERCEL_ENV?: string | undefined
  VERCEL_GIT_COMMIT_REF?: string | undefined
  VERCEL_GIT_COMMIT_SHA?: string | undefined
  POSTGRES_URL_NON_POOLING?: string | undefined
  NEXT_PUBLIC_SUPABASE_URL?: string | undefined
  /** The app's own URL (transaction pooler); checked at build only when DB_TLS_VERIFY is on. */
  POSTGRES_URL?: string | undefined
  DB_TLS_VERIFY?: string | undefined
}

export type MigrationDecision =
  | { action: 'skip'; message: string }
  | { action: 'fail'; message: string }
  | {
      action: 'run'
      /** The URL given to the CLI, built from the parts of the variable: scheme, user, password, host, port, database and `sslmode` only. */
      url: string
      /** The variable as it was set. Used only to scrub output. */
      originalUrl: string
      host: string
      port: number
      projectRef: string
      /** DB_TLS_VERIFY is on: the CLI URL says verify-full against the committed Supabase CA. */
      verifyTls: boolean
    }

const fail = (message: string): MigrationDecision => ({ action: 'fail', message })

/** The transaction pooler: no prepared statements, no session state, not for migrations. */
const TRANSACTION_POOLER_PORT = 6543

const HOST_SHAPE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/

/**
 * The decision for one build, from its environment. Fails closed: it skips only when
 * `VERCEL_ENV` is exactly `preview` or `development`, runs only for exactly `production`, and
 * fails for anything else (including unset, which is what a project that does not expose
 * system environment variables looks like). Messages name variables and shapes, never values.
 */
export function decideMigration(env: MigrationEnv, opts: { caFile?: string } = {}): MigrationDecision {
  // First of all, before the preview skip: a bad value fails every build, so a release never carries one.
  const tls = parseTlsSwitch(env.DB_TLS_VERIFY)
  if (tls === 'invalid') return fail(`Build refused: ${TLS_SWITCH_MESSAGE}. Fix it in the Vercel project (Environment Variables) and redeploy.`)
  const vercelEnv = env.VERCEL_ENV
  if (vercelEnv === 'preview' || vercelEnv === 'development') {
    return { action: 'skip', message: `Migrations skipped: VERCEL_ENV is "${vercelEnv}", not "production". Only the production build applies migrations.` }
  }
  if (vercelEnv !== 'production') {
    return fail(
      'Migrations cannot run: VERCEL_ENV is not set to "production", "preview" or "development". ' +
        'In the Vercel project settings (Environment Variables) enable "Automatically expose System Environment Variables" (the checkbox "Enable access to System Environment Variables" in newer dashboards), then redeploy. ' +
        'The build stops here because it cannot tell whether it is a production build.',
    )
  }

  // Only a build of `main` from Git may migrate: not `vercel deploy --prod` from a branch or a laptop.
  if (env.VERCEL_GIT_COMMIT_REF !== 'main' || !env.VERCEL_GIT_COMMIT_SHA) {
    return fail('Migrations refused: this production build is not a Git build of the main branch (VERCEL_GIT_COMMIT_REF must be "main" and VERCEL_GIT_COMMIT_SHA must be set). Only reviewed code on main may migrate production.')
  }

  const raw = env.POSTGRES_URL_NON_POOLING
  if (raw === undefined || raw.trim() === '') {
    return fail('Migrations cannot run: POSTGRES_URL_NON_POOLING is missing or empty in the Production environment. Set it in the Vercel project (Environment Variables, Production) and redeploy.')
  }
  const apiUrl = env.NEXT_PUBLIC_SUPABASE_URL
  if (apiUrl === undefined || apiUrl.trim() === '') {
    return fail('Migrations cannot run: NEXT_PUBLIC_SUPABASE_URL is missing or empty in the Production environment, so the database cannot be checked against the project.')
  }
  const apiRef = projectRefFromApiUrl(apiUrl.trim())
  if (apiRef !== EXPECTED_PROJECT_REF) {
    return fail('Migrations refused: NEXT_PUBLIC_SUPABASE_URL is not https://<project>.supabase.co for the production project of this repository (EXPECTED_PROJECT_REF in lib/db/production-migrate.ts).')
  }

  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return fail('Migrations refused: POSTGRES_URL_NON_POOLING is not a valid URL.')
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return fail('Migrations refused: POSTGRES_URL_NON_POOLING must start with postgres:// or postgresql://.')
  }
  const host = url.hostname.toLowerCase()
  if (!HOST_SHAPE.test(host)) {
    return fail('Migrations refused: the host of POSTGRES_URL_NON_POOLING is not a plain host name.')
  }
  const port = url.port === '' ? 5432 : Number(url.port)
  if (port === TRANSACTION_POOLER_PORT) {
    return fail('Migrations refused: POSTGRES_URL_NON_POOLING uses port 6543, the transaction pooler. Use the direct connection or the session pooler (port 5432).')
  }
  // Exactly two shapes: the direct host of the project, or the session pooler with the project in the user name.
  const user = safeDecode(url.username)
  const direct = host === `db.${EXPECTED_PROJECT_REF}.supabase.co`
  const userLabels = user.split('.')
  const pooler = host.endsWith('.pooler.supabase.com') && userLabels.length >= 2 && userLabels[userLabels.length - 1] === EXPECTED_PROJECT_REF
  if (!direct && !pooler) {
    return fail(
      'Migrations refused: POSTGRES_URL_NON_POOLING is not the production project. It must be the direct host db.<project>.supabase.co, ' +
        'or a *.pooler.supabase.com host whose user name ends in .<project> (EXPECTED_PROJECT_REF in lib/db/production-migrate.ts).',
    )
  }
  if (!/^\/[A-Za-z0-9_]+$/.test(url.pathname === '/' || url.pathname === '' ? '/postgres' : url.pathname)) {
    return fail('Migrations refused: the database name in POSTGRES_URL_NON_POOLING is not a plain name.')
  }
  const database = url.pathname === '/' || url.pathname === '' ? '/postgres' : url.pathname

  // The CLI gets a URL built here, not the variable: its parser obeys `host=`, `hostaddr=`, `service=`
  // and the like in the query string and sends any unknown parameter to the server as a startup
  // parameter. Only `sslmode` is added: `require` unless the original asks for verification.
  const auth = url.password !== '' ? `${url.username}:${url.password}@` : url.username !== '' ? `${url.username}@` : ''
  let query: string
  if (tls) {
    // Verification on: the URL's own sslmode is ignored. verify-full checks the chain against the
    // committed Supabase roots and the host name; the CLI makes one attempt, with no fallback.
    if (!opts.caFile) return fail('Migrations refused: internal error, no certificate file was given for DB_TLS_VERIFY=1.')
    query = new URLSearchParams({ sslmode: 'verify-full', sslrootcert: opts.caFile }).toString()
  } else {
    const asked = url.searchParams.get('sslmode')?.toLowerCase()
    query = `sslmode=${asked === 'verify-ca' || asked === 'verify-full' ? asked : 'require'}`
  }
  const cliUrl = `postgresql://${auth}${host}:${port}${database}?${query}`
  return { action: 'run', url: cliUrl, originalUrl: raw.trim(), host, port, projectRef: EXPECTED_PROJECT_REF, verifyTls: tls }
}

/**
 * The project reference of a Supabase URL like https://<ref>.supabase.co, or null when the host
 * has another shape (a custom domain, a local stack).
 */
export function projectRefFromApiUrl(apiUrl: string): string | null {
  let host: string
  try {
    host = new URL(apiUrl).hostname.toLowerCase()
  } catch {
    return null
  }
  const match = /^([a-z0-9]+)\.supabase\.co$/.exec(host)
  return match?.[1] ?? null
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** Every byte as %XX (a password may appear fully encoded). */
function encodeAll(s: string, lower: boolean): string {
  const out = [...new TextEncoder().encode(s)].map((b) => '%' + b.toString(16).padStart(2, '0'))
  const joined = out.join('')
  return lower ? joined : joined.toUpperCase()
}

/** Strings that must never reach the log, longest first. Empty when the URL cannot be parsed. */
export function secretStrings(rawUrl: string): string[] {
  const forms = new Set<string>()
  const add = (s: string) => {
    if (s.length > 0) forms.add(s)
  }
  add(rawUrl)
  try {
    const u = new URL(rawUrl)
    const plain = new URL(rawUrl)
    plain.search = ''
    plain.hash = ''
    add(plain.toString())
    add(plain.toString().replace(/\/$/, ''))
    const password = safeDecode(u.password)
    const user = safeDecode(u.username)
    for (const p of [password, u.password]) {
      add(p)
      add(encodeURIComponent(p))
      add(encodeURI(p))
      add(encodeAll(p, false))
      add(encodeAll(p, true))
      add(encodeURIComponent(p).toLowerCase())
      add(p.replace(/\+/g, ' '))
    }
    // A user name is not a secret: a very short one would only garble the text.
    for (const name of [user, u.username]) {
      if (name.length < 4 || name === 'postgres') continue
      add(name)
      add(encodeURIComponent(name))
    }
    if (u.username || u.password) {
      add(`${u.username}:${u.password}@`)
      add(`${encodeURIComponent(user)}:${encodeURIComponent(password)}@`)
      add(`${user}:${password}@`)
      if (u.username !== 'postgres' && u.username.length >= 4) add(`${u.username}@`)
    }
  } catch {
    // Not parseable: only the raw text is known, and it is already in the list.
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

/**
 * Removes the connection string from text printed by the CLI or an error: the full URL, the
 * user-info part, a user name that carries the project reference, the password (also
 * percent-encoded), and any other postgres:// URL or `password=` pair. The bare user name
 * `postgres` is left (the output reads "failed to connect to ..."). Prints nothing about the
 * host: the caller names host and port itself. `urls` may list every form of the URL in play
 * (the variable as set and the one built for the CLI).
 */
export function scrub(text: string, urls: string | string[]): string {
  let out = text
  const all = [...new Set((Array.isArray(urls) ? urls : [urls]).flatMap((u) => secretStrings(u)))].sort((a, b) => b.length - a.length)
  for (const secret of all) out = out.split(secret).join('[redacted]')
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"`<>]+/gi, '[redacted-url]')
  out = out.replace(/(password|passwd|pwd)\s*=\s*[^\s&'"`]+/gi, '$1=[redacted]')
  return out
}

export type FailureKind =
  | 'history-ahead'
  | 'out-of-order'
  | 'auth'
  | 'connect'
  | 'tls'
  | 'statement'
  | 'timeout'
  | 'lock-timeout'
  | 'aborted'
  | 'not-recorded'
  | 'bad-files'
  | 'cli-missing'
  | 'other'

/**
 * Real TLS evidence in the CLI's output or a driver error (code or message): the CLI's own
 * "tls error" / "x509:" wording, Node's error codes and texts. Never the bare word "certificate":
 * a migration file or a column may be called that.
 */
export const TLS_FAILURE =
  /x509:|tls error|There was an error establishing an SSL connection|Hostname\/IP does not match|unable to verify the (?:first|leaf) certificate|self[- ]signed certificate|certificate has expired|\b(?:UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_SIGNATURE_FAILURE|ERR_TLS_CERT_ALTNAME_INVALID|SSL_NOT_SUPPORTED)\b/i

/** An output from the database about a statement: never reclassified as a TLS failure. */
const STATEMENT_OUTPUT = /SQLSTATE|At statement|^ERROR:/m

export type Failure = { kind: FailureKind; lines: string[] }

/**
 * What a failed run means and what to do about it. `output` is what the CLI printed, already
 * scrubbed. The message always names the host and port, never the URL. `notes` are extra lines
 * the caller knows (for example what the history showed after a time-out).
 */
export function explainFailure(
  kind: FailureKind | null,
  output: string,
  target: { host: string; port: number },
  notes: string[] = [],
  tls: { verifyTls?: boolean | undefined } = {},
): Failure {
  const where = `${target.host}:${target.port}`
  const classified: FailureKind =
    kind ??
    (/Remote migration versions not found in local migrations directory/i.test(output)
      ? 'history-ahead'
      : /inserted before the last migration/i.test(output)
        ? 'out-of-order'
        : /password authentication failed|SQLSTATE 28P01|SQLSTATE 28000|no pg_hba\.conf|Tenant or user not found/i.test(output)
          ? 'auth'
          : // Only with verification on: with it off the build never asked for a certificate check, so
            // the same text keeps the kind it had before.
            tls.verifyTls === true && TLS_FAILURE.test(output) && !STATEMENT_OUTPUT.test(output)
            ? 'tls'
            : /failed to connect|dial error|DbConnectError|connection refused|i\/o timeout|no such host|network is unreachable|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ENOTFOUND/i.test(output)
            ? 'connect'
            : /SQLSTATE|At statement|^ERROR:/m.test(output)
              ? 'statement'
              : 'other')

  const cli = output.trim() === '' ? [] : ['The CLI said:', ...output.trim().split('\n').slice(0, 30).map((l) => `  ${l}`)]
  switch (classified) {
    case 'connect':
      return {
        kind: classified,
        lines: [
          `Migrations failed: could not connect to the database at ${where}.`,
          'A host of the form db.<project-ref>.supabase.co is IPv6 only unless the project has the IPv4 add-on, and Vercel builds are IPv4. Use the session pooler address (aws-...pooler.supabase.com, port 5432, user postgres.<project-ref>) in POSTGRES_URL_NON_POOLING instead.',
          'Also check that the host and port are right, that the database is up, and that Supabase network restrictions do not block the build. Port 6543 is the transaction pooler and is refused.',
          ...notes,
          ...cli,
        ],
      }
    case 'tls':
      return {
        kind: classified,
        lines: [
          `Migrations failed: the database at ${where} did not present a certificate that verifies against the Supabase CA in lib/db/supabase-ca.crt (DB_TLS_VERIFY=1). The previous release keeps serving.`,
          'Run pnpm db:tls-check locally to see why. To deploy without the check, set DB_TLS_VERIFY=0 in Vercel Production and redeploy.',
          ...notes,
          ...cli,
        ],
      }
    case 'auth':
      return {
        kind: classified,
        lines: [
          `Migrations failed: the database at ${where} refused the user name or password in POSTGRES_URL_NON_POOLING.`,
          'If the database password was reset, update the variable in the Vercel project (Production) and redeploy. For the session pooler the user name is postgres.<project-ref>.',
          ...notes,
          ...cli,
        ],
      }
    case 'history-ahead':
      return {
        kind: classified,
        lines: [
          `Migrations failed: the database at ${where} has migrations that this commit does not have. Nothing was changed.`,
          'Cause 1: an old commit is being rebuilt after newer migrations were applied. Do not rebuild it: promote the previous deployment instead.',
          'Cause 2: a migration was applied outside the repository (the Supabase dashboard or a connector). Promoting does not help. Either add that migration file to the repository, or repair the history by hand (supabase migration repair), then redeploy.',
          ...notes,
          ...cli,
        ],
      }
    case 'out-of-order':
      return {
        kind: classified,
        lines: [
          `Migrations failed: this commit has a migration older than the newest one already applied at ${where}.`,
          'Rename the new migration file with a later timestamp (pnpm exec supabase migration new makes one) and merge again. Nothing was changed in the database.',
          ...notes,
          ...cli,
        ],
      }
    case 'statement':
      return {
        kind: classified,
        lines: [
          `Migrations failed: a migration statement was refused by the database at ${where}. The CLI applies each file in one transaction, so that file left nothing behind. The previous release keeps serving.`,
          'Fix the migration in a new pull request (an applied file is never edited).',
          ...notes,
          ...cli,
        ],
      }
    case 'timeout':
      return {
        kind: classified,
        lines: [
          `Migrations failed: the Supabase CLI did not finish in time against ${where} and was stopped. The migration that was running may still complete on the server: stopping the CLI does not by itself cancel a statement the database is running. The build tried to end that session, and it cannot be sure it did.`,
          'Before redeploying, look at supabase_migrations.schema_migrations in the production database (and for the migration objects) to see whether the migration was applied.',
          ...notes,
          ...cli,
        ],
      }
    case 'lock-timeout':
      return {
        kind: classified,
        lines: [
          `Migrations failed: another session holds the migration lock on ${where} and did not let go in time. That is another production build that is still migrating, or a session left by a killed build.`,
          'Wait for the other build to finish and redeploy. If none is running, look for a session in pg_stat_activity whose application_name is "ao-migrate-lock" and end it.',
          ...notes,
          ...cli,
        ],
      }
    case 'aborted':
      return {
        kind: classified,
        lines: [
          `Migrations stopped: the build was cancelled or terminated while migrating ${where}. The migration that was running may still complete on the server.`,
          'Before redeploying, look at supabase_migrations.schema_migrations in the production database to see what was applied.',
          ...notes,
          ...cli,
        ],
      }
    case 'not-recorded':
      return {
        kind: classified,
        lines: [
          `Migrations failed: the CLI finished without an error, but ${where} does not list every migration file of this commit (version and name) in its history.`,
          'The build stops so that code is never deployed against a schema that is missing a migration. Check supabase/config.toml ([db.migrations]) and the file names, and the CLI output below.',
          ...notes,
          ...cli,
        ],
      }
    case 'bad-files':
      return {
        kind: classified,
        lines: [
          'Migrations refused before anything ran: supabase/migrations holds an entry the CLI would ignore, or two files with one version. Nothing was changed in the database.',
          'The CLI skips a file whose name does not match its pattern without an error, so a typo would deploy code without its migration. Rename or remove the entry in a new pull request:',
          ...notes.map((n) => `  ${n}`),
        ],
      }
    case 'cli-missing':
      return {
        kind: classified,
        lines: [
          'Migrations failed: the Supabase CLI could not be started in this build (its binary package for this platform is missing).',
          'The dependency is "supabase" in package.json; it brings its binary as an optional package per platform. Check the install step of the build log, and that no NODE_ENV=production variable made the install skip dev dependencies.',
          ...notes,
          ...cli,
        ],
      }
    default:
      return {
        kind: 'other',
        lines: [`Migrations failed against ${where}.`, ...notes, ...cli],
      }
  }
}

/** Names of migration files in the CLI's output: the JSON summary line, or the bullet / "Applying migration" lines. */
export function migrationNames(output: string): string[] {
  for (const line of output.split('\n').reverse()) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as { migrations?: unknown }
      if (Array.isArray(parsed.migrations) && parsed.migrations.every((m) => typeof m === 'string')) return parsed.migrations as string[]
    } catch {
      // Not the summary line.
    }
  }
  const names: string[] = []
  for (const line of output.split('\n')) {
    const m = /^\s*(?:•|-|\*)\s+(\d+_.*?\.sql)\s*$/.exec(line) ?? /^Applying migration (\d+_.*?\.sql)\.\.\./.exec(line)
    if (m?.[1] && !names.includes(m[1])) names.push(m[1])
  }
  return names
}
