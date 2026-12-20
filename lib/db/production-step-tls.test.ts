import { describe, expect, it } from 'vitest'
import { EXPECTED_PROJECT_REF as REF, type MigrationEnv } from './production-migrate'
import { runProductionStep, type StepDeps } from './production-step'
import type { RunOptions, RunResult } from './migration-runner'

const APP_PASSWORD = 'app-pooler-s3cret'
const APP_URL = `postgresql://postgres.${REF}:${APP_PASSWORD}@aws-0-eu-west-1.pooler.supabase.com:6543/postgres`
const MIG_URL = `postgresql://postgres.${REF}:mig-s3cret@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`
const CA_FILE = '/repo/lib/db/supabase-ca.crt'
const prod = (over: Partial<MigrationEnv> = {}): MigrationEnv => ({
  VERCEL_ENV: 'production',
  VERCEL_GIT_COMMIT_REF: 'main',
  VERCEL_GIT_COMMIT_SHA: 'abc123',
  POSTGRES_URL_NON_POOLING: MIG_URL,
  POSTGRES_URL: APP_URL,
  NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`,
  ...over,
})

function harness(check?: (url: string) => Promise<void>) {
  const events: string[] = []
  const out: string[] = []
  const err: string[] = []
  const seen: { run?: RunOptions; lockTls?: boolean } = {}
  const deps: StepDeps = {
    acquireLock: async (_u, verifyTls) => {
      events.push('lock')
      seen.lockTls = verifyTls
      return { release: async () => void events.push('release') }
    },
    checkAppConnection: async (url) => {
      events.push('app-check')
      await check?.(url)
    },
    run: async (o): Promise<RunResult> => {
      events.push('run')
      seen.run = o
      return { ok: true, expected: [], applied: [] }
    },
    workdir: '/w',
    repoRoot: '/r',
    caFile: CA_FILE,
  }
  return { events, out, err, seen, deps, io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l) } }
}

describe('runProductionStep with DB_TLS_VERIFY', () => {
  it('off: logs the off line, makes no app check, locks and runs unverified', async () => {
    for (const v of [undefined, '', '0']) {
      const h = harness()
      expect(await runProductionStep(prod(v === undefined ? {} : { DB_TLS_VERIFY: v }), h.deps, h.io)).toBe(0)
      expect(h.events).toEqual(['lock', 'run', 'release'])
      expect(h.out.join('\n')).toContain('Database certificate check: off (DB_TLS_VERIFY is not 1; encrypted, certificate not verified).')
      expect(h.seen.lockTls).toBe(false)
      expect(h.seen.run?.verifyTls).toBe(false)
      expect(h.seen.run?.url).not.toContain('sslrootcert')
    }
  })

  it('on: checks the app URL first, then locks and runs verified against the CA file', async () => {
    const h = harness()
    expect(await runProductionStep(prod({ DB_TLS_VERIFY: '1' }), h.deps, h.io)).toBe(0)
    expect(h.events).toEqual(['app-check', 'lock', 'run', 'release'])
    expect(h.out.join('\n')).toContain('Database certificate check: on (verify-full against lib/db/supabase-ca.crt).')
    expect(h.seen.lockTls).toBe(true)
    expect(h.seen.run).toMatchObject({ verifyTls: true, caFile: CA_FILE })
    expect(h.seen.run?.url).toContain('sslmode=verify-full')
  })

  it('on and the app URL does not verify: exit 1, nothing locked or run, no secret printed', async () => {
    const h = harness(async (url) => {
      throw Object.assign(new Error(`self-signed certificate in certificate chain while connecting to ${url}`), { code: 'SELF_SIGNED_CERT_IN_CHAIN' })
    })
    expect(await runProductionStep(prod({ DB_TLS_VERIFY: '1' }), h.deps, h.io)).toBe(1)
    expect(h.events).toEqual(['app-check'])
    const printed = [...h.out, ...h.err].join('\n')
    expect(printed).toContain('POSTGRES_URL (the app')
    expect(printed).toContain('SELF_SIGNED_CERT_IN_CHAIN')
    expect(printed).not.toContain(APP_PASSWORD)
    expect(printed).not.toContain('mig-s3cret')
  })

  it('on and POSTGRES_URL missing: exit 1 with a message, nothing locked or run', async () => {
    for (const missing of [undefined, '', '  ']) {
      const h = harness()
      expect(await runProductionStep(prod({ DB_TLS_VERIFY: '1', POSTGRES_URL: missing }), h.deps, h.io)).toBe(1)
      expect(h.events).toEqual([])
      expect(h.err.join('\n')).toContain('POSTGRES_URL')
    }
  })

  it('on and no app check wired: fails closed', async () => {
    const h = harness()
    delete h.deps.checkAppConnection
    expect(await runProductionStep(prod({ DB_TLS_VERIFY: '1' }), h.deps, h.io)).toBe(1)
    expect(h.events).toEqual([])
  })

  it('an invalid value fails even a preview build and prints no value', async () => {
    const h = harness()
    expect(await runProductionStep(prod({ VERCEL_ENV: 'preview', DB_TLS_VERIFY: 'sure-thing' }), h.deps, h.io)).toBe(1)
    expect(h.events).toEqual([])
    expect(h.err.join('\n')).toContain('DB_TLS_VERIFY')
    expect(h.err.join('\n')).not.toContain('sure-thing')
  })

  it('a verification failure when taking the lock is explained as a certificate failure', async () => {
    const h = harness()
    h.deps.acquireLock = async () => {
      throw Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' })
    }
    expect(await runProductionStep(prod({ DB_TLS_VERIFY: '1' }), h.deps, h.io)).toBe(1)
    expect(h.err.join('\n')).toContain('lib/db/supabase-ca.crt')
    expect(h.events).toEqual(['app-check'])
  })
})
