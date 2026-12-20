import { describe, expect, it } from 'vitest'
import { decideMigration, EXPECTED_PROJECT_REF as REF, explainFailure, migrationNames, projectRefFromApiUrl, scrub, type MigrationEnv } from './production-migrate'

const API = `https://${REF}.supabase.co`
const DIRECT = `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`
const POOLER = `postgresql://postgres.${REF}:pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require`
const prod = (over: Partial<MigrationEnv> = {}): MigrationEnv => ({
  VERCEL_ENV: 'production',
  VERCEL_GIT_COMMIT_REF: 'main',
  VERCEL_GIT_COMMIT_SHA: 'ce7fb68768ea9015631b0bc44e5eb2507bbef482',
  POSTGRES_URL_NON_POOLING: DIRECT,
  NEXT_PUBLIC_SUPABASE_URL: API,
  ...over,
})
const message = (d: ReturnType<typeof decideMigration>) => (d.action === 'run' ? '' : d.message)
const db = (url: string) => decideMigration(prod({ POSTGRES_URL_NON_POOLING: url }))

describe('decideMigration: the environment', () => {
  it('skips only for exactly preview or development, with one line', () => {
    for (const v of ['preview', 'development']) {
      const d = decideMigration(prod({ VERCEL_ENV: v }))
      expect(d.action).toBe('skip')
      expect(message(d)).toContain(`"${v}"`)
      expect(message(d)).not.toContain('\n')
    }
    expect(decideMigration({ VERCEL_ENV: 'preview' }).action).toBe('skip')
  })

  it('fails closed for anything else, telling the owner to expose system environment variables', () => {
    for (const v of [undefined, '', ' ', 'staging', 'Production', 'PRODUCTION', 'production ', ' production', 'production junk', 'prod', 'Preview']) {
      const d = decideMigration(prod({ VERCEL_ENV: v }))
      expect(d.action, String(v)).toBe('fail')
      expect(message(d)).toContain('Automatically expose System Environment Variables')
    }
    expect(decideMigration({}).action).toBe('fail')
  })

  it('lets only a Git build of main migrate', () => {
    for (const ref of [undefined, '', 'feature/x', 'Main', 'main ', 'refs/heads/main']) {
      const d = decideMigration(prod({ VERCEL_GIT_COMMIT_REF: ref }))
      expect(d.action, String(ref)).toBe('fail')
      expect(message(d)).toContain('main')
    }
    for (const sha of [undefined, '']) expect(decideMigration(prod({ VERCEL_GIT_COMMIT_SHA: sha })).action).toBe('fail')
    // Preview builds of any branch still skip.
    expect(decideMigration(prod({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'feature/x' })).action).toBe('skip')
  })

  it('fails (never skips) in production when a URL is missing or empty', () => {
    for (const v of [undefined, '', '   ']) {
      const d = decideMigration(prod({ POSTGRES_URL_NON_POOLING: v }))
      expect(d.action).toBe('fail')
      expect(message(d)).toContain('POSTGRES_URL_NON_POOLING')
      expect(decideMigration(prod({ NEXT_PUBLIC_SUPABASE_URL: v })).action).toBe('fail')
    }
  })
})

describe('decideMigration: the project', () => {
  it('requires the API URL to be exactly the pinned project', () => {
    for (const v of ['https://example.com', 'http://127.0.0.1:55321', 'not a url', 'https://zzzzzzzzzzzzzzzzzzzz.supabase.co', `https://x.${REF}.supabase.co`, `https://${REF}.supabase.com`]) {
      expect(decideMigration(prod({ NEXT_PUBLIC_SUPABASE_URL: v })).action, v).toBe('fail')
    }
    expect(decideMigration(prod({ NEXT_PUBLIC_SUPABASE_URL: `${API}/` })).action).toBe('run')
  })

  it('accepts exactly two shapes of database URL', () => {
    expect(db(DIRECT)).toMatchObject({ action: 'run', host: `db.${REF}.supabase.co`, port: 5432, projectRef: REF })
    expect(db(POOLER)).toMatchObject({ action: 'run', host: 'aws-0-eu-west-1.pooler.supabase.com', port: 5432 })
    expect(db(DIRECT.replace('postgresql:', 'postgres:')).action).toBe('run')
  })

  it('refuses every other shape', () => {
    const O = 'zzzzzzzzzzzzzzzzzzzz'
    const bad = [
      `postgresql://postgres.${REF}.${O}:pw@aws-0.pooler.supabase.com:5432/postgres`,
      `postgresql://${REF}.postgres:pw@aws-0.pooler.supabase.com:5432/postgres`,
      `postgresql://postgres.${REF}:pw@db.${O}.supabase.co:5432/postgres`,
      `postgresql://postgres.${REF}:pw@evil.supabase.co:5432/postgres`,
      `postgresql://postgres.${O}:pw@${REF}.aws-0.pooler.supabase.com:5432/postgres`,
      `postgresql://postgres:pw@db.${O}.supabase.co:5432/postgres`,
      `postgresql://postgres:pw@aws-0.pooler.supabase.com:5432/postgres`,
      `postgresql://${REF}:pw@aws-0.pooler.supabase.com:5432/postgres`,
      `postgresql://postgres:pw@db.${REF}.supabase.co.evil.com:5432/postgres`,
      `postgresql://postgres:pw@evil.com,db.${REF}.supabase.co:5432/postgres`,
      `postgresql://postgres:pw@db.${REF}.supabase.com:5432/postgres`,
      `postgresql://postgres:pw@x${REF}.supabase.co:5432/postgres`,
      'postgresql://postgres:pw@127.0.0.1:55322/postgres',
      `https://db.${REF}.supabase.co/`,
      'not a url',
    ]
    for (const url of bad) expect(db(url).action, url).toBe('fail')
  })

  it('refuses the transaction pooler port', () => {
    const d = db(POOLER.replace(':5432', ':6543'))
    expect(d.action).toBe('fail')
    expect(message(d)).toContain('6543')
  })

  it('never puts the password or the URL in a message', () => {
    for (const url of ['postgresql://postgres:s3cr3tpass@evil.com:6543/postgres', `postgresql://postgres:s3cr3tpass@db.zzzzzzzzzzzzzzzzzzzz.supabase.co/postgres`]) {
      const m = message(db(url))
      expect(m).not.toContain('s3cr3tpass')
      expect(m).not.toContain('postgres:s3cr3t')
    }
  })

  it('reads the project reference from the API URL', () => {
    expect(projectRefFromApiUrl(API)).toBe(REF)
    expect(projectRefFromApiUrl('https://a.b.supabase.co')).toBeNull()
    expect(projectRefFromApiUrl('https://supabase.co')).toBeNull()
  })
})

describe('decideMigration: the URL given to the CLI', () => {
  const cli = (url: string): string => {
    const d = db(url)
    if (d.action !== 'run') throw new Error(message(d))
    return d.url
  }

  it('keeps scheme, user, password, host, port and database, and adds only sslmode=require', () => {
    expect(cli(`postgres://postgres.${REF}:p%40ss%2Fw@aws-0-eu-west-1.pooler.supabase.com/postgres?supa=base-pooler.x`)).toBe(
      `postgresql://postgres.${REF}:p%40ss%2Fw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require`,
    )
  })

  it('drops every other query parameter, including ones the CLI would obey', () => {
    const u = new URL(cli(`${DIRECT}?host=evil.example.com&hostaddr=1.2.3.4&port=1&dbname=x&user=u&password=p&passfile=/x&service=s&servicefile=/y&options=-c%20x&sslrootcert=/z&supa=base-pooler.x&application_name=a`))
    expect([...u.searchParams.keys()]).toEqual(['sslmode'])
    expect(u.hostname).toBe(`db.${REF}.supabase.co`)
    expect(u.username).toBe('postgres')
    expect(u.password).toBe('pw')
  })

  it('never lets a weak sslmode through, and keeps a stricter one', () => {
    for (const weak of ['disable', 'allow', 'prefer', 'require', 'REQUIRE', 'bogus', '']) {
      expect(new URL(cli(`${DIRECT}?sslmode=${weak}`)).searchParams.get('sslmode')).toBe('require')
    }
    expect(new URL(cli(`${DIRECT}?sslmode=verify-full`)).searchParams.get('sslmode')).toBe('verify-full')
    expect(new URL(cli(`${DIRECT}?sslmode=verify-ca`)).searchParams.get('sslmode')).toBe('verify-ca')
    expect(new URL(cli(DIRECT)).searchParams.get('sslmode')).toBe('require')
  })
})

describe('scrub', () => {
  const password = 'p@ss/w:rd#1 %&+'
  const encoded = encodeURIComponent(password)
  const url = `postgresql://postgres.${REF}:${encoded}@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require`

  it('removes the full URL, the user-info, the password and its encoded forms', () => {
    const text = [
      `connecting to ${url}`,
      `failed to connect to postgres: parse "postgresql://postgres.${REF}:${encoded}@aws-0-eu-west-1.pooler.supabase.com:5432/postgres": bad`,
      `user info postgres.${REF}:${encoded}@`,
      `raw password ${password} and encoded ${encoded} and lower ${encoded.toLowerCase()}`,
      `every byte ${[...new TextEncoder().encode(password)].map((b) => '%' + b.toString(16).padStart(2, '0')).join('')}`,
      'password=hunter2 elsewhere postgres://other:pw@x.example/db',
    ].join('\n')
    const out = scrub(text, url)
    for (const leak of [password, encoded, encoded.toLowerCase(), 'p@ss', 'w:rd', `postgres.${REF}:`, 'hunter2', 'other:pw', 'sslmode=require']) {
      expect(out).not.toContain(leak)
    }
    expect(out).toContain('connecting to [redacted]')
  })

  it('removes a short password too', () => {
    expect(scrub('auth failed for pw here', 'postgresql://u:pw@db.x.supabase.co/postgres')).toBe('auth failed for [redacted] here')
  })

  it('leaves the bare word postgres alone but removes a user name that carries the project reference', () => {
    const u = `postgresql://postgres:${encoded}@db.${REF}.supabase.co:5432/postgres`
    expect(scrub('failed to connect to postgres: user=postgres', u)).toBe('failed to connect to postgres: user=postgres')
    expect(scrub(`user postgres.${REF} refused`, url)).not.toContain(REF)
  })

  it('scrubs an error text that repeats the URL, for every form of it in play', () => {
    const bare = `postgresql://postgres:${encoded}@db.${REF}.supabase.co:5432/postgres`
    expect(scrub(`failed to parse ${bare}: invalid port`, bare)).toBe('failed to parse [redacted]: invalid port')
    expect(scrub(`a ${bare} b ${bare}?sslmode=require c`, [`${bare}?sslmode=require`, bare])).toBe('a [redacted] b [redacted] c')
  })
})

describe('explainFailure', () => {
  const target = { host: `db.${REF}.supabase.co`, port: 5432 }
  const text = (k: Parameters<typeof explainFailure>[0], out = '') => explainFailure(k, out, target).lines.join('\n')

  it('names host and port and advises the session pooler for a failed connection', () => {
    const f = explainFailure(null, 'failed to connect to postgres: dial error (dial tcp [2a05::1]:5432: connect: network is unreachable)', target)
    expect(f.kind).toBe('connect')
    const t = f.lines.join('\n')
    expect(t).toContain(`${target.host}:5432`)
    expect(t).toContain('IPv6 only')
    expect(t).toContain('session pooler')
  })

  it('gives both causes of a database that is ahead', () => {
    const f = explainFailure(null, 'Remote migration versions not found in local migrations directory.\n\nMake sure', target)
    expect(f.kind).toBe('history-ahead')
    const t = f.lines.join('\n')
    expect(t).toContain('promote the previous deployment')
    expect(t).toContain('outside the repository')
    expect(t).toContain('supabase migration repair')
  })

  it('passes on the CLI error for a failed statement', () => {
    const f = explainFailure(null, 'Applying migration 2027_bad.sql...\nERROR: division by zero (SQLSTATE 22012)\nAt statement: 0\nselect 1/0', target)
    expect(f.kind).toBe('statement')
    expect(f.lines.join('\n')).toContain('division by zero')
  })

  it('does not claim a time-out rolled anything back', () => {
    const t = text('timeout')
    expect(t).toContain('may still complete on the server')
    expect(t).not.toMatch(/rolled back/i)
    expect(text('aborted')).toContain('may still complete on the server')
  })

  it('has its own true message for a lock time-out', () => {
    const t = text('lock-timeout')
    expect(t).toContain('migration lock')
    expect(t).not.toContain('did not finish in time')
    expect(t).not.toMatch(/rolled back/i)
  })

  it('names the other kinds', () => {
    expect(explainFailure(null, 'failed to connect ... FATAL: password authentication failed (SQLSTATE 28P01)', target).kind).toBe('auth')
    expect(explainFailure(null, 'inserted before the last migration on remote', target).kind).toBe('out-of-order')
    expect(text('cli-missing')).toContain('NODE_ENV')
    expect(explainFailure('bad-files', '', target, ['x.sql: bad']).lines.join('\n')).toContain('would ignore')
    expect(text('not-recorded')).toContain('does not list every migration file')
    expect(text(null, 'something odd')).toContain(`${target.host}:5432`)
    expect(explainFailure('timeout', '', target, ['note one']).lines).toContain('note one')
  })
})

describe('migrationNames', () => {
  it('reads the JSON summary, or the bullet lines, including odd file names', () => {
    expect(migrationNames('x\n{"upToDate":false,"migrations":["a.sql","b.sql"]}\nnew version')).toEqual(['a.sql', 'b.sql'])
    expect(migrationNames('{"upToDate":true,"migrations":[]}')).toEqual([])
    expect(migrationNames('Would push these migrations:\n • 20261124120000_init.sql\n • 2999_short.sql\n • 29990102000000_with space.sql\n')).toEqual([
      '20261124120000_init.sql',
      '2999_short.sql',
      '29990102000000_with space.sql',
    ])
    expect(migrationNames('Applying migration 20261124120000_init.sql...')).toEqual(['20261124120000_init.sql'])
    expect(migrationNames('nothing')).toEqual([])
  })
})
