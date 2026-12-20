import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXPECTED_PROJECT_REF as REF, type MigrationEnv } from './production-migrate'
import { runProductionStep, type StepDeps } from './production-step'
import type { RunOptions, RunResult } from './migration-runner'

const PASSWORD = 'p@ss/w0rd-secret'
const URL_WITH_PASSWORD = `postgresql://postgres.${REF}:${encodeURIComponent(PASSWORD)}@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`
const prod = (over: Partial<MigrationEnv> = {}): MigrationEnv => ({
  VERCEL_ENV: 'production',
  VERCEL_GIT_COMMIT_REF: 'main',
  VERCEL_GIT_COMMIT_SHA: 'abc123',
  POSTGRES_URL_NON_POOLING: URL_WITH_PASSWORD,
  NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`,
  ...over,
})

function harness(run: (o: RunOptions) => Promise<RunResult>, acquire?: () => Promise<{ release: () => Promise<void> }>) {
  const events: string[] = []
  const out: string[] = []
  const err: string[] = []
  const deps: StepDeps = {
    acquireLock: acquire
      ? acquire
      : async () => {
          events.push('lock')
          return { release: async () => void events.push('release') }
        },
    run: async (o) => {
      events.push('run')
      return run(o)
    },
    workdir: '/w',
    repoRoot: '/r',
  }
  return { events, out, err, deps, io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l) } }
}

const ok: RunResult = { ok: true, expected: [], applied: [] }
const failed: RunResult = { ok: false, failure: { kind: 'statement', lines: ['Migrations failed: x'] } }

describe('runProductionStep', () => {
  it('skips a preview build without a lock or a run, exit 0', async () => {
    const h = harness(async () => ok)
    expect(await runProductionStep(prod({ VERCEL_ENV: 'preview' }), h.deps, h.io)).toBe(0)
    expect(h.events).toEqual([])
    expect(h.out.join('\n')).toContain('skipped')
  })

  it('fails closed on an unknown environment and on a branch build, exit 1, nothing run', async () => {
    for (const env of [prod({ VERCEL_ENV: undefined }), prod({ VERCEL_ENV: 'staging' }), prod({ VERCEL_GIT_COMMIT_REF: 'feature' })]) {
      const h = harness(async () => ok)
      expect(await runProductionStep(env, h.deps, h.io)).toBe(1)
      expect(h.events).toEqual([])
      expect(h.err.length).toBeGreaterThan(0)
    }
  })

  it('takes the lock before the run and releases it after, exit 0', async () => {
    const h = harness(async () => ok)
    expect(await runProductionStep(prod(), h.deps, h.io)).toBe(0)
    expect(h.events).toEqual(['lock', 'run', 'release'])
    expect(h.out.join('\n')).toContain('Continuing with the build')
  })

  it('hands the runner the URL built for the CLI and the original only as something to scrub', async () => {
    let seen: RunOptions | undefined
    const h = harness(async (o) => {
      seen = o
      return ok
    })
    await runProductionStep(prod({ POSTGRES_URL_NON_POOLING: `${URL_WITH_PASSWORD}?supa=base-pooler.x&sslmode=disable` }), h.deps, h.io)
    expect(seen?.url).toContain('sslmode=require')
    expect(seen?.url).not.toContain('supa=')
    expect(seen?.secretUrls?.[0]).toContain('supa=base-pooler.x')
    expect(seen).toMatchObject({ host: 'aws-0-eu-west-1.pooler.supabase.com', port: 5432, workdir: '/w', repoRoot: '/r' })
  })

  it('returns 1 when the run fails, prints its lines, and still releases the lock', async () => {
    const h = harness(async () => failed)
    expect(await runProductionStep(prod(), h.deps, h.io)).toBe(1)
    expect(h.err).toEqual(['Migrations failed: x'])
    expect(h.events).toEqual(['lock', 'run', 'release'])
    expect(h.out.join('\n')).not.toContain('Continuing with the build')
  })

  it('returns 1, scrubbed, when the run throws, and releases the lock', async () => {
    const h = harness(async () => {
      throw new Error(`boom at ${URL_WITH_PASSWORD}`)
    })
    expect(await runProductionStep(prod(), h.deps, h.io)).toBe(1)
    expect(h.events).toEqual(['lock', 'run', 'release'])
    const printed = [...h.out, ...h.err].join('\n')
    expect(printed).toContain('crashed')
    expect(printed).not.toContain('w0rd-secret')
    expect(printed).not.toContain(encodeURIComponent(PASSWORD))
  })

  it('returns 1 with the true message when waiting for the lock times out, and never runs', async () => {
    const h = harness(async () => ok, async () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    })
    expect(await runProductionStep(prod(), h.deps, h.io)).toBe(1)
    expect(h.events).toEqual([])
    expect(h.err.join('\n')).toContain('migration lock')
    expect(h.err.join('\n')).not.toContain('did not finish in time')
  })

  it('returns 1 when the lock cannot be taken for another reason, without the password', async () => {
    const h = harness(async () => ok, async () => {
      throw new Error(`connect ECONNREFUSED while using ${URL_WITH_PASSWORD}`)
    })
    expect(await runProductionStep(prod(), h.deps, h.io)).toBe(1)
    expect(h.events).toEqual([])
    expect(h.err.join('\n')).not.toContain('w0rd-secret')
    expect(h.err.join('\n')).toContain('IPv6 only')
  })

  it('passes the cancel signal to the runner', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const h = harness(async (o) => {
      seen = o.signal
      return ok
    })
    await runProductionStep(prod(), { ...h.deps, signal: controller.signal }, h.io)
    expect(seen).toBe(controller.signal)
  })
})

// The script itself, as a process: exit code and log of the paths that need no database.
describe('scripts/migrate-production.ts', () => {
  const repo = path.resolve(import.meta.dirname, '../..')
  function run(env: Record<string, string>) {
    const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--conditions=react-server', 'scripts/migrate-production.ts'], {
      cwd: repo,
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', ...env },
      encoding: 'utf8',
      timeout: 30_000,
    })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }

  it('skips a preview build with exit 0 and one log line', () => {
    const r = run({ VERCEL_ENV: 'preview' })
    expect(r.code).toBe(0)
    expect(r.out.trim().split('\n')).toHaveLength(1)
    expect(r.out).toContain('skipped')
  })

  it('fails the build, exit 1, when VERCEL_ENV is unset, unknown or only look-alike production', () => {
    const unknown: Record<string, string>[] = [{}, { VERCEL_ENV: '' }, { VERCEL_ENV: 'staging' }, { VERCEL_ENV: 'Production' }, { VERCEL_ENV: 'production junk' }]
    for (const env of unknown) {
      const r = run(env)
      expect(r.code, JSON.stringify(env)).toBe(1)
      expect(r.err).toContain('Automatically expose System Environment Variables')
    }
  })

  it('fails the build, exit 1, for a production build that is not main, has no URL, or has another project URL, without printing the password', () => {
    const base = { VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_COMMIT_SHA: 'abc', NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co` }
    const cases: Record<string, string>[] = [
      { ...base, VERCEL_GIT_COMMIT_REF: 'feature', POSTGRES_URL_NON_POOLING: URL_WITH_PASSWORD },
      { ...base },
      { ...base, POSTGRES_URL_NON_POOLING: '' },
      { ...base, POSTGRES_URL_NON_POOLING: `postgresql://postgres.zzzzzzzzzzzzzzzzzzzz:${PASSWORD}@aws-0.pooler.supabase.com:5432/postgres` },
    ]
    for (const env of cases) {
      const r = run(env)
      expect(r.code).toBe(1)
      expect(r.err.length).toBeGreaterThan(0)
      expect(r.out + r.err).not.toContain('w0rd-secret')
    }
  })
})
