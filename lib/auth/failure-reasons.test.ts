import { describe, expect, it } from 'vitest'
import {
  authFailureHint,
  authFailureLines,
  authFailureReason,
  databaseFailure,
  databaseFailureLines,
  dbErrorCode,
  dbFailureHint,
} from './failure-reasons'

const SECRET_KEY = 'sb_secret_abcdefghijklmnopqrstuvwxyz0123456789'
const EMAIL = 'juan@example.com'
const DB_URL = 'postgres://postgres:s3cretpass@db.abcdefgh.supabase.co:5432/postgres'

// Anything shaped like an email, a key, a token, or a URL.
const FORBIDDEN = [/\S+@\S+\.\S+/, /sb_(secret|publishable)_/i, /eyJ[A-Za-z0-9_-]{10,}/, /[a-z][a-z0-9+.-]*:\/\//i, /[A-Za-z0-9_-]{32,}/]
function expectSafe(text: string) {
  for (const re of FORBIDDEN) expect(text).not.toMatch(re)
  expect(text).not.toContain('s3cretpass')
}

describe('authFailureReason', () => {
  it('keeps status, code and policy words', () => {
    const error = Object.assign(new Error(`raw message about ${EMAIL}`), {
      name: 'AuthWeakPasswordError',
      status: 422,
      code: 'weak_password',
      reasons: ['length', 'characters'],
    })
    expect(authFailureReason(error)).toEqual({ status: 422, code: 'weak_password', name: 'AuthWeakPasswordError', hints: ['length', 'characters'] })
  })

  it('never takes the raw message', () => {
    expect(JSON.stringify(authFailureReason(new Error(`${EMAIL} ${SECRET_KEY}`)))).toBe('{}')
  })

  it('drops values that are not shaped like a code, a status or a word', () => {
    const reason = authFailureReason({ status: 'x', code: EMAIL, reasons: [EMAIL, SECRET_KEY, 'Length', 5] })
    expect(reason).toEqual({})
    expect(authFailureReason({ name: EMAIL })).toEqual({})
    expect(authFailureReason({ name: 'AuthSomethingElse' })).toEqual({})
    expect(authFailureReason({ status: 99999, code: `${'a'.repeat(100)}` })).toEqual({})
  })

  it('copes with non-objects', () => {
    expect(authFailureReason(undefined)).toEqual({})
    expect(authFailureReason('boom')).toEqual({})
  })
})

describe('authFailureHint', () => {
  it('maps a refused key', () => {
    for (const reason of [{ status: 401 }, { status: 403, code: 'not_admin' }, { code: 'bad_jwt', status: 400 }]) {
      expect(authFailureHint(reason)).toMatch(/secret key was refused.*copy button.*dots/)
    }
  })
  it('maps an existing email', () => {
    expect(authFailureHint({ status: 422, code: 'email_exists' })).toMatch(/already exists.*Authentication, Users/)
    expect(authFailureHint({ code: 'user_already_exists' })).toMatch(/already exists/)
  })
  it('maps a weak password', () => {
    expect(authFailureHint({ status: 422, code: 'weak_password' })).toMatch(/password policy/)
  })
  it('tells the cases that used to be "network" apart', () => {
    expect(authFailureHint({ status: 0 })).toMatch(/No answer was received/)
    expect(authFailureHint({ status: 0, code: 'request_timeout' })).toMatch(/did not answer within 15 seconds/)
    expect(authFailureHint({ status: 503 })).toMatch(/server error/)
    expect(authFailureHint({ name: 'AuthUnknownError' })).toMatch(/unexpected answer.*wrong project URL/)
    expect(authFailureHint({ status: 429 })).toMatch(/rate limiting/)
    expect(authFailureHint({})).toBeNull()
  })
  it('has no hint for an unknown code', () => {
    expect(authFailureHint({ status: 422, code: 'something_new' })).toBeNull()
  })
})

const MAY_EXIST = /may have been created.*Authentication, Users.*before running this script again/

describe('authFailureLines', () => {
  it('prints status, code, class and policy reasons for a weak password', () => {
    const lines = authFailureLines({ status: 422, code: 'weak_password', name: 'AuthWeakPasswordError', hints: ['length', 'characters'] })
    expect(lines).toContain('The Auth account could not be created. Auth answered status 422, code weak_password (AuthWeakPasswordError).')
    expect(lines).toContain('Password policy reasons: length, characters.')
    expect(lines.at(-1)).toBe('Nothing was created.')
  })
  it('prints an unknown code as is', () => {
    expect(authFailureLines({ status: 418, code: 'teapot', name: 'AuthApiError' })).toEqual([
      'The Auth account could not be created. Auth answered status 418, code teapot (AuthApiError).',
      'Nothing was created.',
    ])
  })
  it('never says Auth answered status 0, and says the account may exist', () => {
    const lines = authFailureLines({ status: 0, name: 'AuthRetryableFetchError' })
    expect(lines.join('\n')).not.toMatch(/status 0/)
    expect(lines[0]).toBe('The Auth account could not be created. Auth did not answer (AuthRetryableFetchError).')
    expect(lines.at(-1)).toMatch(MAY_EXIST)
  })
  it('names a timeout', () => {
    const lines = authFailureLines({ status: 0, code: 'request_timeout', name: 'AuthRetryableFetchError' })
    expect(lines.join('\n')).toContain('Auth did not answer within 15 seconds.')
    expect(lines.at(-1)).toMatch(MAY_EXIST)
  })
  it('calls a 5xx a server error and says the account may exist', () => {
    const lines = authFailureLines({ status: 502, name: 'AuthRetryableFetchError' })
    expect(lines[0]).toBe('The Auth account could not be created. Auth answered with a server error, status 502 (AuthRetryableFetchError).')
    expect(lines.at(-1)).toMatch(MAY_EXIST)
  })
  it('calls a non-JSON 4xx an unexpected answer, not a network failure', () => {
    const lines = authFailureLines({ name: 'AuthUnknownError' })
    expect(lines[0]).toBe('The Auth account could not be created. Auth gave an unexpected answer (AuthUnknownError).')
    expect(lines.join('\n')).toMatch(/wrong project URL/)
    expect(lines.join('\n')).not.toMatch(/network/)
    expect(lines.at(-1)).toBe('Nothing was created.')
  })
  it('says so when nothing is known, and that the account may exist', () => {
    const lines = authFailureLines({})
    expect(lines[0]).toBe('The Auth account could not be created. Auth gave no status or code.')
    expect(lines.at(-1)).toMatch(MAY_EXIST)
  })
  it('never contains an email, key, token or URL, even from hostile input', () => {
    const hostile = [
      authFailureReason(Object.assign(new Error(`${EMAIL} ${SECRET_KEY} ${DB_URL}`), { status: 401, code: EMAIL, reasons: [EMAIL] })),
      authFailureReason({ status: 422, code: 'weak_password', reasons: ['length', SECRET_KEY, 'https://x.test'] }),
      { status: 422, code: 'email_exists' },
      { status: 401 },
      { status: 0 },
      { status: 0, code: 'request_timeout' },
      { status: 500, name: 'AuthRetryableFetchError' },
      { name: 'AuthUnknownError' },
      {},
    ]
    for (const reason of hostile) expectSafe(authFailureLines(reason).join('\n'))
    for (const reason of hostile) expectSafe(authFailureHint(reason) ?? '')
  })
})

describe('database failures', () => {
  const wrapped = (code: string, message: string) =>
    Object.assign(new Error('Failed query: select 1 from public.users'), { cause: Object.assign(new Error(message), { code }) })

  it('reads the code at the bottom of a wrapped error', () => {
    expect(dbErrorCode(wrapped('42P01', 'relation "users" does not exist'))).toBe('42P01')
    expect(dbErrorCode(new Error('x'))).toBeUndefined()
    expect(dbErrorCode(Object.assign(new Error('x'), { code: 'not a code!' }))).toBeUndefined()
  })

  it('has a hint for each common code and none for others', () => {
    expect(dbFailureHint('42P01')).toMatch(/migration has not been applied.*docs\/tech\/database\.md/)
    expect(dbFailureHint('28P01')).toMatch(/password in the URL is wrong.*placeholder/)
    for (const code of ['CONNECT_TIMEOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EAI_AGAIN']) expect(dbFailureHint(code)).toMatch(/cannot be reached/)
    expect(dbFailureHint('23505')).toBeNull()
    expect(dbFailureHint(undefined)).toBeNull()
  })

  it('redacts host, user and password and adds the hint', () => {
    const error = wrapped('28P01', 'password authentication failed for user "postgres" at db.abcdefgh.supabase.co using s3cretpass')
    const text = databaseFailureLines('checking for an existing owner', databaseFailure(error, ['db.abcdefgh.supabase.co', 'postgres', 's3cretpass'])).join('\n')
    expect(text).toContain('code=28P01')
    expect(text).toContain('password in the URL is wrong')
    expectSafe(text)
    expect(text).not.toContain('abcdefgh')
  })

  it('keeps only the code and a redacted description, never the wrapper message', () => {
    const failure = databaseFailure(wrapped('23514', 'violates check constraint'), [])
    expect(failure.code).toBe('23514')
    expect(failure.description).toContain('code=23514')
    expect(JSON.stringify(failure)).not.toContain('Failed query')
  })

  it('shows only name and code when the URL could not be parsed', () => {
    const text = databaseFailureLines('creating the board user', databaseFailure(wrapped('42P01', `relation ${EMAIL}`), null)).join('\n')
    expect(text).toContain('code=42P01')
    expect(text).not.toContain(EMAIL)
  })
})
