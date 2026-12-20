import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildConnectionConfig, parseTlsSwitch } from './connection'
import { decideMigration, EXPECTED_PROJECT_REF as REF, explainFailure, type MigrationEnv } from './production-migrate'
import { assertCliUrl } from './migration-runner'
import { SUPABASE_CA_CERTS } from './supabase-ca'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('parseTlsSwitch', () => {
  it('is off for unset, empty and 0, on for 1', () => {
    expect(parseTlsSwitch(undefined)).toBe(false)
    expect(parseTlsSwitch('')).toBe(false)
    expect(parseTlsSwitch('0')).toBe(false)
    expect(parseTlsSwitch('1')).toBe(true)
  })
  it('is invalid for everything else', () => {
    for (const v of ['true', 'yes', ' 1', '1\n', '01', 'on', 'false', '2', 'TRUE']) expect(parseTlsSwitch(v), JSON.stringify(v)).toBe('invalid')
  })
})

describe('DB_TLS_VERIFY in lib/env.ts', () => {
  const base = () => {
    vi.stubEnv('POSTGRES_URL', 'postgres://u:p@h.example.com:6543/postgres')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:55321')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_x')
    vi.stubEnv('POSTGRES_URL_NON_POOLING', 'postgres://u:p@h.example.com:5432/postgres')
  }
  it('fails loudly on an invalid value, naming the variable and never the value', async () => {
    base()
    for (const bad of ['true', 'yes', ' 1', '01']) {
      vi.stubEnv('DB_TLS_VERIFY', bad)
      vi.resetModules()
      const env = await import('../env')
      for (const get of [env.getDatabaseEnv, env.getOwnerScriptEnv]) {
        let message = ''
        try {
          get()
        } catch (e) {
          message = (e as Error).message
        }
        expect(message).toContain('DB_TLS_VERIFY')
        expect(message).not.toContain(`"${bad}"`)
        expect(message.includes(`: ${bad}`)).toBe(false)
      }
    }
  })
  it('reads on and off through the memoised getters', async () => {
    base()
    for (const [raw, want] of [['', false], ['0', false], ['1', true]] as const) {
      vi.stubEnv('DB_TLS_VERIFY', raw)
      vi.resetModules()
      const env = await import('../env')
      expect(env.getDatabaseEnv().DB_TLS_VERIFY).toBe(want)
      expect(env.getOwnerScriptEnv().DB_TLS_VERIFY).toBe(want)
    }
  })
})

describe('buildConnectionConfig with verification', () => {
  const hosts = ['aws-0-eu.pooler.supabase.com:6543', '127.0.0.1:55322', 'localhost:5432', '[::1]:5432', 'db.example.com']
  const queries = ['', '?sslmode=disable', '?sslmode=no-verify', '?sslmode=allow', '?sslmode=prefer', '?sslmode=require', '?sslmode=verify-ca', '?sslrootcert=system', '?sslrootcert=/etc/x', '?ssl=false', '?sslnegotiation=direct', '?sslmode=disable&sslrootcert=/etc/x&host=evil&hostaddr=1.2.3.4&options=-c%20x']

  it('gives every host and every query the one verified object and a URL without a query', () => {
    for (const h of hosts) {
      for (const q of queries) {
        const c = buildConnectionConfig(`postgres://u:p@${h}/postgres${q}#frag`, { verify: true })
        expect(c.verified).toBe(true)
        expect(c.url).not.toContain('?')
        expect(c.url).not.toContain('#')
        expect(c.ssl).toEqual({ ca: [...SUPABASE_CA_CERTS], rejectUnauthorized: true })
        expect(Object.keys(c.ssl as object).sort()).toEqual(['ca', 'rejectUnauthorized'])
      }
    }
    const a = buildConnectionConfig('postgres://u:p@h.example.com/db', { verify: true }).ssl
    expect(buildConnectionConfig('postgres://u:p@127.0.0.1/db', { verify: true }).ssl).toBe(a)
  })

  it('with the switch off is the old behaviour and not verified', () => {
    const c = buildConnectionConfig('postgres://u:p@aws-0-eu.pooler.supabase.com:6543/postgres?sslmode=require', { verify: false })
    expect(c).toEqual({ url: 'postgres://u:p@aws-0-eu.pooler.supabase.com:6543/postgres', ssl: 'require', verified: false })
    expect(buildConnectionConfig('postgres://u:p@127.0.0.1:55322/postgres', { verify: false }).ssl).toBe(false)
  })

  it('freezes the trust objects: the verifying options, their ca list and the committed roots', () => {
    for (const ssl of [buildConnectionConfig('postgres://u:p@h.example.com/db', { verify: true }).ssl, buildConnectionConfig('postgres://u:p@h.example.com/db', { verify: true, ca: ['X'] }).ssl] as unknown as { ca: string[]; rejectUnauthorized: boolean }[]) {
      expect(Object.isFrozen(ssl)).toBe(true)
      expect(Object.isFrozen(ssl.ca)).toBe(true)
      expect(() => {
        ssl.rejectUnauthorized = false
      }).toThrow(TypeError)
      expect(() => ssl.ca.push('evil')).toThrow(TypeError)
      expect(() => {
        ssl.ca[0] = 'evil'
      }).toThrow(TypeError)
    }
    expect(Object.isFrozen(SUPABASE_CA_CERTS)).toBe(true)
    expect(() => (SUPABASE_CA_CERTS as string[]).push('evil')).toThrow(TypeError)
    expect(() => {
      ;(SUPABASE_CA_CERTS as string[])[0] = 'evil'
    }).toThrow(TypeError)
  })

  it('uses a given ca only as a test override, with the same shape', () => {
    const c = buildConnectionConfig('postgres://u:p@h.example.com/db', { verify: true, ca: ['X'] })
    expect(c.ssl).toEqual({ ca: ['X'], rejectUnauthorized: true })
  })
})

const CA_FILE = '/repo/lib/db/supabase-ca.crt'
const URL_ = `postgresql://postgres.${REF}:pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`
const prod = (over: Partial<MigrationEnv> = {}): MigrationEnv => ({
  VERCEL_ENV: 'production',
  VERCEL_GIT_COMMIT_REF: 'main',
  VERCEL_GIT_COMMIT_SHA: 'abc',
  POSTGRES_URL_NON_POOLING: URL_,
  NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`,
  ...over,
})

describe('decideMigration and DB_TLS_VERIFY', () => {
  it('off (unset, empty, 0): the CLI URL is byte-identical to before', () => {
    for (const v of [undefined, '', '0']) {
      for (const q of ['', '?sslmode=disable', '?sslmode=verify-ca', '?sslmode=verify-full', '?supa=x&sslmode=require']) {
        const off = decideMigration(prod({ POSTGRES_URL_NON_POOLING: URL_ + q, ...(v === undefined ? {} : { DB_TLS_VERIFY: v }) }), { caFile: CA_FILE })
        const legacy = decideMigration(prod({ POSTGRES_URL_NON_POOLING: URL_ + q }))
        expect(off).toEqual(legacy)
        if (off.action !== 'run') throw new Error('expected run')
        expect(off.verifyTls).toBe(false)
        expect(off.url).toBe(`${URL_}?sslmode=${q.includes('verify-ca') ? 'verify-ca' : q.includes('verify-full') ? 'verify-full' : 'require'}`)
        expect(off.url).not.toContain('sslrootcert')
      }
    }
  })

  it('on: exactly sslmode=verify-full and the CA file, whatever the URL asked for', () => {
    for (const q of ['', '?sslmode=disable', '?sslmode=require', '?sslmode=verify-ca', '?sslmode=no-verify&sslrootcert=/etc/x']) {
      const d = decideMigration(prod({ DB_TLS_VERIFY: '1', POSTGRES_URL_NON_POOLING: URL_ + q }), { caFile: CA_FILE })
      if (d.action !== 'run') throw new Error('expected run')
      expect(d.verifyTls).toBe(true)
      expect(d.url).toBe(`${URL_}?sslmode=verify-full&sslrootcert=${encodeURIComponent(CA_FILE)}`)
    }
  })

  it('on without a CA file refuses', () => {
    expect(decideMigration(prod({ DB_TLS_VERIFY: '1' })).action).toBe('fail')
  })

  it('an invalid value fails every build, even a preview, naming the variable and not the value', () => {
    for (const env of ['preview', 'development', 'production', undefined]) {
      const d = decideMigration(prod({ VERCEL_ENV: env, DB_TLS_VERIFY: 'secretish-yes' }))
      expect(d.action).toBe('fail')
      if (d.action === 'fail') {
        expect(d.message).toContain('DB_TLS_VERIFY')
        expect(d.message).not.toContain('secretish-yes')
      }
    }
  })

  it('classifies a certificate failure of the CLI as tls, before connect', () => {
    const out = 'failed to connect to host=x user=postgres: tls error (failed to verify certificate: x509: certificate signed by unknown authority)'
    expect(explainFailure(null, out, { host: 'h', port: 5432 }, [], { verifyTls: true }).kind).toBe('tls')
    expect(explainFailure(null, 'dial error (connection refused)', { host: 'h', port: 5432 }).kind).toBe('connect')
    const text = explainFailure('tls', '', { host: 'h', port: 5432 }).lines.join('\n')
    expect(text).toContain('lib/db/supabase-ca.crt')
    expect(text).toContain('DB_TLS_VERIFY=0')
  })
})

describe('assertCliUrl', () => {
  const remote = 'postgresql://u:p@aws-0.pooler.supabase.com:5432/postgres'
  it('allows sslrootcert only as the exact CA file with verify-full', () => {
    const ok = `${remote}?${new URLSearchParams({ sslmode: 'verify-full', sslrootcert: CA_FILE })}`
    expect(() => assertCliUrl(ok, { verifyTls: true, caFile: CA_FILE })).not.toThrow()
    expect(() => assertCliUrl(`${remote}?${new URLSearchParams({ sslmode: 'verify-full', sslrootcert: '/etc/other.crt' })}`, { verifyTls: true, caFile: CA_FILE })).toThrow()
    expect(() => assertCliUrl(`${remote}?${new URLSearchParams({ sslmode: 'require', sslrootcert: CA_FILE })}`, { verifyTls: true, caFile: CA_FILE })).toThrow()
    expect(() => assertCliUrl(`${remote}?${new URLSearchParams({ sslmode: 'verify-full', sslrootcert: CA_FILE })}`, {})).toThrow()
    expect(() => assertCliUrl(`${ok}&host=evil`, { verifyTls: true, caFile: CA_FILE })).toThrow()
  })
  it('with the switch off and a CA file given, accepts sslrootcert only as exactly that file with verify-full', () => {
    const q = (o: Record<string, string>) => `${remote}?${new URLSearchParams(o)}`
    const off = { verifyTls: false, caFile: CA_FILE }
    expect(() => assertCliUrl(q({ sslmode: 'verify-full', sslrootcert: CA_FILE }), off)).not.toThrow()
    expect(() => assertCliUrl(q({ sslmode: 'verify-full', sslrootcert: '/etc/other.crt' }), off)).toThrow()
    expect(() => assertCliUrl(q({ sslmode: 'verify-full', sslrootcert: CA_FILE + 'x' }), off)).toThrow()
    expect(() => assertCliUrl(q({ sslmode: 'require', sslrootcert: CA_FILE }), off)).toThrow()
    expect(() => assertCliUrl(q({ sslmode: 'verify-ca', sslrootcert: CA_FILE }), off)).toThrow()
    expect(() => assertCliUrl(q({ sslrootcert: CA_FILE }), off)).toThrow()
  })
  it('with verification on refuses any weaker URL, even for a local host', () => {
    expect(() => assertCliUrl(`${remote}?sslmode=require`, { verifyTls: true, caFile: CA_FILE })).toThrow()
    expect(() => assertCliUrl('postgresql://u:p@127.0.0.1:5432/postgres', { verifyTls: true, caFile: CA_FILE })).toThrow()
    expect(() => assertCliUrl(`${remote}?sslmode=require`, {})).not.toThrow()
  })
})
