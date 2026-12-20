// Pure helpers for turning POSTGRES_URL into postgres.js options. No server-only
// import and no env access, so they can be unit tested without a database.

import { SUPABASE_CA_CERTS } from './supabase-ca.ts'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * The value of DB_TLS_VERIFY. Unset, empty or "0" is off, "1" is on, anything else is invalid:
 * a typo must neither silently leave checking off nor silently turn it on.
 */
export function parseTlsSwitch(raw: string | undefined): boolean | 'invalid' {
  if (raw === undefined || raw === '' || raw === '0') return false
  if (raw === '1') return true
  return 'invalid'
}

/** The error text for an invalid DB_TLS_VERIFY. Names the variable, never the value. */
export const TLS_SWITCH_MESSAGE = 'DB_TLS_VERIFY must be unset, empty, "0" or "1"'

export type VerifiedTls = Readonly<{ ca: string[]; rejectUnauthorized: true }>

// One object, so postgres.js can cache its TLS context by identity (src/socket.js).
// Frozen, with a frozen `ca`: nothing in the process can weaken the trust list afterwards.
const VERIFIED_TLS: VerifiedTls = Object.freeze({ ca: Object.freeze([...SUPABASE_CA_CERTS]) as string[], rejectUnauthorized: true as const })

export type TlsSetting = {
  verify: boolean
  /** Tests only: the authorities to trust instead of the Supabase roots. Production callers never pass it. */
  ca?: readonly string[]
}

export type ConnectionConfig = {
  /** The URL with its query string removed. */
  readonly url: string
  /**
   * With verification off: TLS is required for every remote host; local hosts only use it when
   * asked. With it on: always the verified options (certificate chain and host name checked).
   */
  readonly ssl: 'require' | false | VerifiedTls
  /** True when `ssl` verifies the server's certificate. */
  readonly verified: boolean
}

/**
 * postgres.js sends every unknown URL query parameter to the server as a startup
 * parameter (verified in node_modules/postgres/src/index.js, the
 * `connection` option built from the query string). The Vercel and Supabase
 * URL ends in something like `?sslmode=require&supa=base-pooler.x`, and the
 * server refuses an unknown parameter. So the whole query string is dropped
 * and TLS is decided here instead.
 *
 * With verify on, no URL parameter and no PG* variable can change TLS: the query is dropped and
 * the ssl option given in code wins (postgres/src/index.js:521). The options hold no `servername`
 * and no `checkServerIdentity`, so Node's own host name check applies; a server that answers
 * "no TLS" makes postgres.js throw SSL_NOT_SUPPORTED instead of falling back to plain text.
 */
// `tls` has no default on purpose: leaving it out must be a type error, not a silent switch-off.
export function buildConnectionConfig(rawUrl: string, tls: TlsSetting): ConnectionConfig {
  const parsed = new URL(rawUrl)
  parsed.search = ''
  parsed.hash = ''
  if (tls.verify) {
    const ssl: VerifiedTls = tls.ca ? Object.freeze({ ca: Object.freeze([...tls.ca]) as string[], rejectUnauthorized: true as const }) : VERIFIED_TLS
    return { url: parsed.toString(), ssl, verified: true }
  }
  const sslmode = new URL(rawUrl).searchParams.get('sslmode')
  const isLocal = LOCAL_HOSTS.has(parsed.hostname)
  const ssl = !isLocal || (sslmode !== null && sslmode !== 'disable') ? 'require' : false
  return { url: parsed.toString(), ssl, verified: false }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * The parts of a URL that must never reach a log line: host, user and password,
 * decoded and percent-encoded. Returns an empty list when no URL is set and
 * `null` when one is set but cannot be parsed; describeDbError then logs only
 * the error's name and code, because it cannot know what to hide.
 */
export function secretsFromUrl(rawUrl: string | undefined): string[] | null {
  if (!rawUrl) return []
  try {
    const u = new URL(rawUrl)
    const user = safeDecode(u.username)
    const password = safeDecode(u.password)
    const forms = [
      u.hostname,
      user,
      password,
      u.username,
      u.password,
      encodeURIComponent(user),
      encodeURIComponent(password),
    ]
    return [...new Set(forms)].filter((x) => x.length > 0)
  } catch {
    return null
  }
}

// A "secret" shorter than this would garble the message (it matches inside
// ordinary words), so it is not replaced.
const MIN_SECRET_LENGTH = 4

/**
 * One log line for a failed database call: name, code and message, with the
 * host, user, password and any IP address removed. With `secrets` null (the
 * URL could not be parsed) the message is left out entirely.
 */
export function describeDbError(error: unknown, secrets: string[] | null): string {
  // Drizzle wraps the driver error ("Failed query: ... params: ..."): describe
  // the innermost cause, which carries the code and the real reason.
  let root: unknown = error
  for (let i = 0; i < 5; i++) {
    const cause = (root as { cause?: unknown } | null)?.cause
    if (typeof cause !== 'object' || cause === null) break
    root = cause
  }
  const e = (typeof root === 'object' && root !== null ? root : {}) as {
    name?: unknown
    code?: unknown
    message?: unknown
  }
  const head = `name=${String(e.name ?? 'unknown')} code=${String(e.code ?? 'none')}`
  if (secrets === null) return head
  let message = typeof e.message === 'string' ? e.message : String(root)
  // Longest first, so a secret that contains another is removed whole.
  const usable = secrets.filter((s) => s.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length)
  for (const secret of usable) message = message.split(secret).join('[redacted]')
  // A port that follows a removed host ("[redacted]:51154") is removed with it.
  message = message.replace(/\[redacted\]:\d{1,5}\b/g, '[redacted]')
  // Node advises "--use-system-ca" for a certificate it cannot verify. It would not help here and
  // points toward weakening the check, so the clause is dropped from every line we print.
  message = message.replace(/\s*[;,.]?\s*(?:if [^;,.\n]*,\s*)?(?:please )?try running Node\.js with --use-system-ca[^.\n]*\.?/gi, '')
  message = message
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b(?::\d+)?/g, '[ip]')
    .replace(/\[?[0-9a-f:]{2,}:[0-9a-f:]+\]?(?::\d+)?/gi, '[ip]')
    .replace(/\s+/g, ' ')
    .slice(0, 200)
  return `${head} message=${message}`
}
