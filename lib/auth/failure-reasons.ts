// Turns a failed owner-script step into a short, safe explanation. Pure: no
// I/O, no `@/` imports (Node runs scripts/create-user.ts directly). Nothing
// here ever returns the email, the password, a key, a URL, or the raw message
// of an error, because those can contain them. Only a status number, a code
// and a few reason words that pass a strict shape check are echoed.

import { describeDbError } from '../db/connection.ts'

/** What is known about a failed Auth call. Every field is optional. */
export type AuthFailureReason = {
  status?: number
  code?: string
  /** Error class name, only if it is one of AUTH_ERROR_NAMES. */
  name?: string
  /** Password policy reasons such as "length" or "characters" (never the password). */
  hints?: string[]
}

const SAFE_CODE = /^[a-z][a-z0-9_]{0,63}$/
const SAFE_WORD = /^[a-z][a-z_]{0,19}$/
// Fixed allow-list: a name is printed only if it is exactly one of these.
const AUTH_ERROR_NAMES = new Set(['AuthApiError', 'AuthRetryableFetchError', 'AuthUnknownError', 'AuthWeakPasswordError'])

/**
 * Reads status, code, class name and weak-password reasons off whatever Auth
 * threw or returned (an `AuthError` from @supabase/auth-js). Values that do not
 * have the expected shape are dropped.
 */
export function authFailureReason(error: unknown): AuthFailureReason {
  const e = (typeof error === 'object' && error !== null ? error : {}) as {
    status?: unknown
    code?: unknown
    name?: unknown
    reasons?: unknown
  }
  const reason: AuthFailureReason = {}
  if (typeof e.status === 'number' && Number.isInteger(e.status) && e.status >= 0 && e.status <= 599) {
    reason.status = e.status
  }
  if (typeof e.code === 'string' && SAFE_CODE.test(e.code)) reason.code = e.code
  if (typeof e.name === 'string' && AUTH_ERROR_NAMES.has(e.name)) reason.name = e.name
  if (Array.isArray(e.reasons)) {
    const words = e.reasons.filter((r): r is string => typeof r === 'string' && SAFE_WORD.test(r)).slice(0, 5)
    if (words.length > 0) reason.hints = words
  }
  return reason
}

/** Seconds the script waits for Auth (scripts/create-user.ts). */
export const AUTH_TIMEOUT_SECONDS = 15

const KEY_REFUSED_CODES = new Set(['bad_jwt', 'not_admin', 'no_authorization', 'invalid_api_key', 'invalid_key', 'unauthorized'])
const KEY_HINT =
  'The secret key was refused. Paste it with the copy button in the dashboard: the page shows it masked, so selecting the text copies dots.'

type Kind = 'timeout' | 'no_answer' | 'server' | 'unexpected' | 'answered' | 'unknown'

function kindOf(reason: AuthFailureReason): Kind {
  const { status, code, name } = reason
  if (code === 'request_timeout') return 'timeout'
  if (status === 0) return 'no_answer'
  if (status !== undefined && status >= 500) return 'server'
  if (status === undefined && name === 'AuthUnknownError') return 'unexpected'
  if (status === undefined && code === undefined) return 'unknown'
  return 'answered'
}

/** One plain hint for a failed Auth call, or null when nothing specific is known. */
export function authFailureHint(reason: AuthFailureReason): string | null {
  const { status, code } = reason
  if (code === 'email_exists' || code === 'user_already_exists') {
    return 'An account with that email already exists. Check Authentication, Users in the dashboard.'
  }
  if (code === 'weak_password') {
    return 'The Auth password policy refused the password. Choose a longer or stronger one.'
  }
  if (code === 'email_address_invalid' || code === 'email_address_not_authorized') {
    return 'Auth refused that email address.'
  }
  if (code === 'over_request_rate_limit' || status === 429) return 'Auth is rate limiting requests. Wait a minute and try again.'
  switch (kindOf(reason)) {
    case 'timeout':
      return `Auth did not answer within ${AUTH_TIMEOUT_SECONDS} seconds. Check your connection and the project URL.`
    case 'no_answer':
      return 'No answer was received from Auth (no connection, or the request failed before it was sent). Check your connection and the project URL.'
    case 'server':
      return 'Auth answered with a server error. Wait a minute and try again.'
    case 'unexpected':
      return 'Auth gave an unexpected answer that was not JSON, possibly a wrong project URL. Use the bare project URL, ending in .supabase.co.'
    case 'unknown':
      return null
    case 'answered':
      return status === 401 || status === 403 || (code !== undefined && KEY_REFUSED_CODES.has(code)) ? KEY_HINT : null
  }
}

/** The lines the script prints when the Auth account could not be created. */
export function authFailureLines(reason: AuthFailureReason): string[] {
  const kind = kindOf(reason)
  const type = reason.name ? ` (${reason.name})` : ''
  const facts: string[] = []
  if (reason.status !== undefined && reason.status > 0) facts.push(`status ${reason.status}`)
  if (reason.code !== undefined) facts.push(`code ${reason.code}`)
  let first: string
  switch (kind) {
    case 'timeout':
    case 'no_answer':
      first = `The Auth account could not be created. Auth did not answer${type}.`
      break
    case 'server':
      first = `The Auth account could not be created. Auth answered with a server error, ${facts.join(', ')}${type}.`
      break
    case 'unexpected':
      first = `The Auth account could not be created. Auth gave an unexpected answer${type}.`
      break
    case 'unknown':
      first = `The Auth account could not be created. Auth gave no status or code${type}.`
      break
    default:
      first = `The Auth account could not be created. Auth answered ${facts.join(', ')}${type}.`
  }
  const lines = [first]
  if (reason.code === 'weak_password' && reason.hints && reason.hints.length > 0) {
    lines.push(`Password policy reasons: ${reason.hints.join(', ')}.`)
  }
  const hint = authFailureHint(reason)
  if (hint) lines.push(hint)
  // When no answer arrived (or it was a server error), the account may exist anyway.
  lines.push(
    kind === 'timeout' || kind === 'no_answer' || kind === 'server' || kind === 'unknown'
      ? 'The account may have been created before the answer was lost. Check Authentication, Users in the dashboard and delete the account if it is there, before running this script again.'
      : 'Nothing was created.',
  )
  return lines
}

/** The SQLSTATE or driver code at the bottom of a (possibly wrapped) database error. */
export function dbErrorCode(error: unknown): string | undefined {
  let root: unknown = error
  for (let i = 0; i < 5; i++) {
    const cause = (root as { cause?: unknown } | null)?.cause
    if (typeof cause !== 'object' || cause === null) break
    root = cause
  }
  const code = (root as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : undefined
}

/** One plain hint for a database error code, or null. */
export function dbFailureHint(code: string | undefined): string | null {
  switch (code) {
    case '42P01':
      return 'The migration has not been applied (the users table does not exist). See docs/tech/database.md.'
    case '28P01':
      return 'The database password in the URL is wrong. A URL copied from the Supabase Connect dialog contains a placeholder instead of the password: replace it with the real one.'
    case 'CONNECT_TIMEOUT':
    case 'ENOTFOUND':
    case 'ECONNREFUSED':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ETIMEDOUT':
    case 'EAI_AGAIN':
      return 'The database host cannot be reached. Check the URL and your network (a direct connection can be IPv6 only; the session pooler on port 5432 is the alternative).'
    default:
      return null
  }
}

/** A database failure reduced to what is safe to keep: a code and a redacted one-line description. */
export type DatabaseFailure = { code?: string; description: string }

/** Reduces a raw database error. `secrets` is for `describeDbError`; null shows only name and code. */
export function databaseFailure(error: unknown, secrets: string[] | null): DatabaseFailure {
  return { code: dbErrorCode(error), description: describeDbError(error, secrets) }
}

/** The lines the script prints when a database step failed. `what` finishes "...failed while ...". */
export function databaseFailureLines(what: string, failure: DatabaseFailure): string[] {
  const lines = [`The database step failed while ${what}.`, `Reason: ${failure.description}`]
  const hint = dbFailureHint(failure.code)
  if (hint) lines.push(hint)
  return lines
}
