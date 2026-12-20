import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { checkLocalStack, readStackPorts, REQUIRED_VARIABLES } from './local-stack.ts'

// Unit tests (no database, no network) for the guard that keeps the browser
// tests on this project's local stack. They run with `pnpm test:unit`.

const ports = { api: 55321, db: 55322 }
const GOOD_DB = 'postgresql://postgres:postgres@127.0.0.1:55322/postgres'
const GOOD_API = 'http://127.0.0.1:55321'

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = Object.fromEntries(REQUIRED_VARIABLES.map((n) => [n, 'x']))
  Object.assign(base, {
    NEXT_PUBLIC_SUPABASE_URL: GOOD_API,
    POSTGRES_URL: GOOD_DB,
    POSTGRES_URL_NON_POOLING: GOOD_DB,
    ...overrides,
  })
  return base as NodeJS.ProcessEnv
}

const accepted = (overrides?: Record<string, string | undefined>) => checkLocalStack(env(overrides), ports)

describe('readStackPorts', () => {
  it('reads this project ports from supabase/config.toml', () => {
    expect(readStackPorts(readFileSync('supabase/config.toml', 'utf8'))).toEqual(ports)
  })
  it('refuses a file with no port', () => {
    expect(() => readStackPorts('[api]\nenabled = true\n')).toThrow()
  })
})

describe('checkLocalStack', () => {
  it('accepts the local stack', () => {
    expect(() => accepted()).not.toThrow()
    expect(() => accepted({ POSTGRES_URL: 'postgresql://postgres:postgres@localhost:55322/postgres' })).not.toThrow()
  })

  it('names missing variables, never values', () => {
    expect(() => accepted({ SUPABASE_SECRET_KEY: undefined })).toThrow(/SUPABASE_SECRET_KEY/)
  })

  const badDatabaseUrls: Record<string, string> = {
    'a hosted URL': 'postgresql://postgres:pw@db.abcdefgh.supabase.co:5432/postgres',
    'the pooler of a hosted project': 'postgresql://postgres.abc:pw@aws-0-eu.pooler.supabase.com:6543/postgres',
    '?host= pointing elsewhere': 'postgresql://u:p@127.0.0.1:55322/postgres?host=evil.example',
    '?host= with a socket path': 'postgresql://u:p@127.0.0.1:55322/postgres?host=/var/run/evil',
    '?port= pointing elsewhere': 'postgresql://u:p@127.0.0.1:55322/postgres?port=5432',
    'a fragment that hides a second host': 'postgresql://u:p@127.0.0.1:55322#@evil.example:5432/postgres',
    'localhost.evil.example': 'postgresql://u:p@localhost.evil.example:55322/postgres',
    '127.0.0.1.nip.io': 'postgresql://u:p@127.0.0.1.nip.io:55322/postgres',
    'credentials that end in a local-looking host': 'postgresql://127.0.0.1:55322@evil.example:55322/postgres',
    'two @ signs': 'postgresql://u:p@127.0.0.1:55322@evil.example:55322/postgres',
    '::ffff:127.0.0.1': 'postgresql://u:p@[::ffff:127.0.0.1]:55322/postgres',
    '0.0.0.0': 'postgresql://u:p@0.0.0.0:55322/postgres',
    'a trailing-dot localhost.': 'postgresql://u:p@localhost.:55322/postgres',
    'a multi-host URL': 'postgresql://u:p@127.0.0.1:55322,evil.example:5432/postgres',
    'a multi-host URL, local host second': 'postgresql://u:p@evil.example:5432,127.0.0.1:55322/postgres',
    'a URL with no host': 'postgresql:///postgres',
    'the other stack, database port': 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    'the default port': 'postgresql://postgres:postgres@127.0.0.1/postgres',
    'a different local port': 'postgresql://postgres:postgres@127.0.0.1:55329/postgres',
  }
  for (const [label, url] of Object.entries(badDatabaseUrls)) {
    for (const name of ['POSTGRES_URL', 'POSTGRES_URL_NON_POOLING']) {
      it(`refuses ${label} in ${name}`, () => {
        expect(() => accepted({ [name]: url })).toThrow(new RegExp(`^${name} `))
      })
    }
  }

  const badApiUrls: Record<string, string> = {
    'a hosted project': 'https://abcdefgh.supabase.co',
    'localhost.evil.example': 'http://localhost.evil.example:55321',
    '127.0.0.1.nip.io': 'http://127.0.0.1.nip.io:55321',
    'credentials before an @': 'http://127.0.0.1:55321@evil.example',
    '::ffff:127.0.0.1': 'http://[::ffff:127.0.0.1]:55321',
    '0.0.0.0': 'http://0.0.0.0:55321',
    'a trailing-dot localhost.': 'http://localhost.:55321',
    'the other stack': 'http://127.0.0.1:54321',
    'https': 'https://127.0.0.1:55321',
    'a path': 'http://127.0.0.1:55321/other',
    'not a URL': 'nonsense',
  }
  for (const [label, url] of Object.entries(badApiUrls)) {
    it(`refuses ${label} as the API URL`, () => {
      expect(() => accepted({ NEXT_PUBLIC_SUPABASE_URL: url })).toThrow(/^NEXT_PUBLIC_SUPABASE_URL /)
    })
  }

  it('never puts a URL in the error message', () => {
    try {
      accepted({ POSTGRES_URL: 'postgresql://u:topsecretvalue@evil.example:5432/postgres' })
      expect.unreachable()
    } catch (e) {
      expect(String(e)).not.toContain('topsecretvalue')
      expect(String(e)).not.toContain('evil.example')
    }
  })
})
