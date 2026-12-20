import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SUPABASE_CA_CERTS } from './supabase-ca'

// lib/db/client.ts is the app's pool, and the only thing between DB_TLS_VERIFY=1 and an unverified
// connection that the build log would still call "on". Load it with the real env module and a
// recorded `postgres()` and look at the options it passes.

const postgresMock = vi.fn(() => ({}))
vi.mock('postgres', () => ({ default: (...args: unknown[]) => postgresMock(...(args as [])) }))
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: () => ({}) }))

const globalForDb = globalThis as unknown as { __agentsOfficeDb?: unknown }

beforeEach(() => {
  postgresMock.mockClear()
  delete globalForDb.__agentsOfficeDb
  vi.resetModules()
  vi.stubEnv('POSTGRES_URL', 'postgres://u:p@aws-0-eu.pooler.supabase.com:6543/postgres?sslmode=disable')
})
afterEach(() => {
  vi.unstubAllEnvs()
  delete globalForDb.__agentsOfficeDb
})

async function optionsPassed(): Promise<{ url: string; options: { ssl: unknown } }> {
  const { getDb } = await import('./client')
  getDb()
  expect(postgresMock).toHaveBeenCalledTimes(1)
  const [url, options] = postgresMock.mock.calls[0] as unknown as [string, { ssl: unknown }]
  return { url, options }
}

describe('lib/db/client.ts and DB_TLS_VERIFY', () => {
  it('on: postgres() gets the verifying ssl object with the committed roots', async () => {
    vi.stubEnv('DB_TLS_VERIFY', '1')
    const { url, options } = await optionsPassed()
    expect(url).not.toContain('?')
    expect(options.ssl).toEqual({ ca: [...SUPABASE_CA_CERTS], rejectUnauthorized: true })
  })

  it('off (unset, empty, 0): postgres() gets today\'s value', async () => {
    for (const v of [undefined, '', '0']) {
      postgresMock.mockClear()
      delete globalForDb.__agentsOfficeDb
      vi.resetModules()
      if (v === undefined) vi.stubEnv('DB_TLS_VERIFY', undefined as unknown as string)
      else vi.stubEnv('DB_TLS_VERIFY', v)
      expect((await optionsPassed()).options.ssl, String(v)).toBe('require')
    }
  })
})

describe('the owner script\'s connection (lib/db/owner-client.ts)', () => {
  it('on: postgres() gets the verifying ssl object; off: today\'s value', async () => {
    const { openOwnerScriptClient } = await import('./owner-client')
    openOwnerScriptClient('postgres://u:p@aws-0-eu.pooler.supabase.com:5432/postgres?sslmode=disable', true)
    openOwnerScriptClient('postgres://u:p@aws-0-eu.pooler.supabase.com:5432/postgres?sslmode=disable', false)
    const calls = postgresMock.mock.calls as unknown as [string, { ssl: unknown }][]
    expect(calls[0]![0]).not.toContain('?')
    expect(calls[0]![1].ssl).toEqual({ ca: [...SUPABASE_CA_CERTS], rejectUnauthorized: true })
    expect(calls[1]![1].ssl).toBe('require')
  })

  // The script runs its main at import and cannot be loaded in isolation: pin that it opens its
  // connection through that function with the switch from its validated environment, and that it
  // builds no other connection of its own.
  it('scripts/create-user.ts uses it with getOwnerScriptEnv\'s switch and has no postgres() of its own', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../../scripts/create-user.ts'), 'utf8')
    expect(src).toContain('openOwnerScriptClient(env.POSTGRES_URL_NON_POOLING, env.DB_TLS_VERIFY)')
    expect(src).not.toMatch(/\bpostgres\(/)
    expect(src).not.toContain("from 'postgres'")
  })
})
